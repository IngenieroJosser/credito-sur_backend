import { cargarVisitas } from './datos-visitas';
import { comoPrisma, type DobleDePrisma } from '../common/testing/dobles';

/**
 * El camino PLANO del listado entrega lo mismo que el ANIDADO.
 *
 * ── Por que existe esta prueba ────────────────────────────────────────────
 *
 * `GET /routes` pedia la jornada con un `include` de tres niveles
 * (asignacion -> cliente -> prestamos -> cuotas). Medido en el contenedor con
 * 3 GB disponibles y la base sintetica con los creditos atados a su ruta, UNA
 * peticion llevaba el RSS a 2.436 MB mientras el heap de JS se quedaba en 266
 * y `external` en 8: el gasto era del motor nativo de Prisma armando el arbol,
 * no del codigo JS. El contenedor moria con `exit=137 oom=true`, y por eso
 * subir `--max-old-space-size` nunca cambio nada.
 *
 * El reemplazo son cuatro consultas planas unidas en JS. Lo que esta prueba
 * fija es que ese cambio es **invisible**: `proyectarVisitas` y
 * `moraDelListado` reciben la misma forma, con los mismos creditos, las mismas
 * cuotas y el mismo orden. Si no lo fuera, la deuda, la meta o la mora de una
 * ruta cambiarian sin que nada fallara.
 *
 * ── Como se comprueba ─────────────────────────────────────────────────────
 *
 * Con UN solo juego de datos y UN solo motor de filtros: el doble aplica los
 * `where` que recibe en vez de devolver filas fijas. Asi, si el camino plano
 * se dejara un filtro (la ruta, el estado, el borrado logico, la fecha), sus
 * filas dejarian de coincidir con las del anidado y esto fallaria. Un doble
 * que devolviera siempre lo mismo haria pasar la prueba sin mirar nada
 * -la leccion de la centinela que no miraba-.
 */

const HOY = '2026-02-15';

type Fila = Record<string, unknown>;

/** El matcher: entiende los `where` que estas dos consultas usan de verdad. */
function cumple(fila: Fila, where: unknown): boolean {
  for (const [campo, cond] of Object.entries(
    (where ?? {}) as Record<string, unknown>,
  )) {
    if (campo === 'OR') {
      if (!(cond as unknown[]).some((c) => cumple(fila, c))) return false;
      continue;
    }
    const valor = fila[campo];
    if (cond === null) {
      if (valor !== null && valor !== undefined) return false;
      continue;
    }
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ('in' in c && !(c.in as unknown[]).includes(valor)) return false;
      if ('not' in c && valor === c.not) return false;
      if ('lte' in c) {
        if (valor === null || valor === undefined) return false;
        if (new Date(valor as string) > new Date(c.lte as string)) return false;
      }
      continue;
    }
    if (valor !== cond) return false;
  }
  return true;
}

function cuota(
  id: string,
  prestamoId: string,
  numeroCuota: number,
  vence: string,
  extra: Fila = {},
): Fila {
  return {
    id,
    prestamoId,
    numeroCuota,
    fechaVencimiento: new Date(vence),
    fechaVencimientoProrroga: null,
    monto: 100,
    montoPagado: 0,
    estado: 'PENDIENTE',
    // Columna que el LISTADO no usa: el camino anidado la trae y el plano no.
    montoCapital: 80,
    ...extra,
  };
}

const CLIENTES: Fila[] = [
  { id: 'c1', nombre: 'Uno', eliminadoEn: null },
  { id: 'c2', nombre: 'Dos', eliminadoEn: null },
  { id: 'c3', nombre: 'Tres', eliminadoEn: null },
];

const PRESTAMOS: Fila[] = [
  {
    id: 'p1',
    clienteId: 'c1',
    rutaId: 'r1',
    estado: 'ACTIVO',
    eliminadoEn: null,
    estadoAprobacion: 'APROBADO',
  },
  {
    id: 'p2',
    clienteId: 'c1',
    rutaId: 'r1',
    estado: 'EN_MORA',
    eliminadoEn: null,
    estadoAprobacion: 'APROBADO',
  },
  {
    id: 'p3',
    clienteId: 'c2',
    rutaId: 'r1',
    estado: 'PAGADO',
    eliminadoEn: null,
    estadoAprobacion: 'APROBADO',
  },
  // Los cuatro que NO deben entrar, uno por cada filtro de la jornada.
  {
    id: 'x1',
    clienteId: 'c2',
    rutaId: 'r9',
    estado: 'ACTIVO',
    eliminadoEn: null,
    estadoAprobacion: 'APROBADO',
  },
  {
    id: 'x2',
    clienteId: 'c3',
    rutaId: 'r1',
    estado: 'CANCELADO',
    eliminadoEn: null,
    estadoAprobacion: 'APROBADO',
  },
  {
    id: 'x3',
    clienteId: 'c3',
    rutaId: 'r1',
    estado: 'ACTIVO',
    eliminadoEn: new Date('2026-01-01'),
    estadoAprobacion: 'APROBADO',
  },
  {
    id: 'x4',
    clienteId: 'c3',
    rutaId: 'r1',
    estado: 'ACTIVO',
    eliminadoEn: null,
    estadoAprobacion: 'RECHAZADO',
  },
];

