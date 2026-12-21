/**
 * La meta de recaudo de un periodo: definicion canonica, un solo sitio.
 *
 * ## De donde sale la regla
 *
 * No es una preferencia nueva. Es la regla que el proyecto YA tenia decidida
 * para la jornada, en `routes.service.ts` sobre `computeMetaOperativaVisita`:
 *
 *   «Meta del dia de una visita: lo que habia que cobrarle ANTES de cobrar. Es
 *   `pendiente exigible + lo ya recaudado hoy`, no solo el pendiente. Si se
 *   tomara solo el pendiente, cada abono le iria achicando la meta al cobrador
 *   y su efectividad (recaudo / meta) saldria inflada.»
 *
 * Sus cuatro decisiones, leidas de `computePendienteOperativoPrestamo` y
 * `computeCuotaObjetivo` (`proyeccion-visitas.ts`):
 *
 *   1. la base es `monto` MENOS lo pagado;
 *   2. lo cobrado DENTRO del periodo que se mide vuelve a sumarse, porque la
 *      meta es la obligacion de antes de cobrar;
 *   3. la fecha que manda es la EFECTIVA, asi que una prorroga mueve la cuota
 *      de periodo;
 *   4. no se suma interes de mora, y es acumulativa: la mora de periodos
 *      anteriores sigue siendo obligacion de recaudo mientras no se pague.
 *
 * ## Dos propiedades medidas que hay que conocer antes de usarla
 *
 * **No se suman jornadas.** La regla del dia toma UNA cuota por credito (la
 * vencida impaga mas antigua), asi que un credito con una cuota vieja impaga
 * declara la misma meta todos los dias. Medido sobre el caso de cinco cuotas:
 * las 31 jornadas de marzo suman 9.300.000 para una obligacion de 730.000, un
 * factor de 12,7. Por eso la meta del periodo se calcula de una pasada por
 * cuota, aqui, y NO acumulando `metaDelDia`.
 *
 * **No se suman periodos.** Medido sobre el mismo caso: enero 300.000, febrero
 * 300.000, marzo 730.000, abril 670.000, que suman 2.000.000 sobre un nominal
 * de 850.000. No es un defecto: una cuota impaga sigue siendo cobrable en cada
 * periodo, igual que en la regla del dia. Lo que no se puede hacer nunca es
 * sumar metas de periodos para sacar un total.
 *
 * ## Limite de lo comprobado
 *
 * Lo pagado antes del periodo se calcula desde `DetallePago`, que es lo exacto.
 * Cuando una cuota tiene `montoPagado > 0` y ningun detalle, se cae al
 * `fechaPago` de la cuota, que solo guarda UNA fecha y por tanto no sabe partir
 * un abono entre dos periodos. No se pudo medir con que frecuencia pasa:
 * las bases locales estan vacias y la desplegada no se sondea. El sentido del
 * error es el seguro: si faltan detalles, lo pagado antes se subestima y la
 * meta sale mas alta, nunca artificialmente mas baja.
 */

import { Prisma } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';

type FechaColumna = Date | string | null;
type MontoColumna = Prisma.Decimal | number | string | null;

/**
 * Lo unico que la regla le lee a una cuota. No es el modelo de Prisma: se
 * declaran los seis campos que se usan para que la funcion sea pura y se pueda
 * ejercitar sin base de datos.
 */
export interface CuotaParaMetaRecaudo {
  estado?: string | null;
  fechaVencimiento?: FechaColumna;
  fechaVencimientoProrroga?: FechaColumna;
  monto?: MontoColumna;
  montoPagado?: MontoColumna;
  fechaPago?: FechaColumna;
  /**
   * Cuando el credito se cargo desde cartera vieja, si fue asi.
   *
   * Las cuotas importadas no tienen `DetallePago` ni fecha de pago: el Excel
   * trae un total abonado y no el dia de cada cobro. Pero si sabemos algo
   * cierto y respaldado por la fuente: ese dinero entro ANTES de que el
   * sistema existiera. Esta fecha es la del traslado, y es el respaldo que
   * sustituye a la fecha de vencimiento que antes se estampaba como si fuera
   * la del cobro.
   */
  cargaHistoricaEn?: FechaColumna;
  /**
   * Lo aplicado a esta cuota, pago a pago, desde `DetallePago`.
   *
   * Se piden las aplicaciones con su fecha, y no un total ya recortado al
   * periodo, por una razon medida: un total «pagado antes del periodo» solo
   * vale para EL periodo con el que se calculo, y reutilizar esa cifra en otro
   * periodo da una meta falsa. Con las fechas, la funcion es independiente del
   * periodo y la misma cuota se puede medir en marzo y en abril.
   *
   * Vacio o ausente significa que no hay detalles, y entonces se cae al
   * respaldo por `fechaPago`.
   */
  aplicaciones?: ReadonlyArray<{
    fecha?: FechaColumna;
    monto?: MontoColumna;
  }> | null;
}

