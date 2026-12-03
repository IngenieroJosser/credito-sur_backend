import { cargarVisitas } from './datos-visitas';
import { comoPrisma, type DobleDePrisma } from '../common/testing/dobles';

/**
 * `GET /routes` tiraba el proceso con el heap agotado.
 *
 * ── Lo medido ─────────────────────────────────────────────────────────────
 *
 * En el contenedor con los límites de Render (512 MB, 0,5 CPU) y el juego de
 * pruebas (5 rutas, 5.000 clientes, 8.000 créditos, 168.000 cuotas), UNA sola
 * petición a `/routes` mataba el proceso:
 *
 *     FATAL ERROR: Reached heap limit — JavaScript heap out of memory
 *     contenedor exit=139, cgroup 314/512 MB, oom=false
 *
 * No lo mató el contenedor: lo mató el tope de heap de V8, que sin configurar
 * se queda en 259 MB. Contado con `pg_stat_user_tables` antes y después de una
 * petición, para devolver 4 KB de listado se leían 191.489 filas, de ellas las
 * 168.000 cuotas.
 *
 * Los otros tres endpoints de la misma mezcla (ledger con limit=500, clientes
 * con limit=500, resumen contable del año) aguantaron 8 peticiones seguidas
 * con +12 a +40 MB y sin morir. Era `/routes` y solo `/routes`.
 *
 * ── Lo que estas pruebas fijan ────────────────────────────────────────────
 *
 * Que el listado no pide cuotas futuras -no las mira ninguno de sus lectores-
 * y que, aun así, el total de la deuda sigue siendo el total COMPLETO, porque
 * sale de un `SUM` en la base y no de sumar el arreglo recortado. Esa segunda
 * parte es la que importa: un total de deuda corto en la tarjeta del cobrador
 * sería decirle al cliente que debe menos de lo que debe.
 */

type Captura = {
  whereDeCuotas?: unknown;
  groupByLlamado: number;
};

const CUOTAS_DEL_CREDITO = [
  // Vencidas y pagadas.
  {
    id: 'q1',
    monto: 100,
    estado: 'PAGADA',
    fechaVencimiento: new Date('2026-01-10'),
  },
  // Vencida y sin pagar: la que toca cobrar.
  {
    id: 'q2',
    monto: 100,
    estado: 'PENDIENTE',
    fechaVencimiento: new Date('2026-02-10'),
  },
  // Futuras: nadie del listado las mira, pero suman a la deuda.
  {
    id: 'q3',
    monto: 100,
    estado: 'PENDIENTE',
    fechaVencimiento: new Date('2027-01-10'),
  },
  {
    id: 'q4',
    monto: 100,
    estado: 'PENDIENTE',
    fechaVencimiento: new Date('2027-02-10'),
  },
];

/*
 * ── Por que el doble tiene DOS formas (2026-12-03) ────────────────────────
 *
 * El listado ya no pide la jornada con un `include` anidado de tres niveles:
 * el motor de Prisma llegaba a 2.436 MB de RSS armandolo —con el heap de JS
 * quieto en 266 MB, o sea que el gasto era nativo— y el contenedor moria con
 * `exit=137 oom=true`. Ahora son cuatro consultas planas unidas en JS.
 *
 * El camino del COBRADOR conserva el `include` anidado: trae pocas rutas y
 * necesita las cuotas futuras. Asi que este doble responde a los dos, y la
 * captura del `where` de cuotas tiene dos sitios: el `include` en el camino
 * anidado y `cuota.findMany` en el plano. Lo que las pruebas afirman no
 * cambia: el listado no pide cuotas futuras y el total sigue siendo completo.
 */
