import { BadRequestException } from '@nestjs/common';
import { cursorDeltaPrestamos } from './cursor-delta-prestamos';

const inicio = '2026-11-01T15:20:30.000Z';
const fin = new Date('2026-11-01T16:00:00.000Z');

it('relee el borde al empezar y desempata por id al continuar', () => {
  expect(cursorDeltaPrestamos(inicio, '', undefined, fin)).toMatchObject({
    hasta: fin.toISOString(),
    filtro: { actualizadoEn: { gte: new Date(inicio), lte: fin } },
  });
  expect(cursorDeltaPrestamos(inicio, 'ultimo', fin.toISOString(), fin)).toEqual({
    hasta: fin.toISOString(),
    filtro: {
      actualizadoEn: { lte: fin },
      OR: [
        { actualizadoEn: { gt: new Date(inicio) } },
        { actualizadoEn: new Date(inicio), id: { gt: 'ultimo' } },
      ],
    },
  });
});

it('conserva el contrato anterior y rechaza una ventana invalida', () => {
  expect(cursorDeltaPrestamos(inicio, undefined, undefined, fin)).toBeUndefined();
  expect(() => cursorDeltaPrestamos(inicio, '', '2030-01-01', fin)).toThrow(BadRequestException);
  expect(() => cursorDeltaPrestamos('invalido', '', undefined, fin)).toThrow(BadRequestException);
});
