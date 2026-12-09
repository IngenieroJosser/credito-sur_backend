/**
 * La meta de recaudo del periodo, tal como sale por la API.
 *
 * `meta-recaudo.spec.ts` ejercita la regla; esta prueba ejercita el REPORTE:
 * que la consulta traiga lo que la regla necesita, que los detalles de pago se
 * usen, que la eficiencia salga `null` cuando no es aplicable, que no se
 * recorte al 100 % y que el ambito de cada rol siga siendo el mismo.
 */
import { RolUsuario } from '@prisma/client';

import { comoPrisma, dependenciaSinUsar } from '../common/testing/dobles';
import { ReportPeriod } from './dto/get-operational-report.dto';
import { ReportsService } from './reports.service';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { RoutesService } from '../routes/routes.service';

type Fila = Record<string, unknown>;

/** Un prisma de mentira con lo justo para el reporte por periodo. */
function prismaDePrueba(opciones: {
  rutas?: Fila[];
  pagos?: Fila[];
  cuotas?: Fila[];
  detalles?: Fila[];
}) {
  return {
    ruta: {
      findMany: jest.fn().mockResolvedValue(
        opciones.rutas ?? [
          {
            id: 'ruta-1',
            nombre: 'Ruta Centro',
            cobrador: { id: 'cob-1', nombres: 'Ana', apellidos: 'Perez' },
          },
        ],
      ),
    },
    pago: { findMany: jest.fn().mockResolvedValue(opciones.pagos ?? []) },
    prestamo: { findMany: jest.fn().mockResolvedValue([]) },
    cliente: { findMany: jest.fn().mockResolvedValue([]) },
    cuota: { findMany: jest.fn().mockResolvedValue(opciones.cuotas ?? []) },
    detallePago: {
      findMany: jest.fn().mockResolvedValue(opciones.detalles ?? []),
    },
  };
}

function servicioCon(prisma: ReturnType<typeof prismaDePrueba>) {
  return new ReportsService(
    comoPrisma(prisma),
    dependenciaSinUsar<NotificacionesService>(),
    dependenciaSinUsar<RoutesService>(),
  );
}

/** Una cuota de hoy, que es lo que cae dentro de cualquier periodo que incluya hoy. */
function cuotaDeHoy(parcial: Fila = {}): Fila {
  return {
    id: 'cuota-1',
    estado: 'PENDIENTE',
    monto: 200000,
    montoPagado: 0,
    fechaPago: null,
    fechaVencimiento: new Date(),
    fechaVencimientoProrroga: null,
    montoInteresMora: 0,
    prestamo: { rutaId: 'ruta-1' },
    ...parcial,
  };
}

