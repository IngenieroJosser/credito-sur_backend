import { EstadoCuota } from '@prisma/client';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import { partesPendientes } from './aplicacion-de-cobro';

/**
 * Ampliación automática del plan cuando el crédito aún debe saldo pero las
 * cuotas del cronograma ya no tienen dónde recibirlo.
 *
 * Pasa en cartera real —sobre todo en históricos importados—: el plan se
 * agotó (todas las cuotas PAGADA) o el saldo quedó por encima de lo que las
 * cuotas pendientes pueden absorber, y el cliente sigue pagando. Sin esta
 * cuota, el pago rebota con «el monto supera lo que se puede aplicar».
 *
 * La cuota nueva nace por el saldo que NINGUNA cuota pendiente cubre —todo el
 * saldo descubierto en una sola cuota—, con vencimiento el día del pago (la
 * deuda ya está exigible) e interés igual al pendiente del crédito, que es lo
 * que «como lo normal» significa cuando ya no hay cronograma que repartir.
 *
 * Se crea solo cuando el pago la necesita: no hay cuota pendiente o el monto
 * supera lo que las cuotas pueden absorber. Si las cuotas vigentes sí cubren
 * el pago, el plan no se toca.
 *
 * Se llama DENTRO de la transacción del pago, después del FOR UPDATE, y
 * muta `prestamo.cuotas` agregando la cuota creada para que la cascada de
 * aplicación la vea en la misma operación.
 */

const trunc = (n: number) => Math.trunc(n + 0.0000001);
const num = (v: unknown) => Number(v ?? 0);

type CuotaDelPlan = Parameters<typeof partesPendientes>[0] & {
  numeroCuota: number;
};

type PrestamoConPlan = {
  id: string;
  saldoPendiente: unknown;
  interesTotal: unknown;
  interesPagado: unknown;
  interesCondonado: unknown;
  /** Presente cuando el crédito viene de la carga histórica importada. */
  cargaHistoricaEn?: Date | null;
  cuotas: CuotaDelPlan[];
};

function pendienteDeCuotas(prestamo: { cuotas: CuotaDelPlan[] }): number {
  return (prestamo.cuotas || []).reduce(
    (total, cuota) => total + trunc(num(cuota.monto) - num(cuota.montoPagado)),
    0,
  );
}

/**
 * Saldo que ninguna cuota pendiente puede absorber. 0 o negativo significa
 * que el plan cubre la deuda y no hay nada que ampliar.
 */
export function saldoSinCuotaQueLoCubra(prestamo: {
  saldoPendiente: unknown;
  cuotas: CuotaDelPlan[];
}): number {
  return trunc(num(prestamo.saldoPendiente)) - pendienteDeCuotas(prestamo);
}

/**
 * El pago necesita una cuota nueva cuando el plan no tiene dónde poner el
 * dinero: o no queda ninguna cuota pendiente, o el monto supera lo que las
 * pendientes pueden absorber. Solo en ese caso tiene sentido ampliar — si la
 * deuda descubierta existe pero el pago cabe en las cuotas vigentes, éstas
 * se pagan primero y la ampliación llega cuando haga falta.
 */
export function elPagoNecesitaCuotaNueva(
  prestamo: { saldoPendiente: unknown; cuotas: CuotaDelPlan[] },
  montoPago: number,
): boolean {
  return (
    saldoSinCuotaQueLoCubra(prestamo) > 0 &&
    montoPago > pendienteDeCuotas(prestamo)
  );
}

export type CuotaAmpliada = {
  numeroCuota: number;
  monto: number;
};

export async function asegurarCuotaParaSaldoDescubierto(
  tx: TransaccionPrisma,
  prestamo: PrestamoConPlan,
  fechaPago: Date,
  montoPago: number,
): Promise<CuotaAmpliada | null> {
  /*
   * Cartera histórica importada: el plan es el reflejo de la tarjeta
   * física y no se amplía solo. Crear la cuota aquí escondía diferencias
   * entre lo pactado y lo cobrado (caso Sarlin: una cuota sintética de
   * $280.000 descuadró el plan y hubo que corregirlo a mano). Si el pago
   * no cabe en las cuotas registradas, el plan se corrige primero.
   */
  if (prestamo.cargaHistoricaEn) return null;
  if (!elPagoNecesitaCuotaNueva(prestamo, montoPago)) return null;
  const falta = saldoSinCuotaQueLoCubra(prestamo);

  const ultima = await tx.cuota.findFirst({
    where: { prestamoId: prestamo.id },
    orderBy: { numeroCuota: 'desc' },
    select: { numeroCuota: true },
  });
  const numeroCuota = (ultima?.numeroCuota ?? 0) + 1;

  /*
   * El interés de la cuota nueva es el pendiente del crédito QUE TODAVÍA NO
   * ESTÁ PROGRAMADO en las cuotas abiertas. `interesTotal - pagado -
   * condonado` solo da el total por cobrar; si las cuotas pendientes ya
   * cargan ese interés (lo normal: cada cuota trae su parte), tomarlo otra
   * vez duplicaba la obligación y al pagarla `interesPagado` terminaba por
   * encima de `interesTotal`. ARTICULO tiene interesTotal 0 → capital puro.
   */
  const interesPendienteDelCredito = Math.max(
    0,
    trunc(
      num(prestamo.interesTotal) -
        num(prestamo.interesPagado) -
        num(prestamo.interesCondonado),
    ),
  );
  const interesYaProgramado = (prestamo.cuotas || []).reduce(
    (total, cuota) => total + partesPendientes(cuota).faltaInteres,
    0,
  );
  const interesSinProgramar = Math.max(
    0,
    trunc(interesPendienteDelCredito - interesYaProgramado),
  );
  const montoInteres = Math.min(falta, interesSinProgramar);
  const montoCapital = falta - montoInteres;

  const creada = await tx.cuota.create({
    data: {
      prestamoId: prestamo.id,
      numeroCuota,
      fechaVencimiento: fechaPago,
      monto: falta,
      montoCapital,
      montoInteres,
      montoInteresMora: 0,
      estado: EstadoCuota.PENDIENTE,
      montoPagado: 0,
    },
  });

  await tx.prestamo.update({
    where: { id: prestamo.id },
    data: {
      cantidadCuotas: { increment: 1 },
      fechaFin: creada.fechaVencimiento,
    },
  });

  // La cascada de aplicación trabaja sobre `prestamo.cuotas`; la cuota nueva
  // entra a la lista para que este mismo pago pueda caer en ella.
  prestamo.cuotas.push({
    ...creada,
    fechaVencimientoProrroga: null,
    detallesPago: [],
    ajustesDestino: [],
  } as CuotaDelPlan & Record<string, unknown>);

  return { numeroCuota, monto: falta };
}
