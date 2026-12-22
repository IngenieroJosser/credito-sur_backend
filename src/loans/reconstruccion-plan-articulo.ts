import { Logger } from '@nestjs/common';
import { EstadoCuota } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';
import {
  registrarAuditoriaArranque,
  type EscrituraAuditoria,
} from './correccion-arranque-compartida';

/*
 * Reconstrucción directa del plan de un crédito de artículo histórico
 * cuando ninguna vía existente lo admite:
 *
 *  - Crédito PAGADO con plan que no cubre la deuda real (la corrección de
 *    histórico exige ACTIVO/EN_MORA, la reapertura exige una cuota con
 *    pendiente y la edición administrativa exige correcciones de cuota que
 *    la reconstrucción prohíbe).
 *  - Plan persistido que no concilia con el capital (p. ej. 3 cuotas por
 *    $600.000 contra $1.600.000 financiados): la corrección de histórico se
 *    niega a reinterpretar ajustes previos y no sabe crear cuotas nuevas.
 *
 * Solo aplica cuando TODAS las cuotas son abonado asumido de la importación:
 * sin DetallePago de caja real, prórroga, cargo de mora ni interés
 * condonado. En una transacción: borra las cuotas ficticias, crea las del
 * plan de la tarjeta física con el abonado en cascada, recalcula saldo y
 * estado, y audita. Devuelve el resultado para que el llamador decida cómo
 * registrarlo; nunca lanza por las guardas (devuelve `reconstruido: false`
 * con el motivo).
 */
export interface ReconstruccionPlanArticulo {
  prestamoId: string;
  precio: number;
  inicial: number;
  abonos: number;
  cantidadCuotas: number;
  motivo: string;
  /** Nombre del script/proceso que la origina, para la auditoría. */
  script: string;
  accionAuditoria: string;
}

export interface ResultadoReconstruccion {
  reconstruido: boolean;
  motivo?: string;
  estado?: string;
  saldo?: number;
}

const SELECT_PRESTAMO = {
  id: true,
  numeroPrestamo: true,
  estado: true,
  tipoPrestamo: true,
  cargaHistoricaEn: true,
  frecuenciaPago: true,
  fechaPrimerCobro: true,
  interesCondonado: true,
  cuotas: {
    select: {
      id: true,
      numeroCuota: true,
      estado: true,
      monto: true,
      montoPagado: true,
      fechaVencimiento: true,
      fechaVencimientoProrroga: true,
      extensionId: true,
      montoInteresMora: true,
      fechaPago: true,
      _count: { select: { detallesPago: true } },
    },
  },
} as const;

