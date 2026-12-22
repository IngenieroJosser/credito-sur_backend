import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EstadoCuota } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';

/*
 * Corrección única al arranque — crédito de Carmen Bejarano (artículo,
 * carga histórica). Los pagos administrativos registrados por error sobre
 * las cuotas finales del plan corresponden a las primeras cuotas.
 *
 * Son DetallePago reales, así que el flujo normal de edición de plan no
 * puede moverlos: este script reasigna `cuotaId` de cada detalle a la
 * cuota que le corresponde, recalcula `montoPagado`, `fechaPago` y
 * `estado` de las cuotas afectadas y marca los pagos y el crédito para
 * resincronización. Los totales del crédito no cambian: el dinero es el
 * mismo, solo cambia la cuota que lo recibe.
 *
 * Patrón aplicado: los detalles están en un SUFIJO del plan y el prefijo
 * está limpio. Cada cuota del sufijo le cede sus detalles a la cuota del
 * prefijo en la misma posición del tramo.
 *
 * Idempotente: si los detalles ya están en el prefijo solo deja constancia
 * en auditoría. Si el estado no coincide con el patrón esperado, se omite
 * con error en el log y se reintenta en el próximo arranque. Nunca lanza:
 * un fallo aquí no puede tumbar el arranque del backend.
 */
const ACCION_AUDITORIA = 'CORRECCION_CARMEN_BEJARANO_PAGOS_ARRANQUE';
const NOMBRE_CLIENTE = 'carmen bejarano';

