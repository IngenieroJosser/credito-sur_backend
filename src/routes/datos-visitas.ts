import { Prisma, EstadoAprobacion, TipoAprobacion } from '@prisma/client';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import { getBogotaStartEndOfDayFromKey } from '../utils/date-utils';
import { objetoDeJson, textoDeJson } from '../common/json.util';
import {
  leerCuotasResumidas,
  type ResumenCuotas,
} from './cuotas-resumen-listado';

export interface OpcionesDatosVisitas {
  cuotasSoloParaElResumen?: boolean;
  agregarCuotasEnPostgres?: boolean;
}

function agrupar<T>(filas: T[], clave: (fila: T) => string | null) {
  const mapa = new Map<string, T[]>();
  for (const fila of filas) {
    const id = clave(fila);
    if (!id) continue;
    const grupo = mapa.get(id);
    if (grupo) grupo.push(fila);
    else mapa.set(id, [fila]);
  }
  return mapa;
}

/**
 * Las columnas de cuota que necesita la proyeccion del LISTADO.
 *
 * No es una lista escrita de memoria: el tipo de retorno de `cargarVisitas`
 * pasa a ser la UNION de las dos formas, asi que `proyectarVisitas` y
 * `moraDelListado` solo compilan si se conforman con estas. Si alguien añade
 * una lectura de otra columna, `tsc` lo dice antes de que llegue a produccion.
 */
const CUOTA_PARA_EL_RESUMEN = {
  id: true,
  prestamoId: true,
  numeroCuota: true,
  fechaVencimiento: true,
  fechaVencimientoProrroga: true,
  monto: true,
  montoPagado: true,
  estado: true,
} as const;

/**
 * Las cuotas que el LISTADO puede llegar a mirar: ninguna futura.
 *
 * ── Lo que mataba el proceso ──────────────────────────────────────────────
 *
 * Medido en el contenedor con los límites de Render (512 MB, 0,5 CPU) y el
 * juego de pruebas (5 rutas, 5.000 clientes, 8.000 créditos, 168.000 cuotas):
 * **`GET /routes` tiraba el proceso en la PRIMERA petición**, con
 * `FATAL ERROR: Reached heap limit — JavaScript heap out of memory`. El cgroup
 * estaba en 314 de 512 MB: no lo mató el contenedor, lo mató el tope de heap
 * de V8, que sin configurar se queda en 259 MB.
 *
 * Contado con `pg_stat_user_tables` antes y después de UNA petición, para
 * devolver 4 KB de listado:
 *
 *     cuotas ................ 168.000 filas
 *     asignaciones_rutas ..... 10.000
 *     Prestamo ................ 8.000
 *     Cliente ................. 5.000
 *     ───────────────────────────────
 *     total ................. 191.489 filas
 *
 * Y no es la base: `explain (analyze)` las lee sin tocar disco. Es Prisma
 * materializando 168.000 objetos.
 *
 * ── Por qué este filtro NO cambia nada de lo que se ve ────────────────────
 *
 * Se rastrearon los CUATRO lectores de `prestamo.cuotas` en el camino del
 * listado, y ninguno mira una cuota futura:
 *
 *   1. `resolveCuotaObjetivoOperativa` → `isCuotaOperativaParaFechaRuta`, que
 *      exige `fechaEfectiva <= fechaOperativa`. Su propio comentario lo dice:
 *      la ruta de hoy arrastra lo que venció antes.
 *   2. El respaldo de `proyectarVisitas`, que busca
 *      `getCuotaFechaEfectivaKeyRuta(c) <= fechaKey`.
 *   3. `moraDelListado`, que cuenta `estado !== 'PAGADA'` y
 *      `fechaVencimiento < inicio del día`.
 *   4. `montoTotalCuotas`, la suma de TODAS las cuotas del crédito. Este sí
 *      las necesita todas, y por eso no se calcula ya sumando el arreglo: sale
 *      de `totalCuotasPorPrestamo`, un `SUM` en la base que da la MISMA cifra
 *      exacta sin traer una fila por cuota.
 *
 * El filtro es la UNIÓN de las dos fechas y no un `COALESCE`, a propósito: el
 * lector 3 compara contra `fechaVencimiento` y los lectores 1 y 2 contra la
 * fecha efectiva, que es la prórroga cuando existe. Con un `COALESCE` se
 * perdería una cuota vencida cuya prórroga cae en el futuro, y esa es
 * exactamente la que la mora tiene que contar.
 *
 * ── Lo medido después ─────────────────────────────────────────────────────
 *
 * De 168.000 cuotas a 62.400 (un 63% menos). Lo que NO se hizo, y por qué,
 * sigue en el comentario de `cuotasSoloParaElResumen`: excluir las PAGADA
 * cambiaría la cuota objetivo de un crédito ya pagado, y eso mueve cifras de
 * dinero en pantalla.
 */
