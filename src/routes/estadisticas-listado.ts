import { InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import type { DatosVisitas } from './datos-visitas';
import { getBogotaStartEndOfDay } from '../utils/date-utils';

// Las visitas ya cargaron cuotas, pagos y ausencias de ESTA ruta.
// Un cliente con dos asignaciones no duplica la cartera.
export function moraDelListado(datos: DatosVisitas, inicio: Date) {
  const conPago = new Set(
    datos.pagosDeHoy
      .filter((p) => p.origenGestion !== 'CIERRE_PENDIENTE')
      .map((p) => p.clienteId),
  );
  const excluidos = new Set(
    datos.registrosVisitas
      .filter(
        (v) =>
          [
            'ausente',
            'reprogramado',
            'reprogramada',
            'reprogramacion',
            'reprogramación',
          ].includes(v.estadoVisita.toLowerCase()) && !conPago.has(v.clienteId),
      )
      .map((v) => v.clienteId),
  );
  const vistos = new Set<string>();
  let vencido = 0,
    saldo = 0;
  for (const a of datos.asignaciones) {
    if (excluidos.has(a.cliente.id)) continue;
    for (const p of a.cliente.prestamos) {
      if (
        vistos.has(p.id) ||
        !(p.estado === 'ACTIVO' || p.estado === 'EN_MORA')
      )
        continue;
      vistos.add(p.id);
      saldo += Number(p.saldoPendiente);
      const totalVencido = datos.moraPorPrestamo?.get(p.id);
      if (totalVencido !== undefined) vencido += totalVencido;
      else
        for (const c of p.cuotas)
          if (c.estado !== 'PAGADA' && c.fechaVencimiento < inicio)
            vencido += Number(c.monto);
    }
  }
  return saldo > 0 ? (vencido / saldo) * 100 : 0;
}

// La fecha contable es la del movimiento, no la fecha operativa que se regulariza.
export async function leerRecaudoContable(
  // `Prisma.TransactionClient` es el cliente SIN extender, y el de este proyecto
  // lleva la extension que intercepta las escrituras: con ese tipo, pasarle
  // `this.prisma` no compila. El alias del repo es `TransaccionPrisma`, y su
  // comentario en `prisma.service.ts` describe exactamente este error.
  db: TransaccionPrisma,
  ids: string[],
  inicio: Date,
  fin: Date,
) {
  if (!ids.length)
    return new Map<string, { contable: number; regularizado: number }>();
  const filas = await db.$queryRaw<
    { rutaId: string; contable: number; regularizado: number }[]
  >`
    SELECT "rutaId", SUM(monto)::float8 AS contable, SUM(regularizado)::float8 AS regularizado FROM (
      SELECT l."rutaId", p."montoTotal" AS monto,
        CASE WHEN p."origenGestion"='CIERRE_PENDIENTE' THEN p."montoTotal" ELSE 0 END AS regularizado
      FROM "Pago" p JOIN "Prestamo" l ON l.id=p."prestamoId"
      WHERE l."rutaId" IN (${Prisma.join(ids)}) AND p."fechaPago" BETWEEN ${inicio} AND ${fin}
        AND NOT EXISTS (SELECT 1 FROM "reversiones_pago" r WHERE r."pagoId" = p.id)
      UNION ALL
      SELECT c."rutaId", t.monto, 0 FROM "Transaccion" t JOIN cajas c ON c.id=t."cajaId"
      WHERE c."rutaId" IN (${Prisma.join(ids)}) AND c.activa AND t.tipo='INGRESO'
        AND t."tipoReferencia"='CUOTA_INICIAL' AND t."fechaTransaccion" BETWEEN ${inicio} AND ${fin}
    ) movimientos GROUP BY "rutaId"
  `;
  return new Map(filas.map((f) => [f.rutaId, f]));
}

/**
 * Las cifras del encabezado del listado de rutas.
 *
 * Estaba en `routes.service.ts` y no dependia de nada del servicio mas que de
 * Prisma, asi que vive aqui con las otras lecturas del listado. El error que
 * lanza es el mismo de antes, a proposito: es el contrato con el frontend.
 *
 * Las dos cifras de dinero tienen su regla, y las dos estan caracterizadas en
 * `las-estadisticas-del-listado.spec.ts`:
 *
 * - la cobranza de hoy EXCLUYE los pagos de cierre pendiente, porque un pago
 *   registrado al cerrar una jornada atrasada no es recaudo de hoy;
 * - la meta SUMA las cuotas acumuladas de cada credito (`_sum`, no `_max`):
 *   quedarse con la mayor dejaba fuera la mora arrastrada.
 */
export async function leerEstadisticasDeRutas(db: TransaccionPrisma) {
  try {
    const [
      totalRutas,

      rutasActivas,

      rutasInactivas,

      totalClientesAsignados,

      cobranzaHoy,

      metaHoy,
    ] = await Promise.all([
      db.ruta.count({ where: { eliminadoEn: null } }),

      db.ruta.count({ where: { activa: true, eliminadoEn: null } }),

      db.ruta.count({ where: { activa: false, eliminadoEn: null } }),

      db.asignacionRuta.count({ where: { activa: true } }),

      // Cobranza de hoy

      (async () => {
        const { startDate: hoyInicio, endDate: hoyFin } =
          getBogotaStartEndOfDay(new Date());

        const result = await db.pago.aggregate({
          where: {
            reversion: null,
            fechaPago: {
              gte: hoyInicio,
              lte: hoyFin,
            },
            OR: [
              { origenGestion: null },
              { origenGestion: { not: 'CIERRE_PENDIENTE' } },
            ],
          },

          _sum: {
            montoTotal: true,
          },
        });

        return result._sum.montoTotal?.toNumber() || 0;
      })(),

      // Meta de hoy (nominal: una cuota por crédito activo/mora/pagado hoy)
      (async () => {
        const { startDate: hoyUTC } = getBogotaStartEndOfDay(new Date());
        // BUG-07 FIX: usar _sum en vez de _max para reflejar la meta real (cuotas acumuladas).
        const result = await db.cuota.groupBy({
          by: ['prestamoId'],
          where: {
            fechaVencimiento: { lte: hoyUTC },
            prestamo: { estado: { in: ['ACTIVO', 'EN_MORA', 'PAGADO'] } },
            estado: { in: ['PENDIENTE', 'PARCIAL', 'VENCIDA', 'PRORROGADA'] },
          },
          _sum: { monto: true },
        });
        return result.reduce((sum, r) => sum + (Number(r._sum.monto) || 0), 0);
      })(),
    ]);

    // Obtener supervisores únicos

    const supervisores = await db.ruta.groupBy({
      by: ['supervisorId'],

      where: {
        eliminadoEn: null,

        supervisorId: { not: null },
      },

      _count: {
        _all: true,
      },
    });

    const totalSupervisores = supervisores.length;

    return {
      totalRutas,

      rutasActivas,

      rutasInactivas,

      totalClientesAsignados,

      cobranzaHoy,

      metaHoy,

      porcentajeAvance: metaHoy > 0 ? (cobranzaHoy / metaHoy) * 100 : 0,

      totalSupervisores,
    };
  } catch {
    // Respuesta genérica a propósito: el detalle queda en los logs del
    // servidor y no se filtra la causa interna al cliente.
    throw new InternalServerErrorException('Error al obtener estadísticas');
  }
}
