import { InternalServerErrorException } from '@nestjs/common';
import { RoutesService } from './routes.service';
import {
  comoPrisma,
  dependenciaSinUsar,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { AuditService } from '../audit/audit.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';

/**
 * Caracterización de las estadísticas del listado de rutas.
 *
 * `getStatistics` son 108 líneas que no tenían **ninguna** prueba, y devuelven
 * dos cifras de dinero —la cobranza de hoy y la meta nominal del día— más el
 * porcentaje de avance que sale de dividirlas. Se fija aquí antes de moverlas
 * de sitio.
 *
 * Lo que vigila, además de las cifras:
 *
 * - que la cobranza de hoy **excluya** los pagos de cierre pendiente, que es
 *   la razón de ser del `OR` sobre `origenGestion`: un pago registrado al
 *   cerrar una jornada vieja no es recaudo de hoy;
 * - que la meta sume las cuotas acumuladas por crédito y no se quede con la
 *   mayor (el `_sum` en vez de `_max`);
 * - que el porcentaje de avance no divida por cero cuando no hay meta;
 * - que las rutas borradas no cuenten (`eliminadoEn: null`).
 */

const servicio = (prisma: DobleDePrisma) =>
  new RoutesService(
    comoPrisma(prisma),
    dependenciaSinUsar<AuditService>(),
    dependenciaSinUsar<NotificacionesGateway>(),
    dependenciaSinUsar<NotificacionesService>(),
  );

/** Un doble que responde a las cinco consultas que hace el método. */
const dobleDePrisma = (
  opciones: {
    cobranza?: number | null;
    cuotas?: { prestamoId: string; _sum: { monto: number } }[];
    supervisores?: number;
  } = {},
) => {
  const agregado = {
    _sum: {
      montoTotal:
        opciones.cobranza === null || opciones.cobranza === undefined
          ? null
          : { toNumber: () => opciones.cobranza as number },
    },
  };
  const conteos = [12, 9, 3, 420];
  let i = 0;
  const prisma: DobleDePrisma = {
    ruta: {
      count: jest.fn().mockImplementation(() => Promise.resolve(conteos[i++])),
      groupBy: jest.fn().mockResolvedValue(
        Array.from({ length: opciones.supervisores ?? 2 }, (_, k) => ({
          supervisorId: `s${k}`,
          _count: { _all: 1 },
        })),
      ),
    },
    asignacionRuta: {
      count: jest.fn().mockResolvedValue(420),
    },
    pago: {
      aggregate: jest.fn().mockResolvedValue(agregado),
    },
    cuota: {
      groupBy: jest.fn().mockResolvedValue(opciones.cuotas ?? []),
    },
  };
  return prisma;
};

describe('las estadísticas del listado de rutas', () => {
  it('devuelve las ocho cifras, con el avance calculado de las dos de dinero', async () => {
    const prisma = dobleDePrisma({
      cobranza: 1_200_000,
      cuotas: [
        { prestamoId: 'l1', _sum: { monto: 1_000_000 } },
        { prestamoId: 'l2', _sum: { monto: 2_000_000 } },
      ],
      supervisores: 2,
    });

    await expect(servicio(prisma).getStatistics()).resolves.toEqual({
      totalRutas: 12,
      rutasActivas: 9,
      rutasInactivas: 3,
      totalClientesAsignados: 420,
      cobranzaHoy: 1_200_000,
      metaHoy: 3_000_000,
      porcentajeAvance: 40,
      totalSupervisores: 2,
    });
  });

  it('excluye de la cobranza de hoy los pagos de cierre pendiente', async () => {
    const prisma = dobleDePrisma({ cobranza: 0 });
    await servicio(prisma).getStatistics();

    const where = (prisma.pago as unknown as { aggregate: jest.Mock }).aggregate
      .mock.calls[0][0].where as {
      OR: { origenGestion: unknown }[];
    };
    /*
     * Las dos ramas son «no tiene origen» y «su origen no es CIERRE_PENDIENTE».
     * Si esto se perdiera, un pago registrado al cerrar una jornada atrasada
     * sumaría al recaudo de hoy y el avance saldría inflado.
     */
    expect(where.OR).toEqual([
      { origenGestion: null },
      { origenGestion: { not: 'CIERRE_PENDIENTE' } },
    ]);
  });

  it('suma las cuotas acumuladas de cada crédito, no se queda con la mayor', async () => {
    const prisma = dobleDePrisma({
      cobranza: 0,
      cuotas: [{ prestamoId: 'l1', _sum: { monto: 450_000 } }],
    });
    const args = () =>
      (prisma.cuota as unknown as { groupBy: jest.Mock }).groupBy.mock
        .calls[0][0] as Record<string, unknown>;

    const salida = await servicio(prisma).getStatistics();
    expect(salida.metaHoy).toBe(450_000);
    expect(args()._sum).toEqual({ monto: true });
    expect(args().by).toEqual(['prestamoId']);
  });

  it('no divide por cero cuando no hay meta', async () => {
    const prisma = dobleDePrisma({ cobranza: 500_000, cuotas: [] });
    const salida = await servicio(prisma).getStatistics();
    expect(salida.metaHoy).toBe(0);
    expect(salida.porcentajeAvance).toBe(0);
  });

  it('trata la cobranza sin pagos como cero y no como nulo', async () => {
    const prisma = dobleDePrisma({ cobranza: null });
    const salida = await servicio(prisma).getStatistics();
    /*
     * `_sum.montoTotal` llega nulo cuando no hay ni un pago. Un nulo aquí se
     * leería como «no se sabe» y la pantalla lo pintaría como hueco; cero es
     * la verdad: hoy no se ha cobrado nada.
     */
    expect(salida.cobranzaHoy).toBe(0);
  });

  it('no cuenta las rutas borradas', async () => {
    const prisma = dobleDePrisma({ cobranza: 0 });
    await servicio(prisma).getStatistics();
    const llamadas = (prisma.ruta as unknown as { count: jest.Mock }).count.mock
      .calls;
    for (const [args] of llamadas) {
      expect((args as { where: Record<string, unknown> }).where).toMatchObject({
        eliminadoEn: null,
      });
    }
  });

  it('convierte cualquier fallo de la base en un error de servidor', async () => {
    const prisma = dobleDePrisma({ cobranza: 0 });
    (prisma.ruta as unknown as { count: jest.Mock }).count.mockRejectedValue(
      new Error('conexión caída'),
    );
    await expect(servicio(prisma).getStatistics()).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });
});
