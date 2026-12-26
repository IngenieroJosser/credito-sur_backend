import * as crypto from 'crypto';
import { RoutesService } from './routes.service';
import type { DatosVisitas } from './datos-visitas';
import {
  comoPrisma,
  dependenciaSinUsar,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { AuditService } from '../audit/audit.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';

/**
 * Caracterización de la proyección de la jornada, para poder MOVERLA sin
 * cambiarla.
 *
 * `proyectarVisitas` son 1.165 líneas dentro de `routes.service.ts`, y con sus
 * siete ayudantes privados suman 1.576: casi una cuarta parte del archivo. Lo
 * que las hace separables está medido: **no tocan la base de datos ni abren
 * transacción**. Son una función de `(rutaId, fechaKey, datos)` a la jornada
 * del cobrador, y nada más.
 *
 * Esta prueba fija su salida sobre un caso con las situaciones que de verdad se
 * dan en una ruta —al día, en mora, con abono parcial, prorrogada, saldada y
 * con pago de hoy— y guarda una huella del resultado. Si la extracción cambia
 * una sola cifra o un solo rótulo, la huella se mueve y la prueba cae.
 *
 * La huella se calcula sobre el JSON del resultado con las claves ordenadas,
 * así que es insensible al orden en que se construya el objeto pero no a su
 * contenido. Se guardan además las cifras que mueven dinero, en claro, para
 * que un fallo diga QUÉ cambió y no solo que algo cambió.
 */

const FECHA = '2026-03-05';

function huella(valor: unknown): string {
  const ordenado = JSON.stringify(valor, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = (v as Record<string, unknown>)[k];
          return acc;
        }, {});
    }
    return v;
  });
  return crypto
    .createHash('sha256')
    .update(ordenado)
    .digest('hex')
    .slice(0, 24);
}

type ConProyeccion = {
  proyectarVisitas: (
    rutaId: string,
    fechaKey: string,
    datos: DatosVisitas,
  ) => unknown;
};

const servicio = (): ConProyeccion => {
  const prisma: DobleDePrisma = {};
  return new RoutesService(
    comoPrisma(prisma),
    dependenciaSinUsar<AuditService>(),
    dependenciaSinUsar<NotificacionesGateway>(),
    dependenciaSinUsar<NotificacionesService>(),
  ) as unknown as ConProyeccion;
};

const cuota = (
  n: number,
  vence: string,
  estado: string,
  monto: number,
  pagado = 0,
  extra: Record<string, unknown> = {},
) => ({
  id: `cu-${n}`,
  numeroCuota: n,
  fechaVencimiento: new Date(`${vence}T05:00:00.000Z`),
  estado,
  monto,
  montoCapital: Math.round(monto * 0.8),
  montoInteres: Math.round(monto * 0.2),
  montoInteresMora: 0,
  montoPagado: pagado,
  ...extra,
});

const prestamo = (
  id: string,
  estado: string,
  saldo: number,
  cuotas: ReturnType<typeof cuota>[],
  extra: Record<string, unknown> = {},
) => ({
  id,
  rutaId: 'r1',
  estado,
  saldoPendiente: saldo,
  monto: 1_000_000,
  tipoPrestamo: 'EFECTIVO',
  frecuenciaPago: 'DIARIO',
  cuotas,
  ...extra,
});

const asignacion = (
  orden: number,
  clienteId: string,
  nombre: string,
  prestamos: ReturnType<typeof prestamo>[],
) => ({
  id: `a-${orden}`,
  rutaId: 'r1',
  clienteId,
  ordenVisita: orden,
  activa: true,
  cliente: {
    id: clienteId,
    nombres: nombre,
    apellidos: 'Prueba',
    telefono: '3000000000',
    direccion: 'Calle 1',
    negocio: 'Tienda',
    prestamos,
  },
});

