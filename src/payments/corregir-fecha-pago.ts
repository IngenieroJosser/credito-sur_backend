import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RolUsuario, TipoTransaccion } from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import { getBogotaDayKey } from '../utils/date-utils';
import type { PrismaService } from '../prisma/prisma.service';
import { leerFechaDeEdicion } from '../loans/edicion-plan-con-historial';

/**
 * Corrección administrativa de la fecha efectiva de un pago ya registrado
 * (típicamente un abono histórico importado con la fecha equivocada).
 *
 * Solo mueve `Pago.fechaPago`, el `Cuota.fechaPago` de las cuotas que ese
 * pago terminó de pagar y el `fechaTransaccion` del movimiento de caja
 * asociado (`fechaTransaccion` ES la fecha efectiva del movimiento: si la
 * fecha de recaudo cambia, el movimiento de caja debe caer en el mismo
 * día). No toca montos ni asientos: la plata es la misma; cambia el día en
 * que los informes la ubican.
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

        // Solo se re-fecha la cuota cuya fecha de pago es la de ESTE pago: la
        // cuota que este pago terminó de pagar. Una cuota pagada después por
        // otro pago conserva su propia fecha.
        const cuotasAFijar = pago.detalles
          .map((d) => d.cuota)
          .filter(
            (c) =>
              c.estado === 'PAGADA' &&
              c.fechaPago &&
              getBogotaDayKey(c.fechaPago) === diaAnterior,
          );
        const idsCuotas = [...new Set(cuotasAFijar.map((c) => c.id))];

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

        // El movimiento de caja del cobro sigue la misma fecha efectiva:
        // `fechaTransaccion` es la fecha que reportan los informes de caja.
        // El asiento contable no se toca (JournalEntry solo tiene createdAt,
        // la fecha de registro contable).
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
            valoresAnteriores: JSON.parse(
              JSON.stringify(valoresAnteriores),
            ) as Prisma.InputJsonValue,
            valoresNuevos: JSON.parse(
              JSON.stringify(valoresNuevos),
            ) as Prisma.InputJsonValue,
            cambios: { motivo: explicacion },
          },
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