/** El periodo, en claves de dia de Bogota (`YYYY-MM-DD`), ambas inclusive. */
export interface PeriodoDeMeta {
  inicio: string;
  fin: string;
}

const ESTADOS_SIN_OBLIGACION = new Set(['ANULADA', 'ANULADO']);

function numero(valor: MontoColumna | undefined) {
  if (valor == null) return 0;
  const n = Number(valor);
  return Number.isFinite(n) ? n : 0;
}

/**
 * La clave de dia de Bogota de una fecha, venga como Date o ya como clave.
 *
 * Una cadena `YYYY-MM-DD` se devuelve tal cual: convertirla a Date y volver la
 * correria cinco horas, que es el defecto que ya costo una sonda en este
 * proyecto.
 */
export function claveDeDiaBogota(
  valor: FechaColumna | undefined,
): string {
  if (!valor) return '';
  if (typeof valor === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(valor)) return valor;
    const d = new Date(valor);
    return Number.isNaN(d.getTime()) ? '' : getBogotaDayKey(d);
  }
  return Number.isNaN(valor.getTime()) ? '' : getBogotaDayKey(valor);
}

/**
 * La fecha que decide en que periodo cae una cuota.
 *
 * Decision 3: si esta PRORROGADA y tiene fecha de prorroga, manda la prorroga.
 * Es la misma eleccion que `getCuotaFechaEfectivaKeyRuta` hace para la jornada.
 */
export function fechaEfectivaDeCuota(cuota: CuotaParaMetaRecaudo): string {
  const estado = String(cuota?.estado || '').toUpperCase();
  if (estado === 'PRORROGADA' && cuota?.fechaVencimientoProrroga) {
    const prorroga = claveDeDiaBogota(cuota.fechaVencimientoProrroga);
    if (prorroga) return prorroga;
  }
  return claveDeDiaBogota(cuota?.fechaVencimiento);
}

/**
 * Lo que esta cuota aporta a la meta del periodo. Cero si no aporta nada.
 *
 * Se expone aparte de la suma porque es lo que una prueba necesita fijar cuota
 * a cuota, y porque el servicio la usa para explicar una cifra en la auditoria.
 */
export function aporteDeCuotaAMeta(
  cuota: CuotaParaMetaRecaudo,
  periodo: PeriodoDeMeta,
): number {
  const estado = String(cuota?.estado || '').toUpperCase();
  // Cuota sin obligacion: no entra. `EstadoCuota` no tiene ANULADA, asi que
  // para datos que vienen de Prisma esta rama no se cumple nunca; se conserva
  // porque la regla tambien recibe objetos sueltos (offline, importaciones).
  if (ESTADOS_SIN_OBLIGACION.has(estado)) return 0;

  const efectiva = fechaEfectivaDeCuota(cuota);
  // Decision 4: acumulativa hasta el fin, sin piso inferior. Una cuota que
  // vencio antes del periodo y sigue impaga SIGUE siendo obligacion de cobro.
  if (!efectiva || efectiva > periodo.fin) return 0;

  const monto = numero(cuota?.monto);
  const pagadoAntes = pagadoAntesDelPeriodo(cuota, periodo);

  // Decisiones 1 y 2: neto de lo cobrado ANTES, BRUTO de lo cobrado dentro.
  // Eso es lo que impide que registrar un pago encoja la meta del periodo.
  return Math.max(0, monto - pagadoAntes);
}

/**
 * Lo que ya se le habia cobrado a esta cuota ANTES de que empezara el periodo.
 *
 * Primero los detalles, que son exactos y saben partir un abono entre dos
 * periodos. Si no dicen nada, el respaldo es la unica fecha que guarda la
 * cuota, que no sabe partirlo.
 */