const CUOTAS: Fila[] = [
  cuota('q1', 'p1', 1, '2026-01-10', { estado: 'PAGADA', montoPagado: 100 }),
  cuota('q2', 'p1', 2, '2026-02-10'),
  cuota('q3', 'p1', 3, '2027-01-10'), // futura
  cuota('q4', 'p2', 1, '2026-02-01'),
  // Vencida con prorroga futura: la une el `OR` de las dos fechas, y es la que
  // un `COALESCE` perderia.
  cuota('q5', 'p2', 2, '2026-02-05', {
    fechaVencimientoProrroga: new Date('2027-03-01'),
  }),
  cuota('q6', 'p3', 1, '2026-02-12'),
  cuota('q7', 'p3', 2, '2027-05-10'), // futura
  cuota('q8', 'x1', 1, '2026-02-12'), // de otra ruta
];

const ASIGNACIONES: Fila[] = [
  { id: 'a2', rutaId: 'r1', clienteId: 'c2', ordenVisita: 2, activa: true },
  { id: 'a1', rutaId: 'r1', clienteId: 'c1', ordenVisita: 1, activa: true },
  { id: 'a3', rutaId: 'r1', clienteId: 'c3', ordenVisita: 3, activa: true },
];

function soloEstasColumnas(fila: Fila, select?: Record<string, boolean>) {
  if (!select) return { ...fila };
  const recortada: Fila = {};
  for (const campo of Object.keys(select)) recortada[campo] = fila[campo];
  return recortada;
}

function armarDoble() {
  const vacio = jest.fn().mockResolvedValue([]);
  const doble: Partial<DobleDePrisma> = {
    rutaJornada: { findMany: vacio },
    pago: { findMany: vacio },
    registroVisita: { findMany: vacio },
    aprobacion: { findMany: vacio },
    cuota: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockImplementation((args: Fila) => {
        const filas = CUOTAS.filter((c) => cumple(c, args.where))
          .sort(
            (a, b) =>
              +(a.fechaVencimiento as Date) - +(b.fechaVencimiento as Date),
          )
          .map((c) =>
            soloEstasColumnas(c, args.select as Record<string, boolean>),
          );
        return Promise.resolve(filas);
      }),
    },
    cliente: {
      findMany: jest
        .fn()
        .mockImplementation((args: Fila) =>
          Promise.resolve(CLIENTES.filter((c) => cumple(c, args.where))),
        ),
    },
    prestamo: {
      findMany: jest.fn().mockImplementation((args: Fila) =>
        Promise.resolve(
          PRESTAMOS.filter((p) => cumple(p, args.where)).map((p) => ({
            ...p,
          })),
        ),
      ),
    },
    asignacionRuta: {
      findMany: jest.fn().mockImplementation((args: Fila) => {
        const incluye = (args as any).include?.cliente?.include?.prestamos;
        /*
         * El orden lo decide el `orderBy` que llega, NO el doble. `ASIGNACIONES`
         * esta declarado a proposito desordenado (a2, a1, a3): si una de las dos
         * consultas se dejara el `orderBy`, sus filas saldrian en ese orden y la
         * paridad fallaria. Un doble que ordenara siempre no veria nada.
         */
        const pide = (args as any).orderBy?.ordenVisita === 'asc';
        const filas = ASIGNACIONES.filter((a) => cumple(a, args.where));
        if (pide)
          filas.sort(
            (a, b) => (a.ordenVisita as number) - (b.ordenVisita as number),
          );
        if (!incluye) return Promise.resolve(filas.map((a) => ({ ...a })));
        // El camino anidado: el mismo juego, armado por el motor.
        return Promise.resolve(
          filas.map((a) => {
            const cli = CLIENTES.find((c) => c.id === a.clienteId)!;
            const prestamos = PRESTAMOS.filter(
              (p) => p.clienteId === cli.id && cumple(p, incluye.where),
            ).map((p) => ({
              ...p,
              cuotas: CUOTAS.filter(
                (c) =>
                  c.prestamoId === p.id &&
                  cumple(c, incluye.include?.cuotas?.where),
              ).sort(
                (x, y) =>
                  +(x.fechaVencimiento as Date) - +(y.fechaVencimiento as Date),
              ),
            }));
            return { ...a, cliente: { ...cli, prestamos } };
          }),
        );
      }),
    },
  };
  const prisma = comoPrisma(doble) as unknown as Parameters<
    typeof cargarVisitas
  >[0];
  (prisma as unknown as { $queryRaw: unknown }).$queryRaw = jest
    .fn()
    .mockResolvedValue([]);
  return prisma;
}

