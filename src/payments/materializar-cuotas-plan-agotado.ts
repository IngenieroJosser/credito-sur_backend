import {
  EstadoCuota,
  EstadoPrestamo,
  FrecuenciaPago,
  Prisma,
  RolUsuario,
} from '@prisma/client';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { calcularFechaVencimiento } from '../loans/utils/amortizacion.utils';
import { aplicacionVigente, partesPendientes } from './aplicacion-de-cobro';
import {
  elPagoNecesitaCuotaNueva,
  saldoSinCuotaQueLoCubra,
  type CuotaAmpliada,
} from './ampliacion-automatica';
import { estadoDePlanEditado } from '../loans/edicion-plan-con-historial';
import { getBogotaDayKey } from '../utils/date-utils';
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
 * Qué hace: por cada crédito operativo o PAGADO con deuda descubierta
 * crea las cuotas que falten para cubrir ese saldo, con el MISMO valor de la
 * cuota regular del plan y vencimientos que continúan la frecuencia desde la
 * última fecha. NO toca monto, saldoPendiente ni ningún dato de la deuda:
 * solo agenda lo que ya se debe. Si las fechas caen en el pasado quedan
 * VENCIDA en la misma transacción — la deuda ya es exigible.
 *
 * Idempotente: corre a diario dentro del proceso de mora y al arranque; si el
 * plan ya cubre el saldo no crea nada.
 */

const trunc = (n: number) => Math.trunc(n + 0.0000001);
const num = (v: unknown) => Number(v ?? 0);

const MAX_CUOTAS_POR_CORRIDA = 1200;

export type PlanMaterializacion = {
  cantidad: number;
  /** monto de cada cuota nueva; la última puede ser menor (resto). */
  valorCuota: number;
  /** Se conserva por compatibilidad: nunca se sube el valor base. */
  valorAjustado: boolean;
};

/**
 * Cuántas cuotas hacen falta y de qué valor, sin tocar datos del crédito.
 * `valorBase` es la cuota regular sin cargos de mora.
 */
export function planMaterializacion(
  falta: number,
  valorBase: number,
): PlanMaterializacion | null {
  if (falta <= 0) return null;
  if (
    !Number.isSafeInteger(falta) ||
    !Number.isSafeInteger(valorBase) ||
    valorBase <= 0
  ) {
    throw new Error(
      'El saldo y la cuota regular deben ser importes válidos en pesos enteros.',
    );
  }
  const cantidad = Math.ceil(falta / valorBase);
  if (cantidad > MAX_CUOTAS_POR_CORRIDA) {
    throw new Error(
      'El calendario excede el límite de seguridad. Revise la cuota pactada antes de continuar.',
    );
  }
  return { cantidad, valorCuota: valorBase, valorAjustado: false };
}

/**
 * Valor de «la misma cuota» del plan: el monto más frecuente entre las cuotas
 * (moda). La última cuota puede ser un remanente ajustado y una cuota
 * adicional puede tener valor arbitrario — la moda representa la cuota
 * regular que el cliente realmente paga.
 */
