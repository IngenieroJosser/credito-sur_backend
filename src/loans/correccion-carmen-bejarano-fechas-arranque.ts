import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EstadoCuota, FrecuenciaPago } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';
import { getBogotaDayKey } from '../utils/date-utils';

/*
 * Corrección única al arranque — crédito ART-000003 de Carmen Bejarano.
 *
 * Los pagos de las cuotas 7 y 8 ya se movieron a las cuotas 1 y 2
 * (correccion-carmen-bejarano-arranque.ts). Lo que queda: las cuotas 7 y 8
 * conservan el vencimiento ficticio 21 dic 2026, que las deja VENCIDA y
 * les pega el badge de la visita de ruta de ese día («Pagado Yordan /
 * Registró Yeny») porque Gestión ruta empareja por fecha.
 *
 * Este script les asigna el vencimiento que les corresponde en la
 * secuencia quincenal (anclada en la cuota 6) y las devuelve a PENDIENTE.
 * No toca montos ni pagos: solo calendario y estado.
 *
 * Idempotente: si las cuotas 7 y 8 ya tienen fecha futura y están
 * PENDIENTE solo sella la auditoría. Si el estado no calza, se omite con
 * warn y reintenta al próximo arranque. Nunca lanza.
 */
const PRESTAMO_ID = '0ef040e5-1989-43b1-848c-13f6a3174509';
const CUOTAS_A_LIMPIAR = [7, 8];
const ACCION_AUDITORIA = 'CORRECCION_CARMEN_BEJARANO_FECHAS_ARRANQUE';

@Injectable()
export class CorreccionCarmenBejaranoFechasArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionCarmenBejaranoFechasArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await this.ejecutar();
    } catch (error) {
      this.logger.error(
        `Corrección de fechas del crédito de Carmen Bejarano falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async ejecutar(): Promise<void> {
    const yaAuditado = await this.prisma.registroAuditoria.findFirst({
      where: { accion: ACCION_AUDITORIA, entidad: 'Prestamo', entidadId: PRESTAMO_ID },
      select: { id: true },
    });
    if (yaAuditado) return;

    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: PRESTAMO_ID, eliminadoEn: null },
      select: {
        id: true,
        numeroPrestamo: true,
        frecuenciaPago: true,
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: {
            id: true,
            numeroCuota: true,
            monto: true,
            montoPagado: true,
            estado: true,
            fechaVencimiento: true,
            fechaPago: true,
            fechaVencimientoProrroga: true,
            extensionId: true,
            montoInteresMora: true,
            detallesPago: { select: { id: true } },
          },
        },
      },
    });
    if (!prestamo) return;

    const porNumero = new Map(prestamo.cuotas.map((c) => [c.numeroCuota, c]));
    const objetivo = CUOTAS_A_LIMPIAR.map((n) => porNumero.get(n)).filter(
      (c): c is NonNullable<typeof c> => Boolean(c),
    );
    if (objetivo.length !== CUOTAS_A_LIMPIAR.length) {
      this.logger.warn(
        `El crédito ${prestamo.numeroPrestamo} no tiene las cuotas ${CUOTAS_A_LIMPIAR.join(',')}: se omite.`,
      );
      return;
    }

    // Guardia: solo se tocan cuotas sin dinero ni historial de pago.
    const bloqueada = objetivo.find(
      (c) =>
        c.detallesPago.length > 0 ||
        Number(c.montoPagado) > 0 ||
        Number(c.montoInteresMora) > 0 ||
        c.extensionId ||
        c.fechaVencimientoProrroga ||
        c.fechaPago,
    );
    if (bloqueada) {
      this.logger.warn(
        `La cuota ${bloqueada.numeroCuota} de ${prestamo.numeroPrestamo} tiene pagos o historial: se omite la corrección de fechas.`,
      );
      return;
    }

    const ancla = porNumero.get(CUOTAS_A_LIMPIAR[0] - 1);
    if (!ancla) {
      this.logger.warn(
        `El crédito ${prestamo.numeroPrestamo} no tiene la cuota ancla ${CUOTAS_A_LIMPIAR[0] - 1}: se omite.`,
      );
      return;
    }

    const frecuencia = prestamo.frecuenciaPago as FrecuenciaPago;
    const hoy = getBogotaDayKey(new Date());
    const cambios: Array<Record<string, unknown>> = [];
    let yaLimpias = true;

    for (const cuota of objetivo) {
      const indice = cuota.numeroCuota - ancla.numeroCuota; // 1 y 2
      const nuevaFecha = calcularFechaVencimiento(
        ancla.fechaVencimiento,
        indice + 1,
        frecuencia,
      );
      const nuevaKey = getBogotaDayKey(nuevaFecha);
      if (!nuevaKey || nuevaKey <= hoy) {
        this.logger.warn(
          `La fecha calculada para la cuota ${cuota.numeroCuota} de ${prestamo.numeroPrestamo} no es futura (${nuevaKey}): se omite.`,
        );
        return;
      }
      if (getBogotaDayKey(cuota.fechaVencimiento) !== nuevaKey || cuota.estado !== EstadoCuota.PENDIENTE) {
        yaLimpias = false;
      }
      cambios.push({
        cuota: cuota.numeroCuota,
        fechaAnterior: cuota.fechaVencimiento.toISOString(),
        fechaNueva: nuevaKey,
        estadoAnterior: cuota.estado,
      });
    }

    if (yaLimpias) {
      await this.sellarAuditoria(prestamo.id, 'cuotas ya limpias');
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      for (const cuota of objetivo) {
        const indice = cuota.numeroCuota - ancla.numeroCuota;
        const nuevaFecha = calcularFechaVencimiento(
          ancla.fechaVencimiento,
          indice + 1,
          frecuencia,
        );
        await tx.cuota.update({
          where: { id: cuota.id },
          data: { fechaVencimiento: nuevaFecha, estado: EstadoCuota.PENDIENTE },
        });
      }
      await tx.prestamo.update({
        where: { id: prestamo.id },
        data: { estadoSincronizacion: 'PENDIENTE' },
      });
    });

    await this.prisma.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: ACCION_AUDITORIA,
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        valoresAnteriores: { cuotas: cambios },
        valoresNuevos: {
          motivo:
            'Cuotas 7 y 8 quedaron con el vencimiento ficticio de la registración; se les asigna la fecha que les corresponde en la secuencia de pago.',
          script: 'correccion-carmen-bejarano-fechas-arranque.ts',
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
    this.logger.log(
      `${prestamo.numeroPrestamo}: cuotas 7 y 8 de Carmen Bejarano re-fechadas y PENDIENTE. No volverá a corregirse.`,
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
          motivo: 'Verificación al arranque: las cuotas ya estaban limpias.',
          script: 'correccion-carmen-bejarano-fechas-arranque.ts',
          estado,
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
  }
}