export function pagadoAntesDelPeriodo(
  cuota: CuotaParaMetaRecaudo,
  periodo: PeriodoDeMeta,
): number {
  const aplicaciones = Array.isArray(cuota?.aplicaciones)
    ? cuota.aplicaciones
    : [];
  const antesSegunDetalles = aplicaciones.reduce((suma, aplicacion) => {
    const fecha = claveDeDiaBogota(aplicacion?.fecha);
    if (!fecha || fecha >= periodo.inicio) return suma;
    return suma + Math.max(0, numero(aplicacion?.monto));
  }, 0);
  if (antesSegunDetalles > 0) return antesSegunDetalles;

  // Respaldo sin detalles: la unica fecha que tiene la cuota.
  const pagado = numero(cuota?.montoPagado);
  if (pagado <= 0) return 0;
  const fechaPago = claveDeDiaBogota(cuota?.fechaPago);
  if (fechaPago) return fechaPago < periodo.inicio ? pagado : 0;

  /*
   * Cuota importada: no hay detalles ni fecha de cobro, porque el Excel trae
   * un total y no un historial. Lo que la fuente SI respalda es que el dinero
   * entro antes del traslado, asi que si el traslado es anterior al periodo,
   * lo cobrado es anterior al periodo.
   *
   * Sin esto, al dejar de inventar la fecha de pago cada cuota ya cobrada de
   * cartera vieja volveria a entrar entera en la meta del periodo.
   */
  const carga = claveDeDiaBogota(cuota?.cargaHistoricaEn);
  if (carga && carga < periodo.inicio) return pagado;
  return 0;
}

/**
 * La meta de recaudo del periodo: una sola pasada por cuota.
 *
 * Cada cuota aporta como maximo una vez, asi que no hay duplicidad dentro del
 * periodo por muchas jornadas que contenga.
 */
export function computeMetaRecaudoPeriodo(
  cuotas: readonly CuotaParaMetaRecaudo[] | null | undefined,
  periodo: PeriodoDeMeta,
): number {
  if (!Array.isArray(cuotas) || cuotas.length === 0) return 0;
  return cuotas.reduce(
    (suma, cuota) => suma + aporteDeCuotaAMeta(cuota, periodo),
    0,
  );
}

/**
 * Una cuota candidata a la meta, ya cargada con lo que la regla necesita.
 *
 * `rutaId` y `cobradorId` no los usa la regla —son para AGRUPAR el resultado
 * por ruta o por cobrador, que es lo que hacen los reportes— pero viajan en
 * la misma fila para no pedir una segunda consulta.
 */
export interface CuotaCandidataMeta extends CuotaParaMetaRecaudo {
  id: string;
  rutaId: string | null;
  cobradorId: string | null;
}

/**
 * Las cuotas candidatas a la meta del periodo, con sus aplicaciones.
 *
 * EL UNICO sitio que arma esta consulta: la usaban `reports.service` (por
 * ruta) y `dashboard.service` (por cobrador) con el mismo `where`, el mismo
 * `select` y el mismo segundo viaje a `detallePago`. Dos copias es como se
 * separan las formulas sin que nadie lo note.
 *
 * El `where` de cuota es un SUPERCONJUNTO de lo que la regla necesita:
 * `aporteDeCuotaAMeta` decide, no el SQL. En concreto:
 *
 *  - Entran las cuotas que vencen (o tienen prorroga) hasta el fin del
 *    periodo y siguen debiendo —`PENDIENTE`, `PARCIAL`, `VENCIDA`,
 *    `PRORROGADA`— sin piso de antiguedad: la mora anterior sigue siendo
 *    obligacion de recaudo.
 *  - Entra una `PAGADA` solo si su `fechaPago` cae dentro del periodo: es la
 *    regla 4 («lo cobrado dentro se vuelve a sumar»). Una pagada antes
 *    aporta cero y una pagada sin `fechaPago` se trata como cobrada en el
 *    pasado —no se sabe cuando fue—.
 *
 * `filtroPrestamo` es el ambito de cada consumidor (`rutaId IN (...)` en los
 * reportes, el scope del supervisor en el tablero). El `eliminadoEn: null`
 * va dentro porque es de la cuota, no del actor.
 */