function armarDoble(captura: Captura, cuotasQueDevuelve: unknown[]) {
  const vacio = jest.fn().mockResolvedValue([]);
  const doble: Partial<DobleDePrisma> = {
    rutaJornada: { findMany: vacio },
    pago: { findMany: vacio },
    registroVisita: { findMany: vacio },
    aprobacion: { findMany: vacio },
    cliente: {
      findMany: jest.fn().mockResolvedValue([{ id: 'c1' }]),
    },
    prestamo: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'p1', clienteId: 'c1', rutaId: 'r1' }]),
    },
    cuota: {
      findMany: jest.fn().mockImplementation((args: Record<string, any>) => {
        // Sin el `prestamoId`, que es el acotado por credito y no por fecha.
        const { prestamoId: _descartado, ...porFecha } = args?.where ?? {};
        captura.whereDeCuotas = porFecha;
        return Promise.resolve(
          (cuotasQueDevuelve as Record<string, unknown>[]).map((c) => ({
            ...c,
            prestamoId: 'p1',
          })),
        );
      }),
      groupBy: jest.fn().mockImplementation(() => {
        captura.groupByLlamado += 1;
        // El total de las CUATRO cuotas, que es lo que debe el cliente.
        return Promise.resolve([{ prestamoId: 'p1', _sum: { monto: 400 } }]);
      }),
    },
    asignacionRuta: {
      findMany: jest.fn().mockImplementation((args: Record<string, any>) => {
        const deLAnidada =
          args?.include?.cliente?.include?.prestamos?.include?.cuotas?.where;
        if (args?.include) captura.whereDeCuotas = deLAnidada;
        return Promise.resolve([
          {
            rutaId: 'r1',
            clienteId: 'c1',
            ordenVisita: 1,
            cliente: {
              id: 'c1',
              prestamos: [
                { id: 'p1', rutaId: 'r1', cuotas: cuotasQueDevuelve },
              ],
            },
          },
        ]);
      }),
    },
  };

  const prisma = comoPrisma(doble) as unknown as Parameters<
    typeof cargarVisitas
  >[0];
  // `$queryRaw` lo usan el historial de pagos y los gastos.
  (prisma as unknown as { $queryRaw: unknown }).$queryRaw = jest
    .fn()
    .mockResolvedValue([]);
  return prisma;
}

describe('el listado de rutas y las cuotas futuras', () => {
  it('el LISTADO pide solo las cuotas que puede llegar a mirar', async () => {
    const captura: Captura = { groupByLlamado: 0 };
    await cargarVisitas(
      armarDoble(captura, CUOTAS_DEL_CREDITO),
      ['r1'],
      '2026-02-15',
      {
        cuotasSoloParaElResumen: true,
      },
    );

    /*
     * La unión de las DOS fechas, no un `COALESCE`: `moraDelListado` compara
     * contra `fechaVencimiento` y la cuota objetivo contra la fecha efectiva,
     * que es la prórroga cuando existe. Con un `COALESCE` se perdería una
     * cuota vencida cuya prórroga cae en el futuro, que es justo la que la
     * mora tiene que contar.
     */
    expect(captura.whereDeCuotas).toEqual({
      OR: [
        { fechaVencimiento: { lte: expect.any(Date) } },
        { fechaVencimientoProrroga: { lte: expect.any(Date) } },
      ],
    });
  });

  it('el camino del COBRADOR sigue pidiendo todas', async () => {
    /*
     * `getDailyVisits` manda estas cuotas al navegador del cobrador y a su
     * copia offline: ahí recortarlas dejaría la pantalla sin las cuotas
     * futuras del calendario.
     */
    const captura: Captura = { groupByLlamado: 0 };
    await cargarVisitas(
      armarDoble(captura, CUOTAS_DEL_CREDITO),
      ['r1'],
      '2026-02-15',
    );

    expect(captura.whereDeCuotas).toBeUndefined();
    // Y sin recorte no hace falta la suma aparte.
    expect(captura.groupByLlamado).toBe(0);
  });

  it('con el recorte, el total de la deuda sale de la base y es el COMPLETO', async () => {
    /*
     * El corazón del asunto. El servidor devuelve solo las dos cuotas
     * vencidas (200), pero el cliente debe 400. Si el total se sumara del
     * arreglo recortado, la tarjeta del cobrador diría que debe la mitad.
     */
    const captura: Captura = { groupByLlamado: 0 };
    const obtener = await cargarVisitas(
      armarDoble(captura, CUOTAS_DEL_CREDITO.slice(0, 2)),
      ['r1'],
      '2026-02-15',
      { cuotasSoloParaElResumen: true },
    );

    const datos = obtener('r1');
    expect(captura.groupByLlamado).toBe(1);
    expect(datos.totalCuotasPorPrestamo?.get('p1')).toBe(400);
    // Y lo que llegó en el arreglo es menos: de ahí que no se pueda sumar.
    const enElArreglo =
      datos.asignaciones[0].cliente.prestamos[0].cuotas.reduce(
        (s: number, c) => s + Number(c.monto),
        0,
      );
    expect(enElArreglo).toBe(200);
    expect(enElArreglo).not.toBe(datos.totalCuotasPorPrestamo?.get('p1'));
  });

  it('sin recorte no hay mapa, y quien lea cae a sumar el arreglo', async () => {
    /*
     * Al revés: en el camino del cobrador el mapa tiene que ser nulo, porque
     * `proyectarVisitas` decide por su ausencia. Si aquí viniera un mapa a
     * medias, el total saldría de una suma incompleta sin que nada fallara.
     */
    const captura: Captura = { groupByLlamado: 0 };
    const obtener = await cargarVisitas(
      armarDoble(captura, CUOTAS_DEL_CREDITO),
      ['r1'],
      '2026-02-15',
    );

    expect(obtener('r1').totalCuotasPorPrestamo).toBeNull();
  });
});