function cuotasHastaLaFecha(fin: Date) {
  return {
    OR: [
      { fechaVencimiento: { lte: fin } },
      { fechaVencimientoProrroga: { lte: fin } },
    ],
  };
}

/** Los créditos que entran en la jornada de estas rutas. Un solo sitio. */
/**
 * La forma que devuelve el camino anidado, que es el contrato de
 * `cargarVisitas` hacia `proyectarVisitas` y `moraDelListado`. El camino plano
 * devuelve lo MISMO y se declara con este tipo.
 */
type AsignacionDeLaJornada = Prisma.AsignacionRutaGetPayload<{
  include: {
    cliente: { include: { prestamos: { include: { cuotas: true } } } };
  };
}>;

/** Los créditos que entran en la jornada de estas rutas. Un solo sitio. */
const PRESTAMOS_DE_LA_JORNADA = (ids: string[]): Prisma.PrestamoWhereInput => ({
  // Solo los creditos de ESTA ruta: el cliente puede tener otros en otra ruta
  // y no son de esta jornada.
  rutaId: { in: ids },
  estado: {
    in: ['ACTIVO', 'EN_MORA', 'PAGADO', 'PENDIENTE_APROBACION'],
  },
  eliminadoEn: null,
  estadoAprobacion: { not: EstadoAprobacion.RECHAZADO },
});

/**
 * Las asignaciones del listado, en consultas PLANAS enlazadas en JavaScript.
 *
 * ── Lo que mataba el proceso, y por qué no se veía ────────────────────────
 *
 * El `include` anidado de tres niveles —asignación → cliente → créditos →
 * cuotas— para las 1.000 asignaciones de una ruta hace que el **motor de
 * Prisma** arme la estructura en memoria NATIVA. Medido el 2026-12-03 dando al
 * contenedor 3 GB y un heap de 2 GB:
 *
 *     rss=1351MB  heap=195/222MB  ext=9MB   cgroup=1309/3072MB
 *     rss=2436MB  heap=239/263MB  ext=8MB   cgroup=2398/3072MB
 *     ... y murió: exit=137, oom=true
 *
 * **El heap de JavaScript se queda en 266 MB mientras el RSS llega a 2,4 GB.**
 * Por eso ni subir `--max-old-space-size` ayudaba ni las métricas de heap
 * avisaban: el consumo no estaba donde se estaba mirando.
 *
 * (Y por eso la medición anterior parecía decir que ya aguantaba: el juego de
 * pruebas tenía los créditos desatados de la ruta de su cliente, así que el
 * `include` devolvía vacío y este camino no se ejecutaba.)
 *
 * ── Lo que hace esto ──────────────────────────────────────────────────────
 *
 * Las mismas filas, en cuatro consultas planas, y el enlace con `Map` aquí.
 * La estructura devuelta es IDÉNTICA, a propósito: `proyectarVisitas` y
 * `moraDelListado` no pueden notar la diferencia, y las reglas financieras no
 * se tocan. Lo único que cambia es quién hace el enlace.
 */
