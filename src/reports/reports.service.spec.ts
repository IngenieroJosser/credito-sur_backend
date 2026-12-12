import { ReportsService } from './reports.service';
import { RolUsuario } from '@prisma/client';
import { ReportPeriod } from './dto/get-operational-report.dto';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { RoutesService } from '../routes/routes.service';
import type { ArgsDePrismaEnMock } from '../common/testing/prisma-mock.types';
import {
  comoDependencia,
  comoPrisma,
  dependenciaSinUsar,
} from '../common/testing/dobles';

describe('ReportsService operational report', () => {
  it('no suma cuota inicial como recaudo ni meta operativa en reportes por periodo', async () => {
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: {
              id: 'cobrador-1',
              nombres: 'Ana',
              apellidos: 'Ruta',
            },
          },
        ]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([
          {
            montoTotal: 100000,
            prestamo: { rutaId: 'ruta-1' },
          },
        ]),
      },
      prestamo: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'prestamo-1', rutaId: 'ruta-1', monto: 500000 },
          ]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      cuota: {
        // La cuota lleva estado y fecha porque la meta del periodo se decide
        // por la fecha EFECTIVA: una cuota sin fecha no cae en ningun periodo.
        // El interes de mora va distinto de cero a proposito, para fijar que
        // NO se suma a la meta: 200.000, no 230.000.
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'cuota-1',
            estado: 'PENDIENTE',
            monto: 200000,
            montoPagado: 0,
            fechaPago: null,
            fechaVencimiento: new Date(),
            fechaVencimientoProrroga: null,
            montoInteresMora: 30000,
            prestamo: { rutaId: 'ruta-1' },
          },
        ]),
      },
      detallePago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );

    const result = await service.getOperationalReport({
      period: 'week' as ReportPeriod,
    });

    expect(result.totalRecaudo).toBe(100000);
    expect(result.totalMeta).toBe(200000);
    expect(result.rendimientoRutas[0]).toMatchObject({
      recaudado: 100000,
      meta: 200000,
      eficiencia: 50,
      montoNuevosPrestamos: 500000,
    });
    expect(prisma.pago.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.prestamo.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cliente.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cuota.findMany).toHaveBeenCalledTimes(1);
  });

  it('mantiene consultas constantes y totales acotados a las rutas visibles', async () => {
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: { id: 'cob-1', nombres: 'Ana', apellidos: 'Uno' },
          },
          {
            id: 'ruta-2',
            nombre: 'Ruta 2',
            cobrador: { id: 'cob-2', nombres: 'Beto', apellidos: 'Dos' },
          },
        ]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([
          { montoTotal: 100000, prestamo: { rutaId: 'ruta-1' } },
          { montoTotal: 50000, prestamo: { rutaId: 'ruta-2' } },
        ]),
      },
      prestamo: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'p-1', rutaId: 'ruta-1', monto: 300000 },
          { id: 'p-2', rutaId: 'ruta-2', monto: 200000 },
        ]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'cliente-1',
            asignacionesRuta: [{ rutaId: 'ruta-1' }],
          },
          {
            id: 'cliente-2',
            asignacionesRuta: [{ rutaId: 'ruta-2' }],
          },
        ]),
      },
      cuota: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'cuota-1',
            estado: 'PENDIENTE',
            monto: 200000,
            montoPagado: 0,
            fechaPago: null,
            fechaVencimiento: new Date(),
            fechaVencimientoProrroga: null,
            montoInteresMora: 0,
            prestamo: { rutaId: 'ruta-1' },
          },
          {
            id: 'cuota-2',
            estado: 'PENDIENTE',
            monto: 100000,
            montoPagado: 0,
            fechaPago: null,
            fechaVencimiento: new Date(),
            fechaVencimientoProrroga: null,
            montoInteresMora: 0,
            prestamo: { rutaId: 'ruta-2' },
          },
        ]),
      },
      detallePago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );

    const result = await service.getOperationalReport({
      period: 'week' as ReportPeriod,
    });

    expect(result).toMatchObject({
      totalRecaudo: 150000,
      totalMeta: 300000,
      totalPrestamosNuevos: 2,
      totalAfiliaciones: 2,
      totalMontoPrestamosNuevos: 500000,
    });
    expect(prisma.pago.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.prestamo.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cliente.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cuota.findMany).toHaveBeenCalledTimes(1);
  });

  it('carga las novedades de todas las rutas de hoy en un solo lote', async () => {
    const prisma = {
      prestamo: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'p-1', rutaId: 'ruta-1', monto: 300000 },
          { id: 'p-2', rutaId: 'ruta-2', monto: 200000 },
        ]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'cliente-1',
            asignacionesRuta: [{ rutaId: 'ruta-1' }],
          },
        ]),
      },
    };
    const routesService = {
      findAll: jest.fn().mockResolvedValue({
        data: [
          {
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: 'Ana Uno',
            cobradorId: 'cob-1',
            metaDelDia: 200000,
            cobranzaDelDia: 100000,
            avanceDiario: 50,
          },
          {
            id: 'ruta-2',
            nombre: 'Ruta 2',
            cobrador: 'Beto Dos',
            cobradorId: 'cob-2',
            metaDelDia: 100000,
            cobranzaDelDia: 50000,
            avanceDiario: 50,
          },
        ],
      }),
    };
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      comoDependencia<RoutesService>(routesService),
    );

    const result = await service.getOperationalReport({
      period: ReportPeriod.TODAY,
    });

    expect(result).toMatchObject({
      totalRecaudo: 150000,
      totalMeta: 300000,
      totalPrestamosNuevos: 2,
      totalAfiliaciones: 1,
      totalMontoPrestamosNuevos: 500000,
    });
    expect(prisma.prestamo.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cliente.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('ReportsService getRouteDetail: jurisdicción del supervisor', () => {
  function prismaConRuta(supervisorId: string) {
    return {
      ruta: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ruta-x',
          nombre: 'Ruta X',
          supervisorId,
          cobrador: null,
          supervisor: { id: supervisorId, nombres: 'S', apellidos: 'V' },
        }),
      },
      asignacionRuta: { findMany: jest.fn().mockResolvedValue([]) },
      pago: { findMany: jest.fn().mockResolvedValue([]) },
      prestamo: {
        aggregate: jest.fn().mockResolvedValue({ _sum: {}, _count: {} }),
      },
      cliente: { count: jest.fn().mockResolvedValue(0) },
      cuota: { aggregate: jest.fn().mockResolvedValue({ _sum: {} }) },
    };
  }

  it('un supervisor NO puede ver una ruta que no supervisa (403)', async () => {
    const prisma = prismaConRuta('otro-supervisor');
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );
    await expect(
      service.getRouteDetail(
        'ruta-x',
        { period: 'week' },
        {
          id: 'sup-1',
          rol: 'SUPERVISOR',
        },
      ),
    ).rejects.toThrow(/No supervisa/);
  });

  it('el admin puede ver cualquier ruta', async () => {
    const prisma = prismaConRuta('otro-supervisor');
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );
    await expect(service.getRouteDetail(
        'ruta-x',
        { period: 'week' },
        {
          id: 'admin-1',
          rol: 'ADMIN',
        },
      )).resolves.toMatchObject({
      estadisticas: { totalClientes: 0, totalPagos: 0, totalRecaudado: 0, pagosPorDia: [] },
    });
    expect(prisma.ruta.findUnique).toHaveBeenCalled();
  });

  it('agrupa los mismos pagos por día de Bogotá y no necesita otra consulta SQL', async () => {
    const prisma = prismaConRuta('otro-supervisor');
    prisma.asignacionRuta.findMany.mockResolvedValue([
      { cliente: { id: 'a', prestamos: [] } }, { cliente: { id: 'b', prestamos: [] } },
    ]);
    const cliente = { nombres: 'Prueba', apellidos: 'Ruta' };
    prisma.pago.findMany.mockResolvedValue([
      { id: 'p2', cliente, montoTotal: 12000, fechaPago: new Date('2026-11-27T05:00:00Z') },
      { id: 'p1', cliente, montoTotal: 5000, fechaPago: new Date('2026-11-27T04:59:59Z') },
    ]);
    const service = new ReportsService(comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(), dependenciaSinUsar<RoutesService>());
    const resultado = await service.getRouteDetail('ruta-x', { period: 'week' }, { rol: 'ADMIN' });
    expect(resultado.estadisticas).toMatchObject({
      totalClientes: 2, totalPagos: 2, totalRecaudado: 17000, pagosPorDia: [
        { dia: '2026-11-26', cantidad: 1, total: 5000 },
        { dia: '2026-11-27', cantidad: 1, total: 12000 },
      ],
    });
    expect(prisma.pago.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('ReportsService: scope de rutas por rol en reportes de mora/vencidas', () => {
  // Captura el where con que se consulta, para verificar que lleva el filtro de ruta.
  function prismaEspia() {
    // Lo que la prueba captura de las consultas: el `where` de mora y los de estadisticas.
    // Lo que la prueba captura: el `where` de mora, del que lee el filtro de ruta.
    type WhereCapturado = {
      ruta?: { is?: { supervisorId?: string; cobradorId?: string } };
      [clave: string]: unknown;
    };
    const capturado: {
      moraWhere?: WhereCapturado;
      estadisticas: WhereCapturado[];
    } = { estadisticas: [] };
    return {
      capturado,
      prisma: {
        prestamo: {
          findMany: jest
            .fn()
            .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
              capturado.moraWhere = where ?? {};
              return Promise.resolve([]);
            }),
          count: jest
            .fn()
            .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
              capturado.estadisticas.push(where ?? {});
              return Promise.resolve(0);
            }),
          aggregate: jest.fn().mockResolvedValue({ _sum: {}, _count: {} }),
        },
        cuota: { aggregate: jest.fn().mockResolvedValue({ _sum: {} }) },
      },
    };
  }

  it('el supervisor filtra la mora por sus rutas (supervisorId)', async () => {
    const { prisma, capturado } = prismaEspia();
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );
    await service.obtenerPrestamosEnMora({}, 1, 50, {
      id: 'sup-1',
      rol: 'SUPERVISOR',
    });
    expect(capturado.moraWhere?.ruta?.is?.supervisorId).toBe('sup-1');
  });

  it('el admin NO filtra por ruta (ve todo)', async () => {
    const { prisma, capturado } = prismaEspia();
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );
    await service.obtenerPrestamosEnMora({}, 1, 50, {
      id: 'admin-1',
      rol: 'ADMIN',
    });
    expect(capturado.moraWhere?.ruta).toBeUndefined();
  });

  it('las estadísticas de mora del supervisor van filtradas por su ruta', async () => {
    const { prisma, capturado } = prismaEspia();
    const service = new ReportsService(
      comoPrisma(prisma),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );
    await service.obtenerEstadisticasMora({ id: 'sup-9', rol: 'SUPERVISOR' });
    // todos los count deben llevar el scope de ruta
    expect(capturado.estadisticas.length).toBeGreaterThan(0);
    for (const w of capturado.estadisticas) {
      expect(w?.ruta?.is?.supervisorId).toBe('sup-9');
    }
  });
});