function valorCuotaRegular(
  cuotas: readonly { monto: unknown; montoInteresMora: unknown }[],
): number {
  const frecuencias = new Map<number, number>();
  for (const c of cuotas) {
    const m = trunc(num(c.monto) - num(c.montoInteresMora));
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

export interface OpcionesMaterializacion {
  /** Actor que origina la materialización (edición administrativa). */
  actor?: { id: string; rol: RolUsuario } | null;
  /** Proceso que la dispara, para la auditoría. */
  origen?: string;
}

export interface ResultadoMaterializacionPrestamo {
  cuotasCreadas: number;
  estadoAnterior: EstadoPrestamo | null;
  estadoNuevo: EstadoPrestamo | null;
}

const sinMaterializacion = (): ResultadoMaterializacionPrestamo => ({
  cuotasCreadas: 0,
  estadoAnterior: null,
  estadoNuevo: null,
});

export function proyectarCuotasDescubiertas(
  prestamo: {
    cuotas: readonly {
      numeroCuota: number;
      estado: EstadoCuota;
      monto: unknown;
      montoPagado: unknown;
      montoInteresMora: unknown;
      fechaVencimiento: Date;
      fechaVencimientoProrroga: Date | null;
    }[];
    frecuenciaPago: FrecuenciaPago;
    tipoPrestamo: string;
    saldoPendiente: unknown;
    interesTotal: unknown;
    interesPagado: unknown;
    interesCondonado: unknown;
  },
  interesYaProgramado: number,
) {
  const falta = saldoSinCuotaQueLoCubra(prestamo);
  const creadas: {
    numeroCuota: number;
    monto: number;
    montoCapital: number;
    montoInteres: number;
    fecha: Date;
  }[] = [];
  if (falta <= 0) return { falta: 0, creadas };
  const plan = planMaterializacion(falta, valorCuotaRegular(prestamo.cuotas))!;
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

  const interesPorRepartir = Math.min(
    falta,
    Math.max(0, trunc(interesPendienteDelCredito - interesYaProgramado)),
  );
  const esArticulo = prestamo.tipoPrestamo === 'ARTICULO';

  let numeroBase = ultima.numeroCuota;
  let restante = falta;
  let interesRestante = esArticulo ? 0 : interesPorRepartir;

  for (let i = 0; i < plan.cantidad; i++) {
    const esUltima = i === plan.cantidad - 1;
    const monto = esUltima ? restante : Math.min(plan.valorCuota, restante);
    if (monto <= 0) break;
    numeroBase += 1;
    const interes = Math.min(
      esUltima
        ? interesRestante
        : Math.round((monto * interesRestante) / Math.max(1, restante)),
      Math.min(monto, interesRestante),
    );
    const capital = monto - interes;
    const fecha =
      frecuencia === FrecuenciaPago.DIARIO && i > 0
        ? calcularFechaVencimiento(creadas[i - 1].fecha, 2, frecuencia)
        : calcularFechaVencimiento(baseFecha, i + 2, frecuencia);
    creadas.push({
      numeroCuota: numeroBase,
      monto,
      montoCapital: capital,
      montoInteres: interes,
      fecha,
    });
    restante -= monto;
    interesRestante -= interes;
  }
  return { falta, creadas };
}

async function materializarUno(
  tx: TransaccionPrisma,
  prestamoId: string,
  opciones: OpcionesMaterializacion = {},
): Promise<ResultadoMaterializacionPrestamo> {
  await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;
  const prestamo = await tx.prestamo.findUnique({
    where: { id: prestamoId },
    select: {
      id: true,
      numeroPrestamo: true,
      eliminadoEn: true,
      estadoAprobacion: true,
      soloPruebaHistorica: true,
      tipoPrestamo: true,
      estado: true,
      frecuenciaPago: true,
      saldoPendiente: true,
      interesTotal: true,
      interesPagado: true,
      interesCondonado: true,
      cuotas: selectCuotas,
    },
  });
  if (
    !prestamo ||
    prestamo.eliminadoEn ||
    prestamo.soloPruebaHistorica ||
    prestamo.estadoAprobacion !== 'APROBADO' ||
    num(prestamo.saldoPendiente) <= 0
  )
    return sinMaterializacion();
  const estadoAnterior = prestamo.estado;
  /*
   * PAGADO entra solo para recuperar créditos que quedaron marcados como
   * liquidados conservando saldo real y sin cuotas pendientes (el bug de la
   * edición administrativa de artículos): al materializar sus cuotas vuelven
   * a operación. Los demás estados cerrados no se tocan.
   */
  if (
    estadoAnterior !== EstadoPrestamo.ACTIVO &&
    estadoAnterior !== EstadoPrestamo.EN_MORA &&
    estadoAnterior !== EstadoPrestamo.PAGADO
  ) {
    return sinMaterializacion();
  }

  const interesYaProgramado = prestamo.cuotas.reduce(
    (total, cuota) =>
      total +
      (cuota.estado === EstadoCuota.PAGADA
        ? 0
        : partesPendientes(cuota).faltaInteres),
    0,
  );
  const { falta, creadas } = proyectarCuotasDescubiertas(
    prestamo,
    interesYaProgramado,
  );
  if (!creadas.length && estadoAnterior !== EstadoPrestamo.PAGADO)
    return sinMaterializacion();

  const hoy = getBogotaDayKey();
  const registros = creadas.map(({ fecha, ...cuota }) => ({
    ...cuota,
    prestamoId: prestamo.id,
    fechaVencimiento: fecha,
    montoInteresMora: 0,
    estado:
      getBogotaDayKey(fecha) < hoy
        ? EstadoCuota.VENCIDA
        : EstadoCuota.PENDIENTE,
    montoPagado: 0,
  }));
  if (registros.length > 0) {
    const { count } = await tx.cuota.createMany({ data: registros });
    if (count !== registros.length)
      throw new Error('No se pudo completar el calendario de cobro.');
  }

  /*
   * Estado resultante tras agendar la deuda descubierta. Si el crédito venía
   * de un PAGADO incoherente (saldo real > 0) vuelve a operación; si sus
   * cuotas nuevas ya vencieron queda EN_MORA y si son futuras ACTIVO. Sin
   * esto, la materialización al editar dejaba el crédito ACTIVO con cuotas
   * atrasadas hasta la corrida de mora siguiente.
   */
  const estadoBase =
    estadoAnterior === EstadoPrestamo.PAGADO
      ? EstadoPrestamo.ACTIVO
      : estadoAnterior;
  const estadoNuevo = estadoDePlanEditado(
    estadoBase,
    [
      ...prestamo.cuotas.map((c) => ({
        id: c.id,
        numeroCuota: c.numeroCuota,
        fechaVencimiento: c.fechaVencimiento,
        fechaVencimientoProrroga: c.fechaVencimientoProrroga,
        extensionId: null,
        monto: num(c.monto),
        montoCapital: num(c.montoCapital),
        montoInteres: num(c.montoInteres),
        montoPagado: num(c.montoPagado),
        montoInteresMora: num(c.montoInteresMora),
        estado: c.estado,
        fechaPago: null,
        detalles: 0,
      })),
      ...creadas.map((c) => ({
        id: `materializada-${c.numeroCuota}`,
        numeroCuota: c.numeroCuota,
        fechaVencimiento: c.fecha,
        fechaVencimientoProrroga: null,
        extensionId: null,
        monto: c.monto,
        montoCapital: c.montoCapital,
        montoInteres: c.montoInteres,
        montoPagado: 0,
        montoInteresMora: 0,
        estado: EstadoCuota.PENDIENTE,
        fechaPago: null,
        detalles: 0,
      })),
    ],
    hoy,
  );
  const cambiaEstado = estadoNuevo !== estadoAnterior;

  await tx.prestamo.update({
    where: { id: prestamo.id },
    data: {
      ...(creadas.length
        ? {
            cantidadCuotas: prestamo.cuotas.length + creadas.length,
            fechaFin: creadas[creadas.length - 1].fecha,
          }
        : {}),
      ...(opciones.actor || opciones.origen === 'COBRO'
        ? {}
        : { version: { increment: 1 } }),
      estadoSincronizacion: 'PENDIENTE',
      ...(cambiaEstado ? { estado: estadoNuevo } : {}),
    },
  });

  await tx.registroAuditoria.create({
    data: {
      usuarioId: opciones.actor?.id ?? null,
      rolUsuario: opciones.actor?.rol ?? null,
      accion: 'MATERIALIZAR_CUOTAS_SALDO_DESCUBIERTO',
      entidad: 'Prestamo',
      entidadId: prestamo.id,
      valoresNuevos: {
        motivo: creadas.length
          ? 'Se agendó el saldo descubierto sin modificar la deuda.'
          : 'Se recuperó el estado operativo de un crédito con saldo y cuotas pendientes.',
        script: 'materializar-cuotas-plan-agotado.ts',
        origen: opciones.origen ?? 'SERVICIO_MATERIALIZACION',
        numeroPrestamo: prestamo.numeroPrestamo,
        saldoDescubierto: falta,
        cuotasCreadas: creadas.length,
        primeraCuota: creadas[0]?.numeroCuota ?? null,
        ultimaCuota: creadas.at(-1)?.numeroCuota ?? null,
        ...(cambiaEstado ? { estadoAnterior, estadoNuevo } : {}),
      },
      cambios: { diff: 'auto-mora' },
    },
  });
  return {
    cuotasCreadas: creadas.length,
    estadoAnterior: cambiaEstado ? estadoAnterior : null,
    estadoNuevo: cambiaEstado ? estadoNuevo : null,
  };
}

/**
 * Materializa las cuotas que faltan para cubrir el saldo descubierto de un
 * crédito dentro de una transacción ya abierta. Pensado para que la edición
 * administrativa deje el plan cubriendo la deuda en la misma transacción.
 */
export async function materializarCuotasDePrestamoEnTx(
  tx: TransaccionPrisma,
  prestamoId: string,
  opciones: OpcionesMaterializacion = {},
): Promise<ResultadoMaterializacionPrestamo> {
  return materializarUno(tx, prestamoId, opciones);
}

/** Si el cobro gana la carrera al barrido, usa el mismo calendario, no
 * una cuota gigante por toda la deuda. El llamador ya bloqueó el préstamo. */
export async function asegurarCuotaParaSaldoDescubierto(
  tx: TransaccionPrisma,
  prestamo: {
    id: string;
    estado: EstadoPrestamo;
    saldoPendiente: unknown;
    cuotas: CuotaFila[];
  },
  montoPago: number,
): Promise<CuotaAmpliada | null> {
  if (!elPagoNecesitaCuotaNueva(prestamo, montoPago)) return null;
  const resultado = await materializarUno(tx, prestamo.id, { origen: 'COBRO' });
  if (!resultado.cuotasCreadas)
    throw new Error(
      'El calendario del crédito no está disponible para cobrar.',
    );
  if (resultado.estadoNuevo) prestamo.estado = resultado.estadoNuevo;
  const nuevas = await tx.cuota.findMany({
    where: { prestamoId: prestamo.id },
    orderBy: { numeroCuota: 'desc' },
    take: resultado.cuotasCreadas,
    include: aplicacionVigente,
  });
  if (nuevas.length !== resultado.cuotasCreadas)
    throw new Error('El calendario quedó incompleto.');
  nuevas.reverse();
  prestamo.cuotas.push(...nuevas);
  return { numeroCuota: nuevas[0].numeroCuota, monto: Number(nuevas[0].monto) };
}

/**
 * Barre los créditos vigentes y materializa las cuotas que falten para
 * cubrir el saldo descubierto. Incluye PAGADO con saldo real > 0 para
 * recuperar los créditos que quedaron marcados como liquidados sin estarlo:
 * al materializar cuotas vuelven a estado operativo. Devuelve cuántos
 * créditos/cuotas tocó.
 */
export async function materializarCuotasPlanAgotado(
  prisma: PrismaService,
): Promise<{ creditos: number; cuotasCreadas: number }> {
  const logger = new Logger('MaterializarCuotasPlanAgotado');
  const candidatos = await prisma.prestamo.findMany({
    where: {
      estado: { in: ['ACTIVO', 'EN_MORA', 'PAGADO'] },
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
      const resultado = await prisma.$transaction((tx) =>
        materializarUno(tx, candidato.id, {
          origen: 'MATERIALIZACION_PROACTIVA',
        }),
      );
      if (resultado.cuotasCreadas > 0 || resultado.estadoNuevo) {
        creditos += 1;
        cuotasCreadas += resultado.cuotasCreadas;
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