describe('la meta del periodo en el reporte operativo', () => {
  it('pide las cuotas con los campos que la regla necesita', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });

    const args = prisma.cuota.findMany.mock.calls[0][0] as {
      select: Record<string, boolean>;
    };
    // Sin estas cinco no se puede decidir en que periodo cae la cuota ni
    // cuanto se le habia cobrado antes.
    expect(args.select).toMatchObject({
      id: true,
      estado: true,
      monto: true,
      montoPagado: true,
      fechaPago: true,
      fechaVencimiento: true,
      fechaVencimientoProrroga: true,
    });
  });

  it('una cuota PRORROGADA que vencio antes del periodo ya no desaparece', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });

    const donde = prisma.cuota.findMany.mock.calls[0][0] as {
      where: { AND: Array<{ OR?: Array<Record<string, unknown>> }> };
    };
    const estados = JSON.stringify(donde.where.AND);
    expect(estados).toContain('PRORROGADA');
    // Y se mira tambien la fecha de prorroga, porque manda la efectiva.
    expect(estados).toContain('fechaVencimientoProrroga');
  });

  it('no suma el interes de mora: 200.000, no 230.000', async () => {
    const prisma = prismaDePrueba({
      cuotas: [cuotaDeHoy({ montoInteresMora: 30000 })],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    expect(resultado.totalMeta).toBe(200000);
  });

  it('solo pide los detalles de pago anteriores al periodo, y solo de cuotas con algo cobrado', async () => {
    const prisma = prismaDePrueba({
      cuotas: [
        cuotaDeHoy({ id: 'con-pago', montoPagado: 50000 }),
        cuotaDeHoy({ id: 'sin-pago', montoPagado: 0 }),
      ],
    });
    await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });

    expect(prisma.detallePago.findMany).toHaveBeenCalledTimes(1);
    const args = prisma.detallePago.findMany.mock.calls[0][0] as {
      where: { cuotaId: { in: string[] }; pago: { fechaPago: { lt: Date } } };
    };
    expect(args.where.cuotaId.in).toEqual(['con-pago']);
    expect(args.where.pago.fechaPago.lt).toBeInstanceOf(Date);
  });

  it('sin cuotas con algo cobrado no se consulta DetallePago', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    expect(prisma.detallePago.findMany).not.toHaveBeenCalled();
  });

  it('un pago registrado DENTRO del periodo no encoge la meta', async () => {
    const prisma = prismaDePrueba({
      pagos: [{ montoTotal: 120000, prestamo: { rutaId: 'ruta-1' } }],
      cuotas: [
        cuotaDeHoy({
          estado: 'PARCIAL',
          montoPagado: 120000,
          fechaPago: new Date(),
        }),
      ],
      // Ningun detalle ANTES del periodo: lo cobrado fue dentro.
      detalles: [],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    expect(resultado.totalMeta).toBe(200000);
    expect(resultado.totalRecaudo).toBe(120000);
    expect(resultado.rendimientoRutas[0].eficiencia).toBeCloseTo(60, 6);
  });

  it('lo cobrado ANTES del periodo si descuenta, y sale de los detalles', async () => {
    const prisma = prismaDePrueba({
      cuotas: [
        cuotaDeHoy({
          id: 'c1',
          estado: 'PARCIAL',
          montoPagado: 120000,
          fechaPago: new Date(),
        }),
      ],
      detalles: [
        {
          cuotaId: 'c1',
          monto: 80000,
          pago: { fechaPago: new Date('2020-01-01T12:00:00.000Z') },
        },
      ],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    expect(resultado.totalMeta).toBe(120000);
  });

  it('con meta cero la eficiencia es null, no 0 %', async () => {
    const prisma = prismaDePrueba({
      pagos: [{ montoTotal: 50000, prestamo: { rutaId: 'ruta-1' } }],
      cuotas: [],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    expect(resultado.totalMeta).toBe(0);
    expect(resultado.rendimientoRutas[0].eficiencia).toBeNull();
    expect(resultado.porcentajeGlobal).toBeNull();
    expect(resultado.efectividadPromedio).toBeNull();
  });

  it('recaudar mas que la meta NO se recorta al 100 %', async () => {
    const prisma = prismaDePrueba({
      pagos: [{ montoTotal: 300000, prestamo: { rutaId: 'ruta-1' } }],
      cuotas: [cuotaDeHoy({ monto: 200000 })],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    expect(resultado.rendimientoRutas[0].eficiencia).toBeCloseTo(150, 6);
    expect(resultado.porcentajeGlobal).toBeCloseTo(150, 6);
  });

  it('el promedio ignora las rutas donde la eficiencia no es aplicable', async () => {
    const prisma = prismaDePrueba({
      rutas: [
        {
          id: 'ruta-1',
          nombre: 'Con meta',
          cobrador: { id: 'c1', nombres: 'Ana', apellidos: 'P' },
        },
        {
          id: 'ruta-2',
          nombre: 'Sin nada que cobrar',
          cobrador: { id: 'c2', nombres: 'Luis', apellidos: 'G' },
        },
      ],
      pagos: [{ montoTotal: 100000, prestamo: { rutaId: 'ruta-1' } }],
      cuotas: [cuotaDeHoy({ monto: 200000 })],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    // La ruta sin nada que cobrar vale null y no arrastra el promedio a la
    // mitad: antes un `|| 0` metia un cero por cada una de esas rutas.
    expect(resultado.rendimientoRutas[1].eficiencia).toBeNull();
    expect(resultado.efectividadPromedio).toBeCloseTo(50, 6);
  });

  it('devuelve el porcentaje sin redondear: la presentacion decide', async () => {
    const prisma = prismaDePrueba({
      pagos: [{ montoTotal: 100000, prestamo: { rutaId: 'ruta-1' } }],
      cuotas: [cuotaDeHoy({ monto: 730000 })],
    });
    const resultado = await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    // El caso acordado: 100.000 sobre 730.000.
    expect(resultado.rendimientoRutas[0].eficiencia).toBeCloseTo(13.6986, 4);
    expect(Math.round(resultado.rendimientoRutas[0].eficiencia as number)).toBe(
      14,
    );
  });
});

describe('el ambito de cada rol no cambia', () => {
  it('el supervisor sigue viendo solo sus rutas', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport(
      { period: 'week' as ReportPeriod },
      { id: 'suF', rol: RolUsuario.SUPERVISOR },
    );
    const args = prisma.ruta.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(args.where).toMatchObject({ supervisorId: 'suF', activa: true });
  });

  it('el cobrador sigue viendo las rutas que lleva', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport(
      { period: 'week' as ReportPeriod },
      { id: 'cob-9', rol: RolUsuario.COBRADOR },
    );
    const args = prisma.ruta.findMany.mock.calls[0][0] as {
      where: { OR?: unknown };
    };
    expect(JSON.stringify(args.where)).toContain('cob-9');
  });

  it('el admin no filtra por ruta', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport(
      { period: 'week' as ReportPeriod },
      { id: 'admin-1', rol: RolUsuario.ADMIN },
    );
    const args = prisma.ruta.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(args.where).toEqual({ activa: true });
  });

  it('las cuotas van acotadas a las rutas visibles, no a toda la cartera', async () => {
    const prisma = prismaDePrueba({ cuotas: [cuotaDeHoy()] });
    await servicioCon(prisma).getOperationalReport({
      period: 'week' as ReportPeriod,
    });
    const args = prisma.cuota.findMany.mock.calls[0][0] as {
      where: { prestamo: { rutaId: { in: string[] } } };
    };
    expect(args.where.prestamo.rutaId.in).toEqual(['ruta-1']);
  });
});
