import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export function cursorDeltaPrestamos(
  desde: string | undefined,
  cursorId: string | undefined,
  hasta: string | undefined,
  ahora = new Date(),
): { hasta: string; filtro: Prisma.PrestamoWhereInput } | undefined {
  if (cursorId === undefined && hasta === undefined) return;
  const inicio = new Date(desde ?? '');
  const fin = hasta === undefined ? ahora : new Date(hasta);
  if (
    typeof cursorId !== 'string' ||
    cursorId.length > 128 ||
    !Number.isFinite(inicio.getTime()) ||
    !Number.isFinite(fin.getTime()) ||
    inicio > fin ||
    fin > ahora
  ) {
    throw new BadRequestException('El cursor de sincronización de créditos no es válido.');
  }

  return {
    hasta: fin.toISOString(),
    filtro: cursorId
      ? {
          actualizadoEn: { lte: fin },
          OR: [
            { actualizadoEn: { gt: inicio } },
            { actualizadoEn: inicio, id: { gt: cursorId } },
          ],
        }
      : { actualizadoEn: { gte: inicio, lte: fin } },
  };
}
