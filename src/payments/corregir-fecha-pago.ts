import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RolUsuario, TipoTransaccion } from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import { anexarSeguimientoPago } from '../common/anexar-seguimiento';
import { getBogotaDayKey } from '../utils/date-utils';
import type { PrismaService } from '../prisma/prisma.service';
import { leerFechaDeEdicion } from '../loans/edicion-plan-con-historial';

/**
 * Corrección administrativa de la fecha efectiva de un pago ya registrado
 * (típicamente un abono histórico importado con la fecha equivocada).
 *
 * Ajusta la fecha efectiva del recaudo, la liquidación acreditada, el
 * movimiento y el asiento. No modifica importes, líneas ni fechas de registro.
 */
export async function corregirFechaPago(
  prisma: PrismaService,
  pagoId: string,
  actor: { id: string; rol: RolUsuario },
  fecha: string,
  motivo: string,
) {
  if (
    !actor.id ||
    (actor.rol !== RolUsuario.ADMIN &&
      actor.rol !== RolUsuario.SUPER_ADMINISTRADOR)
  ) {
    throw new ForbiddenException(
      'Solo la administración puede corregir la fecha de un pago.',
    );
  }
  const explicacion = motivo?.trim();
  if (!explicacion || explicacion.length < 10 || explicacion.length > 500) {
    throw new BadRequestException(
      'Indique un motivo de entre 10 y 500 caracteres.',
    );
  }
  const nuevaFecha = leerFechaDeEdicion(fecha);
  if (!nuevaFecha) {
    throw new BadRequestException('La fecha indicada no es válida.');
  }
  const hoy = getBogotaDayKey();
  if (getBogotaDayKey(nuevaFecha) > hoy) {
    throw new BadRequestException('La fecha del pago no puede ser futura.');
  }

  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Pago" WHERE id = ${pagoId} FOR UPDATE`;
        const pago = await tx.pago.findUnique({
          where: { id: pagoId },
          include: {
            reversion: { select: { pagoId: true } },
            prestamo: { select: { fechaInicio: true, eliminadoEn: true } },
            detalles: {
              select: {
                cuota: {
                  select: {
                    id: true,
                    numeroCuota: true,
                    detallesPago: {
                      where: { pago: { reversion: null } },
                      select: { pago: { select: { id: true, versionAplicacion: true, fechaPago: true } } },
                    },
                    estado: true,
                    fechaPago: true,
                  },
                },
              },
            },
          },
        });
        if (!pago) throw new NotFoundException('Pago no encontrado.');
        if (pago.reversion) {
          throw new ConflictException(
            'El pago está revertido; su fecha ya no tiene efecto financiero.',
          );
        }
        if (pago.prestamo.eliminadoEn) {
          throw new ConflictException(
            'El crédito está archivado; reábralo antes de corregir el pago.',
          );
        }
        const diaInicio = getBogotaDayKey(pago.prestamo.fechaInicio);
        if (diaInicio && getBogotaDayKey(nuevaFecha) < diaInicio) {
          throw new BadRequestException(
            'La fecha del pago no puede ser anterior al inicio del crédito.',
          );
        }
        const fechaAnterior = pago.fechaPago;
        const diaAnterior = getBogotaDayKey(fechaAnterior);
        if (diaAnterior === getBogotaDayKey(nuevaFecha)) {
          throw new BadRequestException('El pago ya tiene esa fecha.');
        }

        const candidatos = pago.detalles.map(d => d.cuota).filter(c =>
          c.estado === 'PAGADA' && c.fechaPago?.getTime() === fechaAnterior.getTime(),
        );
        // Dos abonos pueden compartir incluso la misma hora. La versión registra
        // el orden de aplicación, no necesariamente el orden de las fechas.
        const cuotasAFijar = candidatos.filter(c => {
          const otros = c.detallesPago.filter(d => d.pago.id !== pago.id);
          if (!otros.length) return true;
          if (pago.versionAplicacion != null) {
            const version = pago.versionAplicacion;
            return otros.every(d => d.pago.versionAplicacion == null || d.pago.versionAplicacion < version);
          }
          if (otros.some(d => d.pago.versionAplicacion != null)) return false;
          if (otros.some(d => d.pago.fechaPago.getTime() === fechaAnterior.getTime())) {
            throw new ConflictException('No se puede distinguir qué abono liquidó la cuota. Concilie los pagos antes de cambiar la fecha.');
          }
          return true;
        });
        const idsCuotas = [...new Set(cuotasAFijar.map((c) => c.id))];

        const dias = [diaAnterior, getBogotaDayKey(nuevaFecha)].filter((d): d is string => Boolean(d));
        const cierre = pago.rutaId && await tx.rutaJornada.findFirst({
          where: { rutaId: pago.rutaId, fechaOperativa: { in: dias }, estado: { not: 'ABIERTA' } },
          select: { id: true },
        });
        if (cierre || await tx.arqueoCaja.findFirst({
          where: {
            estado: 'CONFIRMADO', fechaOperativa: { in: dias },
            caja: { transacciones: { some: { tipoReferencia: 'PAGO', referenciaId: pago.numeroPago, tipo: 'INGRESO' } } },
          },
          select: { id: true },
        })) throw new ConflictException('La corrección afecta una jornada o un arqueo cerrado. Concilie el cierre antes de continuar.');

        await tx.pago.update({
          where: { id: pagoId },
          data: {
            fechaPago: nuevaFecha,
            estadoSincronizacion: 'PENDIENTE',
          },
        });
        if (idsCuotas.length) {
          await tx.cuota.updateMany({
            where: { id: { in: idsCuotas } },
            data: { fechaPago: nuevaFecha },
          });
        }

        // El asiento conserva su fecha de registro y todas sus líneas.
        await tx.journalEntry.updateMany({
          where: { referenceType: 'PAGO', referenceId: pago.id },
          data: { fechaContable: nuevaFecha },
        });
        await tx.transaccion.updateMany({
          where: {
            tipoReferencia: 'PAGO',
            referenciaId: pago.numeroPago,
            tipo: TipoTransaccion.INGRESO,
          },
          data: { fechaTransaccion: nuevaFecha },
        });

        const valoresAnteriores = {
          fechaPago: fechaAnterior?.toISOString() ?? null,
          cuotas: cuotasAFijar.map((c) => ({
            id: c.id,
            numeroCuota: c.numeroCuota,
          })),
        };
        const valoresNuevos = {
          fechaPago: nuevaFecha.toISOString(),
          cuotasActualizadas: idsCuotas.length,
        };
        await tx.registroAuditoria.create({
          data: {
            usuarioId: actor.id,
            rolUsuario: actor.rol,
            accion: 'CORREGIR_FECHA_PAGO',
            entidad: 'Pago',
            entidadId: pagoId,
            valoresAnteriores,
            valoresNuevos,
            cambios: { motivo: explicacion },
          },
        });

        // El motivo queda citado en el seguimiento del cliente bajo este pago.
        await anexarSeguimientoPago(tx, pagoId, {
          autorId: actor.id,
          accion: 'Fecha del pago corregida',
          detalle: explicacion,
        });

        return {
          pagoId,
          fechaPagoAnterior: fechaAnterior,
          fechaPago: nuevaFecha,
          cuotasActualizadas: idsCuotas.length,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException('El pago cambió durante la corrección.');
    }
    throw error;
  }
}
