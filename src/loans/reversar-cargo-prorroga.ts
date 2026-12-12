import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RolUsuario } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

const datosJson = (valor: Prisma.JsonValue | null) =>
  valor && typeof valor === 'object' && !Array.isArray(valor) ? valor : {};

export async function reversarCargoProrroga(
  prisma: PrismaService,
  prestamoId: string,
  extensionId: string,
  actor: { id: string; rol: RolUsuario },
  explicacion: string,
) {
  if (
    !actor.id ||
    (actor.rol !== RolUsuario.ADMIN &&
      actor.rol !== RolUsuario.SUPER_ADMINISTRADOR)
  ) {
    throw new ForbiddenException(
      'Solo la administración puede reversar un cargo de prórroga.',
    );
  }
  const motivo = explicacion?.trim();
  if (!motivo || motivo.length > 500)
    throw new BadRequestException('Indique un motivo de hasta 500 caracteres.');

  return await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;
    const prestamo = await tx.prestamo.findFirst({
      where: { id: prestamoId, eliminadoEn: null },
      select: { estado: true, saldoPendiente: true },
    });
    if (!prestamo) throw new NotFoundException('Crédito no encontrado.');
    const registro = {
      entidad: 'Prestamo',
      entidadId: prestamoId,
      cambios: { path: ['extensionId'], equals: extensionId },
    };
    const previa = await tx.registroAuditoria.findFirst({
      where: { ...registro, accion: 'REVERSAR_CARGO_PRORROGA' },
      select: { id: true, valoresNuevos: true },
    });
    if (previa)
      return { ...datosJson(previa.valoresNuevos), reversionId: previa.id };
    if (prestamo.estado !== 'ACTIVO' && prestamo.estado !== 'EN_MORA') {
      throw new ConflictException(
        'El crédito debe estar abierto para reversar un cargo no cobrado.',
      );
    }

    const aprobaciones = await tx.registroAuditoria.findMany({
      where: { ...registro, accion: 'APROBAR_PRORROGA' },
      select: { id: true, cambios: true },
      take: 2,
    });
    const original = aprobaciones[0];
    const { cuotaDelCargoId, montoInteres, moraAntes } = datosJson(
      original?.cambios ?? null,
    );
    if (
      aprobaciones.length !== 1 ||
      datosJson(original?.cambios ?? null).concepto === 'MORA_MANUAL' ||
      typeof cuotaDelCargoId !== 'string' ||
      typeof montoInteres !== 'number' ||
      !Number.isSafeInteger(montoInteres) ||
      montoInteres <= 0
    ) {
      throw new ConflictException(
        'No se encontró evidencia inequívoca de un cargo aprobado para esta prórroga.',
      );
    }
    await tx.$queryRaw`SELECT id FROM "cuotas" WHERE id = ${cuotaDelCargoId} AND "prestamoId" = ${prestamoId} FOR UPDATE`;
    const cuota = await tx.cuota.findFirst({
      where: {
        id: cuotaDelCargoId,
        prestamoId,
        extensionId,
        extension: { prestamoId },
      },
    });
    if (!cuota)
      throw new ConflictException(
        'La prórroga ya no es la vigente en la cuota del cargo.',
      );

    if (
      moraAntes !== undefined &&
      (typeof moraAntes !== 'string' || !/^\d+(\.\d{1,2})?$/.test(moraAntes))
    ) {
      throw new ConflictException(
        'No se pudo acreditar el saldo anterior al cargo.',
      );
    }
    const moraOriginal = new Prisma.Decimal(
      typeof moraAntes === 'string' ? moraAntes : 0,
    );
    const cobroVigente = await tx.detallePago.aggregate({
      where: {
        cuotaId: cuota.id,
        montoInteresMora: { gt: 0 },
        pago: { reversion: null },
      },
      _sum: { montoInteresMora: true },
    });
    // El cobro aplica primero a la mora. Si excede la mora previa, ya consumió parte del cargo.
    const ajustes = await tx.ajusteCuota.aggregate({
      where: { cuotaDestinoId: cuota.id },
      _sum: { montoInteresMora: true },
    });
    if (new Prisma.Decimal(cobroVigente._sum.montoInteresMora ?? 0)
      .plus(ajustes._sum.montoInteresMora ?? 0).gt(moraOriginal)) {
      throw new ConflictException(
        'La cuota tiene interés de mora o prórroga cobrado. Concílielo antes de reversar el cargo.',
      );
    }
    const moraEsperada = moraOriginal.plus(montoInteres);
    const montoCuota = cuota.monto.minus(montoInteres);
    const saldo = prestamo.saldoPendiente.minus(montoInteres);
    if (
      !moraOriginal.isFinite() ||
      moraOriginal.lt(0) ||
      !cuota.montoInteresMora.eq(moraEsperada) ||
      !cuota.monto.eq(
        cuota.montoCapital.plus(cuota.montoInteres).plus(moraEsperada),
      ) ||
      montoCuota.lte(cuota.montoPagado) ||
      saldo.lte(0)
    ) {
      throw new ConflictException(
        'El cargo ya no concilia con la cuota y el saldo registrado.',
      );
    }

    // El cargo impagado no produjo caja ni asiento. Solo se corrige la obligación.
    await tx.cuota.update({
      where: { id: cuota.id },
      data: { monto: montoCuota, montoInteresMora: moraOriginal },
    });
    await tx.prestamo.update({
      where: { id: prestamoId },
      data: {
        saldoPendiente: saldo,
        version: { increment: 1 },
        estadoSincronizacion: 'PENDIENTE',
      },
    });
    const resultado = {
      prestamoId,
      cuotaId: cuota.id,
      extensionId,
      montoReversado: montoInteres,
      saldoPendiente: Number(saldo),
    };
    const auditoria = await tx.registroAuditoria.create({
      data: {
        usuarioId: actor.id,
        rolUsuario: actor.rol,
        accion: 'REVERSAR_CARGO_PRORROGA',
        entidad: 'Prestamo',
        entidadId: prestamoId,
        valoresAnteriores: {
          saldoPendiente: Number(prestamo.saldoPendiente),
          moraCuota: Number(moraEsperada),
        },
        valoresNuevos: resultado,
        cambios: { extensionId, motivo, aprobacionAuditoriaId: original.id },
      },
      select: { id: true },
    });
    return { ...resultado, reversionId: auditoria.id };
  });
}