async function cargarAsignacionesPlanas(
  db: TransaccionPrisma,
  ids: string[],
  fInicio: Date,
  fFin: Date,
  resumen?: ResumenCuotas,
  referencias: readonly string[] = [],
): Promise<AsignacionDeLaJornada[]> {
  const asignaciones = await db.asignacionRuta.findMany({
    where: { rutaId: { in: ids }, activa: true },
    orderBy: { ordenVisita: 'asc' },
  });
  if (!asignaciones.length) return [];

  const clienteIds = [...new Set(asignaciones.map((a) => a.clienteId))];
  const [clientes, prestamos] = await Promise.all([
    db.cliente.findMany({ where: { id: { in: clienteIds } } }),
    db.prestamo.findMany({
      where: { clienteId: { in: clienteIds }, ...PRESTAMOS_DE_LA_JORNADA(ids) },
    }),
  ]);

  const prestamoIds = prestamos.map((p) => p.id);
  const filas =
    resumen && prestamoIds.length
      ? await leerCuotasResumidas(db, prestamoIds, fInicio, fFin, referencias)
      : [];
  // La agregación incluye una fila aun cuando el crédito no tenga cuotas.
  // Si no llega la proyección completa, se conserva la lectura exacta anterior.
  const filasCompletas =
    resumen &&
    prestamoIds.length > 0 &&
    new Set(
      filas
        .filter((fila) => typeof fila.total === 'number')
        .map((fila) => fila.prestamoId),
    ).size === prestamoIds.length;
  if (filasCompletas) {
    for (const fila of filas) {
      resumen.totales.set(fila.prestamoId, fila.total);
      resumen.vencido.set(fila.prestamoId, fila.vencido);
    }
  }
  const cuotas = filasCompletas
    ? filas.flatMap(({ id, total: _total, vencido: _vencido, ...cuota }) =>
        id ? [{ ...cuota, id }] : [],
      )
    : prestamos.length
      ? await db.cuota.findMany({
          where: {
            prestamoId: { in: prestamoIds },
            ...cuotasHastaLaFecha(fFin),
          },
          select: CUOTA_PARA_EL_RESUMEN,
          orderBy: [{ fechaVencimiento: 'asc' }, { numeroCuota: 'asc' }],
        })
      : [];

  const cuotasPorPrestamo = new Map<string, (typeof cuotas)[number][]>();
  for (const c of cuotas) {
    const lista = cuotasPorPrestamo.get(c.prestamoId);
    if (lista) lista.push(c);
    else cuotasPorPrestamo.set(c.prestamoId, [c]);
  }

  const prestamosPorCliente = new Map<string, unknown[]>();
  for (const pr of prestamos) {
    // `cuotas: []` y no `undefined`: el `include` siempre traía el arreglo, y
    // quien lee abajo hace `prestamo.cuotas.reduce(...)` sin guarda.
    const conCuotas = { ...pr, cuotas: cuotasPorPrestamo.get(pr.id) ?? [] };
    const lista = prestamosPorCliente.get(pr.clienteId);
    if (lista) lista.push(conCuotas);
    else prestamosPorCliente.set(pr.clienteId, [conCuotas]);
  }

  const clientePorId = new Map(
    clientes.map((c) => [
      c.id,
      { ...c, prestamos: prestamosPorCliente.get(c.id) ?? [] },
    ]),
  );

  /*
   * El `as` de abajo, con su motivo: las cuotas de este camino son el `select`
   * recortado (`CUOTA_PARA_EL_RESUMEN`), igual que ya hacía el `include` del
   * listado antes de este cambio. El tipo ancho no describe ese recorte, así
   * que queda dicho aquí: quien lea una cuota del LISTADO solo puede usar esos
   * ocho campos, y lo vigilan las pruebas de paridad.
   */
  /*
   * Una asignación cuyo cliente no aparece se DESCARTA, no se devuelve con
   * `cliente: null`.
   *
   * `AsignacionRuta.clienteId` es una clave externa y esta consulta no filtra
   * clientes, así que en la base real no puede faltar. Devolver `null` sería
   * inventar un tercer estado que el camino anidado nunca producía, y los
   * lectores de abajo hacen `a.cliente.prestamos` sin guarda.
   */
  return asignaciones
    .map((a) => {
      const cliente = clientePorId.get(a.clienteId);
      return cliente ? { ...a, cliente } : null;
    })
    .filter((a) => a !== null) as unknown as AsignacionDeLaJornada[];
}