/** La forma que ven `proyectarVisitas` y `moraDelListado`, columna a columna. */
function formaQueVenLosLectores(datos: { asignaciones: readonly any[] }) {
  return datos.asignaciones.map((a) => ({
    id: a.id,
    ordenVisita: a.ordenVisita,
    clienteId: a.clienteId,
    clienteIdEnElObjeto: a.cliente.id,
    nombre: a.cliente.nombre,
    prestamos: a.cliente.prestamos.map((p: any) => ({
      id: p.id,
      rutaId: p.rutaId,
      estado: p.estado,
      cuotas: p.cuotas.map((c: any) => ({
        id: c.id,
        prestamoId: c.prestamoId,
        numeroCuota: c.numeroCuota,
        fechaVencimiento: c.fechaVencimiento,
        fechaVencimientoProrroga: c.fechaVencimientoProrroga,
        monto: c.monto,
        montoPagado: c.montoPagado,
        estado: c.estado,
      })),
    })),
  }));
}

describe('paridad: el camino plano del listado contra el anidado', () => {
  it('entrega las mismas asignaciones, creditos y cuotas, en el mismo orden', async () => {
    const anidado = (await cargarVisitas(armarDoble(), ['r1'], HOY))('r1');
    const plano = (
      await cargarVisitas(armarDoble(), ['r1'], HOY, {
        cuotasSoloParaElResumen: true,
      })
    )('r1');

    const formaAnidada = formaQueVenLosLectores(anidado);
    const formaPlana = formaQueVenLosLectores(plano);

    /*
     * La UNICA diferencia buscada: el listado no pide cuotas futuras. Se le
     * aplica al anidado el mismo recorte y entonces las dos formas tienen que
     * ser identicas. Si el plano perdiera un credito, cambiara un orden o
     * dejara una columna en `undefined`, esto fallaria aqui.
     */
    const finDelDia = new Date('2026-02-15T23:59:59.999-05:00');
    const esDeHoyOAntes = (c: any) =>
      new Date(c.fechaVencimiento) <= finDelDia ||
      (c.fechaVencimientoProrroga !== null &&
        new Date(c.fechaVencimientoProrroga) <= finDelDia);
    const anidadaRecortada = formaAnidada.map((a) => ({
      ...a,
      prestamos: a.prestamos.map((p: any) => ({
        ...p,
        cuotas: p.cuotas.filter(esDeHoyOAntes),
      })),
    }));

    expect(formaPlana).toEqual(anidadaRecortada);
  });

  it('el recorte de cuotas es el unico cambio: el resto de columnas no se mueve', async () => {
    const anidado = (await cargarVisitas(armarDoble(), ['r1'], HOY))('r1');
    const plano = (
      await cargarVisitas(armarDoble(), ['r1'], HOY, {
        cuotasSoloParaElResumen: true,
      })
    )('r1');

    // Tres asignaciones, en orden de visita, y el tercer cliente SIN creditos
    // de la jornada: su asignacion sigue estando, no se descarta.
    expect(plano.asignaciones.map((a: any) => a.clienteId)).toEqual([
      'c1',
      'c2',
      'c3',
    ]);
    expect(plano.asignaciones.map((a: any) => a.clienteId)).toEqual(
      anidado.asignaciones.map((a: any) => a.clienteId),
    );
    expect(
      plano.asignaciones.find((a: any) => a.clienteId === 'c3')!.cliente
        .prestamos,
    ).toEqual([]);

    // Los cuatro creditos que cada filtro de la jornada deja fuera.
    const idsPlano = plano.asignaciones.flatMap((a: any) =>
      a.cliente.prestamos.map((p: any) => p.id),
    );
    expect(idsPlano).toEqual(['p1', 'p2', 'p3']);
    expect(idsPlano).toEqual(
      anidado.asignaciones.flatMap((a: any) =>
        a.cliente.prestamos.map((p: any) => p.id),
      ),
    );

    // La cuota vencida cuya PRORROGA cae en el futuro sigue entrando: es la
    // que la mora tiene que contar y la que un `COALESCE` perderia.
    const p2 = plano.asignaciones
      .flatMap((a: any) => a.cliente.prestamos)
      .find((p: any) => p.id === 'p2')!;
    expect(p2.cuotas.map((c: any) => c.id)).toEqual(['q4', 'q5']);
  });

  it('una columna que el listado no usa viene en el anidado y no en el plano', async () => {
    /*
     * Dicho a proposito, porque es el limite del `as unknown as` del cargador
     * plano: sus cuotas son las ocho columnas de `CUOTA_PARA_EL_RESUMEN`. Si
     * manana un lector del LISTADO empezara a usar una novena, esta prueba es
     * la que explica por que le llega `undefined`.
     */
    const anidado = (await cargarVisitas(armarDoble(), ['r1'], HOY))('r1');
    const plano = (
      await cargarVisitas(armarDoble(), ['r1'], HOY, {
        cuotasSoloParaElResumen: true,
      })
    )('r1');

    const primeraDe = (datos: any) =>
      datos.asignaciones[0].cliente.prestamos[0].cuotas[0];
    expect(primeraDe(anidado).montoCapital).toBe(80);
    expect(primeraDe(plano).montoCapital).toBeUndefined();
  });
});
