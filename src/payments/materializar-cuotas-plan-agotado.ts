import { EstadoCuota, FrecuenciaPago, Prisma } from '@prisma/client';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { calcularFechaVencimiento } from '../loans/utils/amortizacion.utils';
import { aplicacionVigente, partesPendientes } from './aplicacion-de-cobro';
import { saldoSinCuotaQueLoCubra } from './ampliacion-automatica';
import { mensajeDeError } from '../common/error.util';
import { Logger } from '@nestjs/common';

/*
 * Materialización proactiva de cuotas para créditos cuyo plan ya no cubre la
 * deuda (típico de la cartera cargada a mano: se registraron solo las cuotas
 * que la tarjeta física marca como pagadas y el saldo quedó "descubierto").
 *
 * Sin este paso, un crédito con todas sus cuotas PAGADA pero saldo pendiente
 * no tiene ninguna cuota PENDIENTE/VENCIDA que mostrar: el cobrador no lo ve
 * en la ruta. La ampliación automática de `payments.service` solo crea la
 * cuota cuando ya llega un pago — pero nadie puede iniciarlo si el cliente
 * no aparece en la ruta.
 *
 * Qué hace: por cada crédito ACTIVO/EN_MORA con `saldoSinCuotaQueLoCubra > 0`
 * crea las cuotas que falten para cubrir ese saldo, con el MISMO valor de la
 * última cuota del plan y vencimientos que continúan la frecuencia desde la
 * última fecha. NO toca monto, saldoPendiente ni ningún dato de la deuda:
 * solo agenda lo que ya se debe. Si las fechas caen en el pasado quedan
 * VENCIDA por el paso de mora normal — la deuda ya es exigible.
 *
 * Idempotente: corre a diario dentro del proceso de mora y al arranque; si el
 * plan ya cubre el saldo no crea nada.
 */

const trunc = (n: number) => Math.trunc(n + 0.0000001);
const num = (v: unknown) => Number(v ?? 0);

const MAX_CUOTAS_POR_CORRIDA = 120;

export type PlanMaterializacion = {
  cantidad: number;
  /** monto de cada cuota nueva; la última puede ser menor (resto). */
  valorCuota: number;
  /** true cuando el remanente cupo en una sola cuota mayor al valor base. */
  valorAjustado: boolean;
};

/**
 * Cuántas cuotas hacen falta y de qué valor, sin tocar datos del crédito.
 * `valorBase` es el valor de la cuota regular del plan (la última cuota, o la
 * penúltima si la última es un remanente atípicamente pequeño).
 */
export function planMaterializacion(
  falta: number,
  valorBase: number,
): PlanMaterializacion | null {
  if (falta <= 0) return null;
  const base = Math.max(1, Math.trunc(valorBase));
  const valorCuota = Math.max(base, Math.ceil(falta / MAX_CUOTAS_POR_CORRIDA));
  const cantidad = Math.max(1, Math.ceil(falta / valorCuota));
  return { cantidad, valorCuota, valorAjustado: valorCuota !== base };
}

/**
 * Valor de «la misma cuota» del plan: el monto más frecuente entre las cuotas
 * (moda). La última cuota puede ser un remanente ajustado y una cuota
 * adicional puede tener valor arbitrario — la moda representa la cuota
 * regular que el cliente realmente paga.
 */
function valorCuotaRegular(cuotas: { monto: unknown }[]): number {
  const frecuencias = new Map<number, number>();
  for (const c of cuotas) {
    const m = trunc(num(c.monto));
    if (m <= 0) continue;
    frecuencias.set(m, (frecuencias.get(m) ?? 0) + 1);
  }
  let mejor = 0;
  let veces = 0;
  for (const [monto, n] of frecuencias) {
    if (n > veces || (n === veces && monto > mejor)) {
      mejor = monto;
      veces = n;
    }
  }
  return mejor;
}

const selectCuotas = {
  orderBy: { numeroCuota: 'asc' as const },
  select: {
    id: true,
    numeroCuota: true,
    estado: true,
    monto: true,
    montoCapital: true,
    montoInteres: true,
    montoInteresMora: true,
    montoPagado: true,
    fechaVencimiento: true,
    fechaVencimientoProrroga: true,
    ...aplicacionVigente,
  },
};

type CuotaFila = Prisma.CuotaGetPayload<{ select: typeof selectCuotas.select }>;