/**
 * La exportacion acota por quien la pide.
 *
 * `exportOperationalReport` llamaba a `getOperationalReport(filters)` sin el
 * actor, asi que armaba el archivo con TODAS las rutas. No se notaba porque
 * solo coordinador y admin podian exportar, y los dos ven todo. En cuanto
 * entra el supervisor —que por `filtroRutaDirectoPorActor` solo ve las suyas—
 * la diferencia es que el Excel le daria las rutas de los demas.
 */
/** Un reporte vacio, para no repetir sus once campos en cada prueba. */
function reporteVacio() {
  return {
    rendimientoRutas: [],
    totalRecaudo: 0,
    totalMeta: 0,
    porcentajeGlobal: 0,
    totalPrestamosNuevos: 0,
    totalAfiliaciones: 0,
    efectividadPromedio: 0,
    totalMontoPrestamosNuevos: 0,
    periodo: 'today',
    fechaInicio: new Date(),
    fechaFin: new Date(),
  };
}

describe('ReportsService exportOperationalReport: acota por actor', () => {
  it('pasa el actor al reporte que exporta', async () => {
    const service = new ReportsService(
      comoPrisma({}),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );

    const espia = jest
      .spyOn(service, 'getOperationalReport')
      .mockResolvedValue(reporteVacio());

    const actor = { id: 'supervisor-1', rol: RolUsuario.SUPERVISOR };
    await service.exportOperationalReport(
      { period: 'today' as ReportPeriod },
      'excel',
      actor,
    );

    expect(espia).toHaveBeenCalledWith({ period: 'today' }, actor);
  });

  it('sin actor exporta como siempre, que es el caso del coordinador', async () => {
    // El parametro es opcional a proposito: quien ve todas las rutas no
    // necesita acotar, y las llamadas que ya existian no cambian.
    const service = new ReportsService(
      comoPrisma({}),
      dependenciaSinUsar<NotificacionesService>(),
      dependenciaSinUsar<RoutesService>(),
    );

    const espia = jest
      .spyOn(service, 'getOperationalReport')
      .mockResolvedValue(reporteVacio());

    await service.exportOperationalReport(
      { period: 'today' as ReportPeriod },
      'excel',
    );

    expect(espia).toHaveBeenCalledWith({ period: 'today' }, undefined);
  });
});