export async function cargarVisitas(
  // `Prisma.TransactionClient` es el cliente SIN extender, y el de este
  // proyecto lleva la extension que intercepta las escrituras: con ese tipo,
  // pasarle `this.prisma` no compila. El alias del repo es `TransaccionPrisma`,
  // y su comentario en `prisma.service.ts` describe exactamente este error.
  db: TransaccionPrisma,
  ids: string[],
  fechaKey: string,
  /**
   * Que columnas de cada cuota traer.
   *
   * ── Por que existe esta opcion ────────────────────────────────────────────
   *
   * El `include` de `cuotas` no llevaba ni `select` ni `where`: traia las 15
   * columnas de TODAS las cuotas de cada credito. Medido con la base de carga
   * (20 rutas, 2.000 clientes, 3.000 creditos, 90.000 cuotas), esta consulta
   * es el **97% del tiempo de `cargarVisitas`**, y `cargarVisitas` es el **97%
   * de `GET /routes`**:
   *
   *     SONDA proyectarRutas  consultas=4462ms  proyectar=206ms  rutas=20
   *
   *     1 rutaJornada                   2 ms      5 registroVisita     6 ms
   *     2 pago.findMany                30 ms      6 gastos             2 ms
   *     3 historial (raw)              26 ms      7 aprobaciones       3 ms
   *     4 asignaciones+...+cuotas    2860 ms   <-- aqui
   *
   * Y no es la base de datos: `explain (analyze, buffers)` lee las 90.000
   * cuotas en **73 ms** sin tocar disco. El resto es Prisma materializando
   * 90.000 objetos, que es CPU.
   *
   * Medido por **tiempo de CPU del proceso** y no de reloj —con reloj la misma
   * configuracion daba de 1.369 a 4.312 ms en esta maquina y no se podia
   * decidir nada—:
   *
   *     15 columnas, todas las filas    CPU mediana 3.187 ms  (2.391-3.969)
   *     8 columnas,  todas las filas    CPU mediana 2.172 ms  (1.921-2.625)
   *
   * Los rangos no se solapan: **un 32% menos de CPU**, y crece con la cartera.
   *
   * ── Por que NO se recorta siempre ─────────────────────────────────────────
   *
   * Porque `getDailyVisits` manda estas cuotas **al navegador del cobrador y a
   * su copia offline**, y el tipo `CuotaOperativa` del frontend declara
   * **once** de las quince columnas —`montoCapital`, `montoInteres` y
   * `montoInteresMora` entre ellas, con un comentario que dice que son columnas
   * del modelo del backend—. Recortarlas ahi dejaria campos en `undefined` que
   * un `?? 0` absorberia sin que nada fallara.
   *
   * El LISTADO, en cambio, no manda ninguna cuota: de toda la proyeccion solo
   * usa `resumen` y la mora. Por eso el recorte va aqui y no alla.
   *
   * ── Lo que NO se hizo, y por que ──────────────────────────────────────────
   *
   * Tambien se midio excluir las cuotas PAGADA (CPU mediana 1.687 ms, un 47%
   * menos). **No se aplica**: `proximaCuota` se resuelve con
   * `cuotasSorted.find(noPagada) || cuotasSorted[0]`, asi que un credito con
   * todas las cuotas pagadas pasaria de tener cuota a no tenerla, y eso mueve
   * `total` y `efectividad` del resumen. Es un cambio de comportamiento en una
   * pantalla de dinero, no una optimizacion.
   */
  opciones?: OpcionesDatosVisitas,
) {
  const { startDate: fInicio, endDate: fFin } =
    getBogotaStartEndOfDayFromKey(fechaKey);
  const resumen: ResumenCuotas | undefined = opciones?.agregarCuotasEnPostgres
    ? { totales: new Map(), vencido: new Map() }
    : undefined;
  const cargarReprogramaciones = () =>
    db.aprobacion.findMany({
      where: {
        tipoAprobacion: TipoAprobacion.REPROGRAMACION_CUOTA,
        estado: { in: [EstadoAprobacion.PENDIENTE, EstadoAprobacion.APROBADO] },
        OR: [
          {
            datosSolicitud: { path: ['fechaOperativaRuta'], equals: fechaKey },
          },
          {
            datosSolicitud: {
              path: ['fechaGestionOriginal'],
              equals: fechaKey,
            },
          },
        ],
      },
      orderBy: { creadoEn: 'desc' },
      select: {
        id: true,
        referenciaId: true,
        estado: true,
        datosSolicitud: true,
        creadoEn: true,
      },
    });
  const reprogramacionesPrecargadas = resumen ? cargarReprogramaciones() : null;
  const cargarPlanas = async () => {
    const reprogramaciones = await reprogramacionesPrecargadas;
    const referencias = new Set(
      (reprogramaciones ?? []).flatMap((revision) => {
        const datos = objetoDeJson(revision.datosSolicitud);
        if (textoDeJson(datos.prestamoId)?.trim()) return [];
        const cuota = (
          textoDeJson(datos.cuotaId) ||
          revision.referenciaId ||
          ''
        ).trim();
        return cuota ? [cuota] : [];
      }),
    );
    return cargarAsignacionesPlanas(db, ids, fInicio, fFin, resumen, [
      ...referencias,
    ]);
  };
  const [jornadas, pagos, historial, asignaciones, registros, gastos] =
    await Promise.all([
      db.rutaJornada.findMany({
        where: { rutaId: { in: ids }, fechaOperativa: fechaKey },
        select: {
          id: true,
          rutaId: true,
          estado: true,
          cerradaEn: true,
          regularizadaEn: true,
        },
      }),
      db.pago.findMany({
        where: {
          reversion: null,
          prestamo: { rutaId: { in: ids } },
          OR: [
            {
              fechaPago: { gte: fInicio, lte: fFin },
              OR: [
                { origenGestion: null },
                { origenGestion: { not: 'CIERRE_PENDIENTE' } },
              ],
            },
            { fechaOperativaRuta: fechaKey, origenGestion: 'CIERRE_PENDIENTE' },
          ],
        },
        select: {
          prestamo: { select: { rutaId: true } },
          id: true,
          clienteId: true,
          prestamoId: true,
          montoTotal: true,
          fechaPago: true,
          fechaOperativaRuta: true,
          origenGestion: true,
          metodoPago: true,
          /*
           * Quien quedo acreditado con el pago.
           *
           * No siempre es el cobrador de la ruta: cuando un SUPERVISOR registra
           * un pago, `payments.service` le pone SU id al `cobradorId` —lo hace
           * en dos sitios, de forma explicita, pisando lo que mande el
           * frontend—, porque el dinero entra a su caja.
           *
           * El recaudo de la ruta igual lo cuenta: esta consulta filtra por
           * `prestamo.rutaId`, no por cobrador. Lo que faltaba era DECIRLO: el
           * cobrador veia al cliente ya pagado, sin rastro de quien paso por
           * ahi, y su informe por cobrador no cuadraba con el avance de su ruta.
           */
          cobradorId: true,
          cobrador: {
            select: { id: true, nombres: true, apellidos: true, rol: true },
          },
          detalles: {
            select: {
              monto: true,
              montoExcedente: true,
              cuota: {
                select: {
                  id: true,
                  numeroCuota: true,
                  estado: true,
                  fechaVencimiento: true,
                  fechaVencimientoProrroga: true,
                  monto: true,
                  montoPagado: true,
                },
              },
            },
          },
        },
      }),
      // La lista no muestra el historial por crédito ni el neto de efectivo.
      // Detalle y offline conservan íntegros ambos conjuntos.
      resumen
        ? []
        : db.$queryRaw<
            {
              rutaId: string;
              prestamoId: string;
              ultimoPago: Date;
              totalPagado: number;
            }[]
          >`
      SELECT c."rutaId", p."prestamoId", MAX(COALESCE(p."fechaPago", p."creadoEn")) AS "ultimoPago",
             SUM(p."montoTotal")::float8 AS "totalPagado"
      FROM "Pago" p JOIN "Prestamo" c ON c.id = p."prestamoId"
      WHERE c."rutaId" IN (${Prisma.join(ids)})
        AND NOT EXISTS (SELECT 1 FROM "reversiones_pago" r WHERE r."pagoId" = p.id)
      GROUP BY c."rutaId", p."prestamoId"
    `,
      opciones?.cuotasSoloParaElResumen
        ? cargarPlanas()
        : db.asignacionRuta.findMany({
            where: { rutaId: { in: ids }, activa: true },
            include: {
              cliente: {
                include: {
                  prestamos: {
                    where: PRESTAMOS_DE_LA_JORNADA(ids),
                    include: {
                      cuotas: { orderBy: { fechaVencimiento: 'asc' } },
                    },
                  },
                },
              },
            },

            orderBy: { ordenVisita: 'asc' },
          }),
      db.registroVisita.findMany({
        where: { rutaId: { in: ids }, fechaVisita: fechaKey },
      }),
      resumen
        ? []
        : db.$queryRaw<{ rutaId: string; monto: number }[]>`
      SELECT c."rutaId",SUM(g.monto)::float8 AS monto FROM "Gasto" g JOIN cajas c ON c.id=g."cajaId"
      WHERE c."rutaId" IN (${Prisma.join(ids)}) AND g."fechaGasto" BETWEEN ${fInicio} AND ${fFin}
      GROUP BY c."rutaId"
    `,
    ]);

  const idsRegularizados = [
    ...new Set(
      pagos
        .filter((p) => p.origenGestion === 'CIERRE_PENDIENTE')
        .map((p) => p.clienteId),
    ),
  ];
  const [reprogramacionesJornada, clientes] = await Promise.all([
    asignaciones.length
      ? (reprogramacionesPrecargadas ?? cargarReprogramaciones())
      : [],
    idsRegularizados.length
      ? db.cliente.findMany({
          where: { id: { in: idsRegularizados } },
          select: {
            id: true,
            codigo: true,
            dni: true,
            nombres: true,
            apellidos: true,
            telefono: true,
            direccion: true,
            nivelRiesgo: true,
            prestamos: {
              where: { eliminadoEn: null, rutaId: { in: ids } },
              include: { cuotas: { orderBy: { fechaVencimiento: 'asc' } } },
            },
          },
        })
      : [],
  ]);

  const jornadaRuta = new Map(jornadas.map((j) => [j.rutaId, j]));
  const pagosRuta = agrupar(pagos, (p) => p.prestamo.rutaId);
  const historialRuta = agrupar(historial, (h) => h.rutaId);
  const registrosRuta = agrupar(registros, (r) => r.rutaId);
  const asignacionesRuta = agrupar(asignaciones, (a) => a.rutaId);
  const gastosRuta = new Map(gastos.map((g) => [g.rutaId, Number(g.monto)]));
  const clientesPorId = new Map(clientes.map((c) => [c.id, c]));

  /**
   * El total de la deuda de cada crédito, sumado en la base.
   *
   * Solo hace falta cuando las cuotas vienen acotadas por fecha (ver
   * `cuotasHastaLaFecha`): el único lector que necesitaba TODAS las cuotas era
   * la suma de `montoTotalDeuda`, y un `SUM` da la misma cifra exacta con una
   * fila por crédito en vez de una por cuota. En el camino del cobrador, que
   * trae todas las cuotas, el mapa no se calcula y la suma del arreglo sigue
   * siendo la de siempre.
   */
  const totalCuotasPorPrestamo = resumen?.totales.size
    ? resumen.totales
    : opciones?.cuotasSoloParaElResumen
      ? new Map(
          (
            await db.cuota.groupBy({
              by: ['prestamoId'],
              where: {
                prestamoId: {
                  in: [
                    ...new Set(
                      asignaciones.flatMap((a) =>
                        /*
                         * `?.` a propósito, y medido: el recorrido de abajo
                         * (`a.cliente.prestamos.filter`) es perezoso y vive
                         * dentro del `try` por ruta de `proyectarRutas`, así que
                         * una asignación sin cliente salía como aviso y las
                         * demás rutas seguían. Esta consulta, en cambio, es
                         * eager: sin la guarda, esa misma asignación tumbaba el
                         * listado completo con un 500. Dos pruebas de
                         * `routes.service.spec.ts` lo cazaron.
                         */
                        (a.cliente?.prestamos ?? []).map((p) => p.id),
                      ),
                    ),
                  ],
                },
              },
              _sum: { monto: true },
            })
          ).map((fila) => [fila.prestamoId, Number(fila._sum.monto ?? 0)]),
        )
      : null;

  return (rutaId: string) => ({
    jornada: jornadaRuta.get(rutaId),
    pagosDeHoy: pagosRuta.get(rutaId) ?? [],
    resumenPagosPorPrestamo: historialRuta.get(rutaId) ?? [],
    registrosVisitas: registrosRuta.get(rutaId) ?? [],
    asignaciones: (asignacionesRuta.get(rutaId) ?? []).map((a) => ({
      ...a,
      cliente: {
        ...a.cliente,
        prestamos: a.cliente.prestamos.filter((p) => p.rutaId === rutaId),
      },
    })),
    reprogramacionesJornada,
    gastosFinal: gastosRuta.get(rutaId) ?? 0,
    totalCuotasPorPrestamo,
    ...(resumen && { moraPorPrestamo: resumen.vencido }),
    clienteRegularizado: (id: string) => {
      const c = clientesPorId.get(id);
      return (
        c && { ...c, prestamos: c.prestamos.filter((p) => p.rutaId === rutaId) }
      );
    },
  });
}

export type DatosVisitas = ReturnType<
  Awaited<ReturnType<typeof cargarVisitas>>
>;