export async function cargarCuotasCandidatasMeta(
  prisma: PrismaService,
  args: {
    startDate: Date;
    endDate: Date;
    filtroPrestamo: Prisma.PrestamoWhereInput;
  },
): Promise<CuotaCandidataMeta[]> {
  const cuotas = await prisma.cuota.findMany({
    where: {
      prestamo: {
        eliminadoEn: null,
        ...args.filtroPrestamo,
      },
      AND: [
        {
          OR: [
            { fechaVencimiento: { lte: args.endDate } },
            { fechaVencimientoProrroga: { lte: args.endDate } },
          ],
        },
        {
          OR: [
            {
              estado: {
                in: [
                  'PENDIENTE',
                  'PARCIAL',
                  'VENCIDA',
                  'PRORROGADA',
                ],
              },
            },
            {
              estado: 'PAGADA',
              fechaPago: {
                gte: args.startDate,
                lte: args.endDate,
              },
            },
          ],
        },
      ],
    },
    select: {
      id: true,
      estado: true,
      monto: true,
      montoPagado: true,
      fechaPago: true,
      fechaVencimiento: true,
      fechaVencimientoProrroga: true,
      prestamo: {
        select: {
          rutaId: true,
          cargaHistoricaEn: true,
          ruta: { select: { cobradorId: true } },
        },
      },
    },
  });

  // Lo ya aplicado a estas cuotas ANTES de que empezara el periodo, pago a
  // pago: es lo unico que la regla resta. Se piden solo los detalles
  // anteriores al inicio y solo de las cuotas con algo cobrado —los
  // posteriores aportarian cero y traerlos solo gasta memoria.
  const cuotasConAlgoCobrado = cuotas
    .filter((cuota) => Number(cuota.montoPagado || 0) > 0)
    .map((cuota) => cuota.id);
  const aplicacionesPorCuota = new Map<
    string,
    Array<{ fecha: Date; monto: number }>
  >();
  if (cuotasConAlgoCobrado.length > 0) {
    const detalles = await prisma.detallePago.findMany({
      where: {
        cuotaId: { in: cuotasConAlgoCobrado },
        pago: {
          fechaPago: { lt: args.startDate },
          reversion: null,
        },
      },
      select: {
        cuotaId: true,
        monto: true,
        pago: { select: { fechaPago: true } },
      },
    });
    for (const detalle of detalles) {
      const lista = aplicacionesPorCuota.get(detalle.cuotaId) || [];
      lista.push({
        fecha: detalle.pago.fechaPago,
        monto: Number(detalle.monto || 0),
      });
      aplicacionesPorCuota.set(detalle.cuotaId, lista);
    }
  }

  return cuotas.map((cuota) => ({
    id: cuota.id,
    estado: cuota.estado,
    monto: cuota.monto,
    montoPagado: cuota.montoPagado,
    fechaPago: cuota.fechaPago,
    fechaVencimiento: cuota.fechaVencimiento,
    fechaVencimientoProrroga: cuota.fechaVencimientoProrroga,
    cargaHistoricaEn: cuota.prestamo.cargaHistoricaEn,
    aplicaciones: aplicacionesPorCuota.get(cuota.id) || [],
    rutaId: cuota.prestamo.rutaId,
    cobradorId: cuota.prestamo.ruta?.cobradorId ?? null,
  }));
}

/**
 * La eficiencia de recaudo, en porcentaje, o `null` si no es aplicable.
 *
 * `null` y no `0`: con meta cero no hay nada que dividir, y un «0 %» se lee en
 * pantalla como «no recaudo nada», que es lo contrario de lo que pasa cuando no
 * habia nada que cobrar. Es el mismo contrato que ya vigila
 * `cero-no-miente.test.ts` en el frontend.
 *
 * NO se recorta al 100 %: recaudar por encima de la meta es un hecho del
 * negocio —mora vieja cobrada, pagos anticipados— y taparlo esconde trabajo
 * hecho. Devuelve el valor sin redondear; redondear es de la presentacion.
 */
export function computeEficienciaRecaudo(
  recaudo: number | null | undefined,
  meta: number | null | undefined,
): number | null {
  const m = numero(meta);
  if (m <= 0) return null;
  return (numero(recaudo) / m) * 100;
}

/**
 * Lo que se escribe donde no cabe un `null`: una celda de Excel, una fila de
 * PDF. Mismo texto que `textoDeEficiencia` en
 * `credito-sur_frontend/lib/eficiencia-de-recaudo.ts`, para que la pantalla y
 * la exportacion del mismo reporte no digan cosas distintas. Si se cambia
 * aqui, hay que cambiarlo alli.
 */
export const EFICIENCIA_SIN_META = 'Sin meta';

/** La eficiencia como texto, con un decimal, o «Sin meta» si no aplica. */
export function textoDeEficiencia(valor: number | null | undefined): string {
  if (typeof valor !== 'number' || !Number.isFinite(valor)) {
    return EFICIENCIA_SIN_META;
  }
  const redondeado = Math.round(valor * 10) / 10;
  const escrito = Number.isInteger(redondeado)
    ? String(redondeado)
    : redondeado.toFixed(1).replace('.', ',');
  return `${escrito}%`;
}