async function materializarUno(
  tx: TransaccionPrisma,
  prestamoId: string,
): Promise<number> {
  await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;
  const prestamo = await tx.prestamo.findUnique({
    where: { id: prestamoId },
    select: {
      id: true,
      numeroPrestamo: true,
      tipoPrestamo: true,
      frecuenciaPago: true,
      saldoPendiente: true,
      interesTotal: true,
      interesPagado: true,
      interesCondonado: true,
      cuotas: selectCuotas,
    },
  });
  if (!prestamo || prestamo.cuotas.length === 0) return 0;

  const falta = saldoSinCuotaQueLoCubra({
    saldoPendiente: prestamo.saldoPendiente,
    cuotas: prestamo.cuotas,
  });
  if (falta <= 0) return 0;

  const plan = planMaterializacion(falta, valorCuotaRegular(prestamo.cuotas));
  if (!plan) return 0;

  const ultima = prestamo.cuotas[prestamo.cuotas.length - 1];
  const baseFecha = ultima.fechaVencimientoProrroga ?? ultima.fechaVencimiento;
  const frecuencia = prestamo.frecuenciaPago as FrecuenciaPago;

  // Interés aún no programado en cuotas abiertas: se reparte entre las nuevas
  // en proporción a su monto. ARTICULO tiene interesTotal 0 → capital puro.
  const interesPendienteDelCredito = Math.max(
    0,
    trunc(
      num(prestamo.interesTotal) -
        num(prestamo.interesPagado) -
        num(prestamo.interesCondonado),
    ),
  );
  const interesYaProgramado = prestamo.cuotas.reduce(
    (total, cuota) => total + partesPendientes(cuota).faltaInteres,
    0,
  );
  const interesPorRepartir = Math.min(
    falta,
    Math.max(0, trunc(interesPendienteDelCredito - interesYaProgramado)),
  );
  const esArticulo = prestamo.tipoPrestamo === 'ARTICULO';

  let numeroBase = ultima.numeroCuota;
  let restante = falta;
  let interesRestante = esArticulo ? 0 : interesPorRepartir;
  const creadas: { numeroCuota: number; monto: number; fecha: Date }[] = [];

  for (let i = 0; i < plan.cantidad; i++) {
    const esUltima = i === plan.cantidad - 1;
    const monto = esUltima ? restante : Math.min(plan.valorCuota, restante);
    if (monto <= 0) break;
    numeroBase += 1;
    const interes = Math.min(
      esUltima ? interesRestante : Math.round((monto * interesRestante) / Math.max(1, restante)),
      Math.max(0, monto - 1),
    );
    const capital = monto - interes;
    const fecha = calcularFechaVencimiento(baseFecha, i + 2, frecuencia);
    await tx.cuota.create({
      data: {
        prestamoId: prestamo.id,
        numeroCuota: numeroBase,
        fechaVencimiento: fecha,
        monto,
        montoCapital: capital,
        montoInteres: interes,
        montoInteresMora: 0,
        estado: EstadoCuota.PENDIENTE,
        montoPagado: 0,
      },
    });
    creadas.push({ numeroCuota: numeroBase, monto, fecha });
    restante -= monto;
    interesRestante -= interes;
  }
  if (creadas.length === 0) return 0;

  await tx.prestamo.update({
    where: { id: prestamo.id },
    data: {
      cantidadCuotas: { increment: creadas.length },
      fechaFin: creadas[creadas.length - 1].fecha,
      estadoSincronizacion: 'PENDIENTE',
    },
  });

  await tx.registroAuditoria.create({
    data: {
      usuarioId: null,
      rolUsuario: null,
      accion: 'MATERIALIZAR_CUOTAS_SALDO_DESCUBIERTO',
      entidad: 'Prestamo',
      entidadId: prestamo.id,
      valoresNuevos: {
        motivo:
          'El plan no cubría el saldo pendiente: se agregaron cuotas del mismo valor para que el crédito vuelva a aparecer en la ruta del cobrador. No se modificó la deuda.',
        script: 'materializar-cuotas-plan-agotado.ts',
        numeroPrestamo: prestamo.numeroPrestamo,
        saldoDescubierto: falta,
        cuotasCreadas: creadas.length,
        primeraCuota: creadas[0].numeroCuota,
        ultimaCuota: creadas[creadas.length - 1].numeroCuota,
      },
      cambios: { diff: 'auto-mora' },
    },
  });
  return creadas.length;
}

/**
 * Barre los créditos vigentes y materializa las cuotas que falten para
 * cubrir el saldo descubierto. Devuelve cuántos créditos/cuotas tocó.
 */
export async function materializarCuotasPlanAgotado(
  prisma: PrismaService,
): Promise<{ creditos: number; cuotasCreadas: number }> {
  const logger = new Logger('MaterializarCuotasPlanAgotado');
  const candidatos = await prisma.prestamo.findMany({
    where: {
      estado: { in: ['ACTIVO', 'EN_MORA'] },
      eliminadoEn: null,
      estadoAprobacion: 'APROBADO',
      soloPruebaHistorica: false,
      saldoPendiente: { gt: 0 },
    },
    select: { id: true },
  });

  let creditos = 0;
  let cuotasCreadas = 0;
  for (const candidato of candidatos) {
    try {
      const creadas = await prisma.$transaction((tx) =>
        materializarUno(tx, candidato.id),
      );
      if (creadas > 0) {
        creditos += 1;
        cuotasCreadas += creadas;
      }
    } catch (error) {
      logger.error(
        `No se pudieron materializar cuotas del crédito ${candidato.id}: ${mensajeDeError(error)}`,
      );
    }
  }
  if (creditos > 0) {
    logger.log(
      `Materialización de plan: ${cuotasCreadas} cuotas nuevas en ${creditos} créditos con saldo descubierto.`,
    );
  }
  return { creditos, cuotasCreadas };
}
