import { Prisma } from '@prisma/client';

/**
 * Rango de fechas del libro contable: `fechaContable` (fecha efectiva de la
 * operación) si existe; si no, `createdAt` (fecha de registro). Los asientos
 * históricos tienen `fechaContable` NULL, así que el filtro cubre ambos
 * casos sin reescribir datos. Se usa como valor de `OR` en el where.
 */
export function rangoFechaLibro(
  inicio: Date,
  fin: Date,
): Prisma.JournalEntryWhereInput[] {
  return [
    { fechaContable: { gte: inicio, lte: fin } },
    {
      AND: [{ fechaContable: null }, { createdAt: { gte: inicio, lte: fin } }],
    },
  ];
}