export async function reconstruirPlanArticuloHistorico(
  prisma: PrismaService,
  datos: ReconstruccionPlanArticulo,
): Promise<ResultadoReconstruccion> {
  const financiado = datos.precio - datos.inicial;
  const valorCuota = Math.round(financiado / datos.cantidadCuotas);
  if (
    valorCuota < 1 ||
    datos.abonos > financiado ||
    datos.cantidadCuotas < 1 ||
    datos.cantidadCuotas > 3600
  ) {
    return {
      reconstruido: false,
      motivo: 'Las condiciones no forman un plan válido.',
    };
  }

  const prestamo = await prisma.prestamo.findFirst({
    where: { id: datos.prestamoId, eliminadoEn: null },
    select: SELECT_PRESTAMO,
  });
  if (!prestamo) {
    return { reconstruido: false, motivo: 'Crédito no encontrado.' };
  }
  if (prestamo.tipoPrestamo !== 'ARTICULO' || !prestamo.cargaHistoricaEn) {
    return {
      reconstruido: false,
      motivo: 'El crédito no es un artículo de carga histórica.',
    };
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamo.id} FOR UPDATE`;

    // Guardas: ninguna cuota puede tener dinero real detrás.
    const conDinero = prestamo.cuotas.find(
      (c) =>
        c.extensionId ||
        c.fechaVencimientoProrroga ||
        c.estado === EstadoCuota.PRORROGADA ||
        Number(c.montoInteresMora) > 0,
    );
    if (conDinero) {
      return {
        reconstruido: false,
        motivo: `La cuota ${conDinero.numeroCuota} tiene prórroga o mora.`,
      };
    }
    if (Number(prestamo.interesCondonado) > 0) {
      return {
        reconstruido: false,
        motivo: 'El crédito tiene interés condonado.',
      };
    }
    const conDetalles = prestamo.cuotas.filter(
      (c) => c._count.detallesPago > 0,
    );
    if (conDetalles.length > 0) {
      const pagos = await tx.detallePago.findMany({
        where: { cuotaId: { in: conDetalles.map((c) => c.id) } },
        select: { pago: { select: { numeroPago: true } } },
      });
      const numeros = pagos.map((d) => d.pago.numeroPago);
      const trxReales = numeros.length
        ? await tx.transaccion.count({
            where: { referenciaId: { in: numeros }, tipoReferencia: 'PAGO' },
          })
        : 0;
      if (trxReales > 0) {
        return {
          reconstruido: false,
          motivo: 'El crédito tiene pagos reales de caja.',
        };
      }
    }

    // Plan nuevo: N cuotas del valor financiado, cascada del abonado.
    const baseFecha =
      prestamo.fechaPrimerCobro ??
      [...prestamo.cuotas].sort((a, b) => a.numeroCuota - b.numeroCuota)[0]
        ?.fechaVencimiento;
    if (!baseFecha) {
      return { reconstruido: false, motivo: 'Sin fecha base para el plan.' };
    }
    const frecuencia = prestamo.frecuenciaPago;
    let restanteAbono = datos.abonos;
    const nuevas: Array<{
      numeroCuota: number;
      fechaVencimiento: Date;
      monto: number;
      montoPagado: number;
      estado: EstadoCuota;
    }> = [];
    for (let i = 1; i <= datos.cantidadCuotas; i++) {
      const monto =
        i === datos.cantidadCuotas
          ? financiado - valorCuota * (datos.cantidadCuotas - 1)
          : valorCuota;
      const pagado = Math.min(monto, Math.max(0, restanteAbono));
      restanteAbono -= pagado;
      nuevas.push({
        numeroCuota: i,
        fechaVencimiento: calcularFechaVencimiento(baseFecha, i, frecuencia),
        monto,
        montoPagado: pagado,
        estado:
          pagado >= monto
            ? EstadoCuota.PAGADA
            : pagado > 0
              ? EstadoCuota.PARCIAL
              : EstadoCuota.PENDIENTE,
      });
    }

    const hoy = getBogotaDayKey(new Date());
    const saldoNuevo = datos.precio - datos.inicial - datos.abonos;
    /*
     * Agregados de pago del crédito: el plan nuevo es todo capital (las
     * cuotas se crean con montoInteres = 0 y las guardas excluyen mora e
     * interés condonado), así que lo abonado en cuotas ES el capital
     * pagado. Sin esto `capitalPagado`/`totalPagado` quedan con el valor
     * de la importación y el "Resumen de la Cuenta" del artículo muestra
     * un saldo viejo (saldoArticulo = obligación − capitalPagado − ...).
     */
    const abonadoCuotas = nuevas.reduce((s, c) => s + c.montoPagado, 0);
    const estadoNuevo = nuevas.some(
      (c) => c.montoPagado < c.monto && getBogotaDayKey(c.fechaVencimiento) < hoy,
    )
      ? 'EN_MORA'
      : 'ACTIVO';

    const cuotasViejas = prestamo.cuotas.map((c) => ({
      numeroCuota: c.numeroCuota,
      estado: c.estado,
      monto: Number(c.monto),
      montoPagado: Number(c.montoPagado),
      fechaVencimiento: c.fechaVencimiento,
    }));
    await tx.cuota.deleteMany({ where: { prestamoId: prestamo.id } });
    await tx.cuota.createMany({
      data: nuevas.map((c) => ({
        prestamoId: prestamo.id,
        numeroCuota: c.numeroCuota,
        fechaVencimiento: c.fechaVencimiento,
        monto: c.monto,
        montoCapital: c.monto,
        montoInteres: 0,
        montoInteresMora: 0,
        estado: c.estado,
        montoPagado: c.montoPagado,
        fechaPago: c.montoPagado > 0 ? c.fechaVencimiento : null,
      })),
    });
    await tx.prestamo.update({
      where: { id: prestamo.id },
      data: {
        cantidadCuotas: datos.cantidadCuotas,
        saldoPendiente: saldoNuevo,
        estado: estadoNuevo,
        fechaFin: nuevas[nuevas.length - 1].fechaVencimiento,
        monto: financiado,
        precioVentaArticulo: datos.precio,
        cuotaInicial: datos.inicial,
        capitalPagado: abonadoCuotas,
        totalPagado: abonadoCuotas,
        interesPagado: 0,
        interesMoraPagado: 0,
        estadoSincronizacion: 'PENDIENTE',
        version: { increment: 1 },
      },
    });
    await registrarAuditoriaArranque(tx as EscrituraAuditoria, {
      accion: datos.accionAuditoria,
      prestamoId: prestamo.id,
      motivo: datos.motivo,
      script: datos.script,
      valoresAnteriores: {
        cuotas: cuotasViejas,
        estado: prestamo.estado ?? 'DESCONOCIDO',
      },
      valoresNuevos: {
        cantidadCuotas: datos.cantidadCuotas,
        estado: estadoNuevo,
        saldo: saldoNuevo,
        capitalPagado: abonadoCuotas,
        totalPagado: abonadoCuotas,
        cuotas: nuevas.map((c) => ({
          cuota: c.numeroCuota,
          monto: c.monto,
          pagado: c.montoPagado,
          estado: c.estado,
        })),
      },
    });
    return {
      reconstruido: true,
      estado: estadoNuevo,
      saldo: saldoNuevo,
    };
  });
}
