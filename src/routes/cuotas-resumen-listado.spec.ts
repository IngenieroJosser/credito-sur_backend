import { Prisma } from '@prisma/client';
import { Client } from 'pg';
import { comoPrisma } from '../common/testing/dobles';
import { getBogotaStartEndOfDayFromKey } from '../utils/date-utils';
import { leerCuotasResumidas } from './cuotas-resumen-listado';

it('omite la consulta cuando no hay créditos', async () => {
  const consulta = jest.fn();
  const ahora = new Date();
  await expect(
    leerCuotasResumidas(comoPrisma({ $queryRaw: consulta }), [], ahora, ahora, []),
  ).resolves.toEqual([]);
  expect(consulta).not.toHaveBeenCalled();
});

const itPostgres = process.env.PROBAR_CIERRES_POSTGRES === '1' ? it : it.skip;
itPostgres('conserva la mora original, la cuota objetivo y la referencia histórica', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error('Esta prueba requiere PostgreSQL local');
  const pg = new Client({ connectionString: url.href });
  await pg.connect();
  try {
    const { startDate, endDate } = getBogotaStartEndOfDayFromKey('2026-06-04');
    const consulta = async (sql: Prisma.Sql) =>
      (await pg.query(
        `
        WITH cuotas(id, "prestamoId", "numeroCuota", estado, "fechaVencimiento",
                    "fechaVencimientoProrroga", monto, "montoPagado") AS (VALUES
          ('pagada', 'p1', 1, 'PAGADA', timestamp '2026-05-01 05:00', null, 10.10, 10.10),
          ('referida', 'p1', 2, 'PRORROGADA', timestamp '2026-06-01 05:00', timestamp '2026-06-10 05:00', 20.20, 0),
          ('objetivo', 'p1', 3, 'PARCIAL', timestamp '2026-06-04 04:59', null, 30.30, 5),
          ('otra', 'p1', 4, 'PENDIENTE', timestamp '2026-06-04 05:00', null, 40.40, 0),
          ('manana', 'p1', 5, 'PENDIENTE', timestamp '2026-06-05 05:00', null, 50.50, 0),
          ('pagada_primera', 'p2', 1, 'PAGADA', timestamp '2026-06-01 05:00', null, 60.60, 60.60),
          ('pagada_otra', 'p2', 2, 'PAGADA', timestamp '2026-06-02 05:00', null, 70.70, 70.70),
          ('mismo_dia_tarde', 'p3', 1, 'PRORROGADA', timestamp '2026-06-01 05:00', timestamp '2026-06-04 22:00', 10, 0),
          ('mismo_dia_temprano', 'p3', 2, 'PENDIENTE', timestamp '2026-06-04 06:00', null, 10, 0)
        )
        SELECT * FROM (${sql.text}) seleccion
        `,
        sql.values.map((value: unknown) => value instanceof Date ? value.toISOString() : value),
      )).rows;
    const prisma = comoPrisma({
      $queryRaw: jest.fn((partes: TemplateStringsArray, ...valores: unknown[]) =>
        consulta(Prisma.sql(partes, ...valores)),
      ),
    });
    const filas = await leerCuotasResumidas(
      prisma, ['p1', 'p2', 'p3', 'sin-cuotas'], startDate, endDate, ['referida', 'manana'],
    );
    expect(filas.filter((fila) => fila.prestamoId === 'p1')).toEqual([
      expect.objectContaining({ id: 'pagada', total: 151.5, vencido: 50.5 }),
      expect.objectContaining({ id: 'referida', total: 151.5, vencido: 50.5 }),
      expect.objectContaining({ id: 'objetivo', total: 151.5, vencido: 50.5 }),
    ]);
    expect(filas.filter((fila) => fila.prestamoId === 'p2')).toEqual([
      expect.objectContaining({ id: 'pagada_primera', total: 131.3, vencido: 0 }),
    ]);
    expect(filas.filter((fila) => fila.prestamoId === 'p3').map((fila) => fila.id))
      .toEqual(['mismo_dia_tarde']);
    expect(filas.filter((fila) => fila.prestamoId === 'sin-cuotas')).toEqual([
      expect.objectContaining({ id: null, total: 0, vencido: 0 }),
    ]);
  } finally {
    await pg.end();
  }
});
