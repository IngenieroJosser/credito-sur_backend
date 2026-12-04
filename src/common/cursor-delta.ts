import { BadRequestException } from '@nestjs/common';

export function cursorDeltaActualizado(
  desde: string | undefined,
  cursorId: string | undefined,
  hasta: string | undefined,
  ahora = new Date(),
) {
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
    throw new BadRequestException('El cursor de sincronizacion no es valido.');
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

export function idsParaRecuperacion(valor: string | undefined): string[] | undefined {
  if (valor === undefined) return;
  if (typeof valor !== 'string' || valor.length > 6500) {
    throw new BadRequestException('Lote de identificadores no valido.');
  }
  const ids = valor.split(',');
  if (ids.length > 100 || ids.some((id) => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new BadRequestException('Lote de identificadores no valido.');
  }
  return [...new Set(ids)];
}
