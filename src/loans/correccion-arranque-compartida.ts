import { Logger } from '@nestjs/common';
import { RolUsuario } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UsuarioAutenticado } from '../common/types';

/*
 * Utilidades compartidas por los scripts de corrección única al arranque
 * (src/loans/correccion-*-arranque.ts). Centralizan el ciclo idempotente:
 * guarda de auditoría → ejecución → sello. Nunca lanzan: el llamador decide
 * si reintentar al próximo arranque.
 */

export type EscrituraAuditoria = {
  registroAuditoria: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    findFirst(args: unknown): Promise<unknown>;
  };
};

export async function yaFueAuditadoArranque(
  prisma: EscrituraAuditoria,
  accion: string,
  entidadId: string,
): Promise<boolean> {
  const previo = await prisma.registroAuditoria.findFirst({
    where: { accion, entidad: 'Prestamo', entidadId },
    select: { id: true },
  });
  return Boolean(previo);
}

export async function registrarAuditoriaArranque(
  prisma: EscrituraAuditoria,
  datos: {
    accion: string;
    prestamoId: string;
    motivo: string;
    script: string;
    cliente?: string;
    estado?: string;
    valoresAnteriores?: unknown;
    valoresNuevos?: Record<string, unknown>;
  },
): Promise<void> {
  await prisma.registroAuditoria.create({
    data: {
      usuarioId: null,
      rolUsuario: null,
      accion: datos.accion,
      entidad: 'Prestamo',
      entidadId: datos.prestamoId,
      ...(datos.valoresAnteriores !== undefined
        ? { valoresAnteriores: datos.valoresAnteriores as object }
        : {}),
      valoresNuevos: {
        motivo: datos.motivo,
        script: datos.script,
        ...(datos.cliente ? { cliente: datos.cliente } : {}),
        ...(datos.estado ? { estado: datos.estado } : {}),
        ...(datos.valoresNuevos ?? {}),
      },
      cambios: { diff: 'auto-arranque' },
    },
  });
}

export async function actorSistemaArranque(
  prisma: PrismaService,
): Promise<UsuarioAutenticado | null> {
  return prisma.usuario.findFirst({
    where: {
      estado: 'ACTIVO',
      eliminadoEn: null,
      rol: { in: [RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR] },
    },
    orderBy: { creadoEn: 'asc' },
    select: { id: true, correo: true, rol: true },
  });
}

export function envolverArranque(
  logger: Logger,
  nombreScript: string,
  ejecutar: () => Promise<void>,
): Promise<void> {
  return (async () => {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await ejecutar();
    } catch (error) {
      logger.error(
        `${nombreScript} falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  })();
}
