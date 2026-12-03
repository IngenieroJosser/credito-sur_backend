import { Prisma } from '@prisma/client';
import type { TransaccionPrisma } from '../prisma/prisma.service';

export type CuotaResumen = Prisma.CuotaGetPayload<{
  select: {
    id: true; prestamoId: true; numeroCuota: true; estado: true;
    fechaVencimiento: true; fechaVencimientoProrroga: true;
    monto: true; montoPagado: true;
  };
}>;

export interface ResumenCuotas {
  totales: Map<string, number>;
  vencido: Map<string, number>;
}

type FilaResumen = Omit<CuotaResumen, 'id'> & {
  id: string | null;
  total: number;
  vencido: number;
};

export async function leerCuotasResumidas(
  db: TransaccionPrisma,
  ids: string[],
  inicio: Date,
  fin: Date,
  cuotasReferidas: readonly string[],
) {
  if (!ids.length) return [];
  const conservarReferencia = cuotasReferidas.length
    ? Prisma.sql`OR q.id IN (${Prisma.join(cuotasReferidas)})`
    : Prisma.empty;
  // Las sumas usan el vencimiento original; la selección se ordena por el día
  // efectivo de Bogotá y conserva el orden original de las cuotas en empates.
  return db.$queryRaw<FilaResumen[]>`
    WITH alcance AS (
      SELECT unnest(ARRAY[${Prisma.join(ids)}]::text[]) AS id
    ),
    totales AS (
      SELECT q."prestamoId", SUM(q.monto) AS total,
             SUM(q.monto) FILTER (
               WHERE q.estado <> 'PAGADA' AND q."fechaVencimiento" < ${inicio}
             ) AS vencido
      FROM alcance a JOIN cuotas q ON q."prestamoId" = a.id
      GROUP BY q."prestamoId"
    ),
    candidatas AS (
      SELECT q.id, q."prestamoId", q."numeroCuota", q.estado, q."fechaVencimiento",
             q."fechaVencimientoProrroga", q.monto, q."montoPagado",
             COALESCE(q."fechaVencimientoProrroga", q."fechaVencimiento") AS efectiva
      FROM alcance a JOIN cuotas q ON q."prestamoId" = a.id
      WHERE (q."fechaVencimiento" <= ${fin} OR q."fechaVencimientoProrroga" <= ${fin})
        AND (COALESCE(q."fechaVencimientoProrroga", q."fechaVencimiento") <= ${fin}
             ${conservarReferencia})
    ),
    ordenadas AS (
      SELECT q.*, row_number() OVER (
        PARTITION BY q."prestamoId", q.estado = 'PAGADA'
        ORDER BY (q.efectiva AT TIME ZONE 'UTC' AT TIME ZONE 'America/Bogota')::date,
                 q."fechaVencimiento", q."numeroCuota"
      ) AS orden
      FROM candidatas q
      WHERE q.efectiva <= ${fin}
    ),
    elegidas AS (
      SELECT q.* FROM ordenadas q WHERE q.orden = 1
      ${cuotasReferidas.length ? Prisma.sql`
        UNION ALL
        SELECT q.*, NULL::bigint AS orden FROM candidatas q
        WHERE q.id IN (${Prisma.join(cuotasReferidas)})
          AND NOT EXISTS (SELECT 1 FROM ordenadas o WHERE o.orden = 1 AND o.id = q.id)
      ` : Prisma.empty}
    )
    SELECT q.id, a.id AS "prestamoId", q."numeroCuota", q.estado, q."fechaVencimiento",
           q."fechaVencimientoProrroga", q.monto, q."montoPagado",
           COALESCE(t.total, 0)::float8 AS total, COALESCE(t.vencido, 0)::float8 AS vencido
    FROM alcance a
    LEFT JOIN totales t ON t."prestamoId" = a.id
    LEFT JOIN elegidas q ON q."prestamoId" = a.id
    ORDER BY q."fechaVencimiento", q."numeroCuota"
  `;
}