/** Una jornada con las seis situaciones que se dan de verdad en una ruta. */
const datosDeLaJornada = (): DatosVisitas =>
  ({
    jornada: undefined,
    pagosDeHoy: [
      {
        id: 'p1',
        clienteId: 'c6',
        prestamoId: 'l6',
        montoTotal: 50_000,
        fechaPago: new Date(`${FECHA}T15:00:00.000Z`),
      },
    ],
    resumenPagosPorPrestamo: [],
    registrosVisitas: [],
    asignaciones: [
      asignacion(1, 'c1', 'AlDia', [
        prestamo('l1', 'ACTIVO', 800_000, [
          cuota(1, '2026-03-05', 'PENDIENTE', 100_000),
          cuota(2, '2026-03-06', 'PENDIENTE', 100_000),
        ]),
      ]),
      asignacion(2, 'c2', 'EnMora', [
        prestamo('l2', 'EN_MORA', 500_000, [
          cuota(1, '2026-01-10', 'VENCIDA', 100_000),
          cuota(2, '2026-02-10', 'VENCIDA', 100_000),
          cuota(3, '2026-03-05', 'PENDIENTE', 100_000),
        ]),
      ]),
      asignacion(3, 'c3', 'ConAbono', [
        prestamo('l3', 'ACTIVO', 400_000, [
          cuota(1, '2026-03-05', 'PARCIAL', 100_000, 60_000),
        ]),
      ]),
      asignacion(4, 'c4', 'Prorrogada', [
        prestamo('l4', 'ACTIVO', 300_000, [
          cuota(1, '2026-03-05', 'PRORROGADA', 100_000, 0, {
            fechaVencimientoProrroga: new Date('2026-04-20T05:00:00.000Z'),
          }),
        ]),
      ]),
      asignacion(5, 'c5', 'Saldada', [
        prestamo('l5', 'PAGADO', 0, [
          cuota(1, '2026-03-01', 'PAGADA', 100_000, 100_000),
        ]),
      ]),
      asignacion(6, 'c6', 'PagoHoy', [
        prestamo('l6', 'ACTIVO', 150_000, [
          cuota(1, '2026-03-05', 'PARCIAL', 100_000, 50_000),
          cuota(2, '2026-03-12', 'PENDIENTE', 100_000),
        ]),
      ]),
    ],
    reprogramacionesJornada: [],
    gastosFinal: 0,
    totalCuotasPorPrestamo: new Map<string, number>([
      ['l1', 2],
      ['l2', 3],
      ['l3', 1],
      ['l4', 1],
      ['l5', 1],
      ['l6', 2],
    ]),
    clienteRegularizado: () => undefined,
  }) as unknown as DatosVisitas;

describe('la proyección de la jornada sale igual', () => {
  const proyeccion = servicio().proyectarVisitas(
    'r1',
    FECHA,
    datosDeLaJornada(),
  ) as Record<string, unknown>;
  const resumen = proyeccion.resumen as Record<string, unknown>;
  const visitas = (proyeccion.visitas ?? []) as {
    cliente?: { id?: string };
  }[];

  it('devuelve la jornada con la forma que espera el teléfono del cobrador', () => {
    expect(Object.keys(proyeccion).sort()).toEqual([
      'fecha',
      'obligaciones',
      'resumen',
      'rutaId',
      'totalVisitas',
      'visitas',
    ]);
  });

  it('mantiene las cifras que mueven dinero', () => {
    /*
     * Leídas de la ejecución actual, no calculadas a mano: una
     * caracterización registra lo que el código hace hoy, y es ESO lo que la
     * extracción no puede cambiar. Van en claro, y no solo dentro de la
     * huella, para que un fallo diga cuál se movió.
     */
    expect({
      meta: resumen.meta,
      recaudo: resumen.recaudo,
      recaudoOperativo: resumen.recaudoOperativo,
      recaudoContable: resumen.recaudoContable,
      efectividad: resumen.efectividad,
      visitados: resumen.visitados,
      total: resumen.total,
      clientesOperativosHoy: resumen.clientesOperativosHoy,
      gastos: resumen.gastos,
      netoEfectivoRuta: resumen.netoEfectivoRuta,
      totalVisitas: proyeccion.totalVisitas,
    }).toEqual({
      meta: 340000,
      recaudo: 50000,
      recaudoOperativo: 50000,
      recaudoContable: 50000,
      efectividad: 14.7,
      visitados: 1,
      total: 4,
      clientesOperativosHoy: 4,
      gastos: 0,
      netoEfectivoRuta: 50000,
      totalVisitas: 4,
    });
  });

  it('deja en la ruta a los clientes que hoy sí hay que cobrar', () => {
    /*
     * De los seis asignados salen cuatro: el saldado sin gestión se quita
     * (`debeQuitarseVisitaSaldadaSinGestion`) y el de la cuota prorrogada a
     * abril tampoco es exigible hoy.
     */
    expect(visitas.map((v) => v.cliente?.id)).toEqual(['c1', 'c2', 'c3', 'c6']);
  });

  it('conserva el tipo del crédito en la visita y en la obligación operativa', () => {
    const obligaciones = proyeccion.obligaciones as { prestamo: { tipoPrestamo: string } }[];
    expect(obligaciones.map(o => o.prestamo.tipoPrestamo)).toEqual([
      'EFECTIVO', 'EFECTIVO', 'EFECTIVO', 'EFECTIVO',
    ]);
    for (const visita of visitas) {
      expect(visita).toMatchObject({ prestamos: [{ tipoPrestamo: 'EFECTIVO' }] });
    }
  });

  it('mantiene la huella completa del resultado', () => {
    /*
     * Cubre todo lo que las aserciones de arriba no nombran: las obligaciones
     * operativas, la cuota objetivo de cada visita, los rótulos de estado y el
     * reparto por crédito. Si la extracción mueve cualquiera de esas cosas, la
     * huella cae aunque las cifras grandes cuadren.
     */
    // La única diferencia con el contrato anterior es el tipo del crédito.
    const anterior = JSON.parse(JSON.stringify(proyeccion, (clave, valor) =>
      clave === 'tipoPrestamo' ? undefined : valor,
    ));
    expect(huella(anterior)).toBe('ba79762e374a63128f0819b9');
    expect(huella(proyeccion)).toBe('77a07ae6677a56afc1d382c5');
  });
});