@Injectable()
export class CorreccionCarmenBejaranoArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionCarmenBejaranoArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await this.ejecutar();
    } catch (error) {
      this.logger.error(
        `Corrección de pagos del crédito de Carmen Bejarano falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async ejecutar(): Promise<void> {
    const yaAuditado = await this.prisma.registroAuditoria.findFirst({
      where: { accion: ACCION_AUDITORIA, entidad: 'Prestamo' },
      select: { id: true },
    });
    if (yaAuditado) return;

    const prestamo = await this.prisma.prestamo.findFirst({
      where: {
        eliminadoEn: null,
        tipoPrestamo: 'ARTICULO',
        cliente: {
          OR: [
            {
              nombres: { contains: 'carmen', mode: 'insensitive' },
              apellidos: { contains: 'bejarano', mode: 'insensitive' },
            },
            {
              nombres: { contains: 'bejarano', mode: 'insensitive' },
              apellidos: { contains: 'carmen', mode: 'insensitive' },
            },
          ],
        },
      },
      select: {
        id: true,
        numeroPrestamo: true,
        cargaHistoricaEn: true,
        cliente: { select: { nombres: true, apellidos: true } },
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: {
            id: true,
            numeroCuota: true,
            monto: true,
            montoPagado: true,
            fechaPago: true,
            fechaVencimiento: true,
            fechaVencimientoProrroga: true,
            estado: true,
            detallesPago: { select: { id: true, pagoId: true, monto: true } },
          },
        },
      },
    });
    if (!prestamo) return;

    const nombreCliente = `${prestamo.cliente?.nombres ?? ''} ${prestamo.cliente?.apellidos ?? ''}`
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
    if (!nombreCliente.includes(NOMBRE_CLIENTE)) {
      this.logger.warn(
        `El préstamo ${prestamo.numeroPrestamo} no corresponde a Carmen Bejarano (cliente: "${nombreCliente}"): se omite.`,
      );
      return;
    }
    /*
     * No se exige carga histórica: el crédito de Carmen se creó en el
     * sistema (ART-000003) y los pagos mal registrados son DetallePago
     * reales. El patrón sufijo-con-detalles + prefijo limpio es la guarda.
     */

    const cuotas = prestamo.cuotas;
    const detallesAntes = new Map(
      cuotas.map((c) => [
        c.id,
        c.detallesPago.reduce((s, d) => s + Number(d.monto), 0),
      ]),
    );
    // ¿Los detalles ya forman un prefijo contiguo del plan? Entonces la
    // corrección ya se aplicó (o nunca hizo falta) y solo queda sellar.
    const ultimoConPago = cuotas.reduce(
      (acc, c, i) => (c.detallesPago.length > 0 ? i : acc),
      -1,
    );
    const detallesEnPrefijo =
      ultimoConPago >= 0 &&
      cuotas.every((c, i) =>
        i <= ultimoConPago
          ? c.detallesPago.length > 0
          : c.detallesPago.length === 0,
      );
    if (detallesEnPrefijo) {
      await this.sellarAuditoria(prestamo.id, 'pagos ya en las primeras cuotas');
      return;
    }
    const primeraConPago = cuotas.findIndex((c) => c.detallesPago.length > 0);
    if (primeraConPago <= 0) {
      this.logger.warn(
        `El plan de ${prestamo.numeroPrestamo} tiene detalles de pago en una posición inesperada: se omite.`,
      );
      return;
    }

    // Patrón esperado: sufijo con detalles, prefijo limpio, sufijo ≤ prefijo.
    const sufijo = cuotas.slice(primeraConPago);
    const prefijo = cuotas.slice(0, primeraConPago);
    const prefijoLimpio = prefijo.every((c) => c.detallesPago.length === 0);
    const sufijoCompleto = sufijo.every((c) => c.detallesPago.length > 0);
    if (!prefijoLimpio || !sufijoCompleto || sufijo.length > prefijo.length) {
      this.logger.warn(
        `El plan de ${prestamo.numeroPrestamo} no sigue el patrón pagos-al-final (prefijo limpio + sufijo con detalles): se omite.`,
      );
      return;
    }

    const hoy = getBogotaDayKey(new Date());
    const movimientos: Array<Record<string, unknown>> = [];

    await this.prisma.$transaction(async (tx) => {
      // Mover los detalles del sufijo al prefijo en la misma posición.
      for (let j = 0; j < sufijo.length; j++) {
        const origen = sufijo[j];
        const destino = prefijo[j];
        const detalles = origen.detallesPago;
        // Un pago no puede tener dos detalles en la misma cuota destino.
        const conflicto = await tx.detallePago.findFirst({
          where: {
            pagoId: { in: detalles.map((d) => d.pagoId) },
            cuotaId: destino.id,
          },
          select: { id: true },
        });
        if (conflicto) {
          throw new Error(
            `El pago del detalle de la cuota ${origen.numeroCuota} ya tiene un detalle en la cuota ${destino.numeroCuota}: se omite la corrección.`,
          );
        }
        for (const detalle of detalles) {
          await tx.detallePago.update({
            where: { id: detalle.id },
            data: { cuotaId: destino.id },
          });
        }
        movimientos.push({
          detalleIds: detalles.map((d) => d.id),
          pagoIds: [...new Set(detalles.map((d) => d.pagoId))],
          desdeCuota: origen.numeroCuota,
          haciaCuota: destino.numeroCuota,
          monto: detalles.reduce((s, d) => s + Number(d.monto), 0),
        });
      }

      // Recalcular las cuotas afectadas: las del prefijo que recibieron
      // detalles y las del sufijo que los cedieron.
      const afectadas = [...prefijo.slice(0, sufijo.length), ...sufijo];
      for (const cuota of afectadas) {
        const detalles = await tx.detallePago.findMany({
          where: { cuotaId: cuota.id },
          select: {
            monto: true,
            pago: { select: { fechaPago: true } },
          },
        });
        const sumaDetalles = detalles.reduce((s, d) => s + Number(d.monto), 0);
        // Lo abonado sin DetallePago (supuesto de la importación) se conserva.
        const abonadoSupuesto = Math.max(
          0,
          Number(cuota.montoPagado) - (detallesAntes.get(cuota.id) ?? 0),
        );
        const nuevoPagado = abonadoSupuesto + sumaDetalles;
        const fechaPago = detalles.length
          ? new Date(Math.max(...detalles.map((d) => d.pago.fechaPago.getTime())))
          : nuevoPagado > 0
            ? cuota.fechaPago
            : null;
        const vencida =
          getBogotaDayKey(cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento) <
          hoy;
        const estado =
          nuevoPagado >= Number(cuota.monto)
            ? EstadoCuota.PAGADA
            : nuevoPagado > 0
              ? EstadoCuota.PARCIAL
              : vencida
                ? EstadoCuota.VENCIDA
                : EstadoCuota.PENDIENTE;
        await tx.cuota.update({
          where: { id: cuota.id },
          data: { montoPagado: nuevoPagado, fechaPago, estado },
        });
      }

      await tx.prestamo.update({
        where: { id: prestamo.id },
        data: { estadoSincronizacion: 'PENDIENTE' },
      });
      const pagoIds = [
        ...new Set(movimientos.flatMap((m) => m.pagoIds as string[])),
      ];
      if (pagoIds.length) {
        await tx.pago.updateMany({
          where: { id: { in: pagoIds } },
          data: { estadoSincronizacion: 'PENDIENTE' },
        });
      }
    });

    // Verificación final antes de sellar con la auditoría.
    const despues = await this.prisma.prestamo.findUniqueOrThrow({
      where: { id: prestamo.id },
      select: {
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: {
            numeroCuota: true,
            montoPagado: true,
            estado: true,
            detallesPago: { select: { id: true } },
          },
        },
      },
    });
    const ok =
      despues.cuotas
        .slice(0, sufijo.length)
        .every((c) => c.detallesPago.length > 0) &&
      despues.cuotas.slice(sufijo.length).every((c) => c.detallesPago.length === 0);
    if (!ok) {
      this.logger.error(
        `La corrección de pagos de ${prestamo.numeroPrestamo} no dejó los detalles en las primeras cuotas: se reintentará en el próximo arranque.`,
      );
      return;
    }

    await this.prisma.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: ACCION_AUDITORIA,
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        valoresAnteriores: {
          pagosEnCuotasFinales: sufijo.map((c) => ({
            cuota: c.numeroCuota,
            montoPagado: Number(c.montoPagado),
          })),
        },
        valoresNuevos: {
          motivo:
            'Pagos administrativos registrados por error en las cuotas finales del plan; corresponden a las primeras cuotas.',
          script: 'correccion-carmen-bejarano-arranque.ts',
          movimientos,
          cuotasDespues: despues.cuotas.map((c) => ({
            cuota: c.numeroCuota,
            montoPagado: Number(c.montoPagado),
            estado: c.estado,
            detalles: c.detallesPago.length,
          })),
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
    this.logger.log(
      `${prestamo.numeroPrestamo}: pagos de Carmen Bejarano movidos a las primeras cuotas. No volverá a corregirse.`,
    );
  }

  private async sellarAuditoria(prestamoId: string, estado: string): Promise<void> {
    await this.prisma.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: ACCION_AUDITORIA,
        entidad: 'Prestamo',
        entidadId: prestamoId,
        valoresNuevos: {
          motivo: 'Verificación al arranque: los pagos ya estaban en las primeras cuotas.',
          script: 'correccion-carmen-bejarano-arranque.ts',
          estado,
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
  }
}
