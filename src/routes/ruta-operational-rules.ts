import { Prisma } from '@prisma/client';

import { textoRecortado } from '../common/texto.util';
/**
 * Forma minima que estas reglas necesitan de una cuota y un prestamo.
 *
 * No se usa el tipo de Prisma a secas por dos motivos: aqui llegan tanto filas
 * de la base como proyecciones armadas a mano (con campos calculados como
 * `estadoActual` o `fechaEfectiva`, que no existen en el modelo), y ademas todo
 * se lee de forma defensiva con `?.`. Por eso los campos van opcionales: el
 * tipo describe lo que se lee, no obliga a traerlo todo.
 */
export interface CuotaOperativa {
  id?: string;
  numeroCuota?: number | null;
  estado?: string | null;
  estadoActual?: string | null;
  fechaVencimiento?: Date | string | null;
  fechaEfectiva?: Date | string | null;
  fechaVencimientoProrroga?: Date | string | null;

  // ── Los diez que faltaban ────────────────────────────────────────────────────
  //
  // Aqui habia un `[extra: string]: any`, y ese solo `any` apagaba la comprobacion
  // de TODA lectura de una cuota en la zona de rutas: `cuota.mnotoCuota` compilaba
  // igual de bien que `cuota.montoCuota`. Se quito, y el compilador nombro los diez
  // campos que de verdad se leen —46 lecturas en total— que son estos.
  //
  // El dinero va como `Prisma.Decimal | number` porque llega de las dos formas: como
  // `Decimal` cuando la fila viene de la base y como numero cuando la calcula el
  // servicio. Todas las lecturas pasan por `Number(...)`.
  monto?: Prisma.Decimal | number | null;
  montoCuota?: Prisma.Decimal | number | null;
  montoNominal?: Prisma.Decimal | number | null;
  montoPagado?: Prisma.Decimal | number | null;
  montoMoraAcumulada?: Prisma.Decimal | number | null;
  saldoVencidoAcumulado?: Prisma.Decimal | number | null;
  saldoExigibleEnFechaOperativa?: Prisma.Decimal | number | null;
  /** Contador, no dinero: llega como entero. */
  cuotasVencidas?: number | null;
  /** La marca el propio servicio al armar la cuota objetivo. */
  enProrroga?: boolean;
  /** Los calcula `getAccionesCuotaRuta` para que la pantalla explique el boton. */
  puedePagar?: boolean;
  puedeReprogramar?: boolean;
}

export interface PrestamoOperativo {
  estado?: string | null;
  estadoAprobacion?: string | null;
  estadoEfectoProvisional?: string | null;
  efectoProvisional?: { estado?: string | null } | null;
  efectosProvisionales?: Array<{ estado?: string | null }> | null;
  eliminadoEn?: Date | string | null;
  tipoPrestamo?: string | null;
  tipo?: string | null;
  esContado?: boolean | null;
  cuotas?: CuotaOperativa[] | null;
  // Mismo caso que en `CuotaOperativa`: habia un `[extra: string]: any` y estos son los
  // campos que el compilador pidio al quitarlo. Los tres ultimos los agrega el servicio
  // al armar la jornada, no vienen de la base.
  montoMetaOperativaPendiente?: Prisma.Decimal | number | null;
  /**
   * Lo que falta por cobrar de este credito.
   *
   * Se anade por el mismo motivo que los de arriba: al quitar el
   * `[extra: string]: any` quedaron declarados solo los campos que entonces se
   * leian, y `debeQuitarseVisitaSaldadaSinGestion` necesita este. Va como
   * `Decimal | number` porque llega de las dos formas, igual que los demas.
   */
  saldoPendiente?: Prisma.Decimal | number | null;
  cuotaObjetivo?: CuotaOperativa | null;
  proximaCuota?: CuotaOperativa | null;
  esProvisional?: boolean | null;
  esRevertido?: boolean | null;
}

/** Normaliza a mayusculas sin espacios, tolerando null/undefined. */
export const normalizeUpper = (value: unknown): string =>
  textoRecortado(value).toUpperCase();

/**
 * Estados de cuota que todavia se pueden cobrar en ruta.
 *
 * PRORROGADA sigue siendo cobrable a proposito: la prorroga mueve la fecha, no
 * cancela la obligacion. PAGADA y CONDONADA quedan fuera porque ya no hay nada
 * que cobrar.
 */
const operativeCuotaStates = new Set([
  'PENDIENTE',
  'PARCIAL',
  'VENCIDA',
  'PRORROGADA',
]);

/**
 * Estados de prestamo que lo sacan de la operacion diaria.
 *
 * Van los dos generos de cada uno (ANULADO/ANULADA, CANCELADO/CANCELADA) porque
 * el dato llega de fuentes distintas (base, importaciones, proyecciones armadas
 * a mano) y no siempre con la misma forma.
 *
 * PERDIDA esta aqui aunque el cliente siga debiendo: es cartera castigada, ya
 * no se sale a cobrarla en la ruta. Sigue provisionada al 100% en contabilidad.
 */
const nonOperativePrestamoStates = new Set([
  'PERDIDA',
  'BORRADOR',
  'ANULADO',
  'ANULADA',
  'CANCELADO',
  'CANCELADA',
  'REVERSADO',
  'REVERTIDO',
]);

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * El formateador de la clave de dia, UNA vez para todo el proceso.
 *
 * ── Lo que costaba construirlo en cada llamada ────────────────────────────
 *
 * `toBogotaDayKey` lo construia dentro, y se llama desde el comparador de un
 * `sort` sobre las cuotas de cada credito. Medido con 100.000 llamadas:
 *
 *     construido en cada llamada    7.176 ms    RSS +1.569 MB   heap +20 MB
 *     reutilizado                     105 ms    RSS     +0 MB   heap  +5 MB
 *
 * 68 veces mas lento, y la memoria es NATIVA (de ICU): no esta en el heap de
 * JS, asi que no la recoge el GC ni la ve `heapUsed`. De ahi venia el OOM de
 * `GET /routes` -1.050 MB por ruta, con el heap quieto en 200- y buena parte
 * de sus cuatro segundos. `--max-old-space-size` no podia arreglarlo porque el
 * heap nunca fue el problema.
 *
 * El mismo aviso esta escrito en `src/utils/date-utils.ts`, donde ya se
 * centralizo por este motivo; esta copia se quedo fuera porque la centinela
 * `fechas-sin-formateador-por-llamada.spec.ts` solo miraba `src/utils/`.
 */
const FMT_CLAVE_DIA_BOGOTA = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Bogota',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Convierte cualquier fecha a la clave `YYYY-MM-DD` del dia en Bogota.
 *
 * Toda la operacion se compara por clave de dia y no por `Date`: el servidor
 * corre en UTC, asi que una cuota que vence el 5 a las 19:00 en Colombia ya es
 * dia 6 en UTC y se saldria del dia de ruta equivocadamente.
 *
 * Una cadena que ya viene en formato de clave se devuelve intacta, sin pasarla
 * por `new Date`, para no volver a interpretarle zona horaria.
 *
 * Una fecha ausente o invalida devuelve `9999-12-31` en vez de lanzar: el
 * centinela ordena al final y nunca entra en un dia operativo, que es justo lo
 * que se quiere de una cuota sin fecha.
 */
const toBogotaDayKey = (value: unknown): string => {
  if (!value) return '9999-12-31';

  if (typeof value === 'string') {
    const raw = value.trim();

    if (DATE_KEY_RE.test(raw)) {
      return raw;
    }
  }

  // `new Date()` solo acepta texto, numero o Date; con otra cosa daba "Invalid Date" y
  // se caia al centinela de abajo igual, asi que descartarlo aqui no cambia nada y evita
  // castear el `unknown`.
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    !(value instanceof Date)
  ) {
    return '9999-12-31';
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return '9999-12-31';
  }

  return FMT_CLAVE_DIA_BOGOTA.format(date);
};

/**
 * Igual que `toBogotaDayKey`, pero el centinela se vuelve cadena vacia: aqui una
 * fecha invalida debe invalidar la consulta, no colarse como una fecha lejana.
 */
const normalizeFechaOperativaKey = (value: unknown): string => {
  const key = toBogotaDayKey(value);
  return key === '9999-12-31' ? '' : key;
};

/**
 * Fecha por la que una cuota se ordena y se compara en la ruta.
 *
 * Una cuota puede tener hasta tres fechas y no todas mandan igual:
 *  - Si esta PRORROGADA, manda la fecha de prorroga. Es el punto del negocio:
 *    prorrogar corre el cobro, y si aqui se siguiera mirando el vencimiento
 *    original la cuota volveria a salir en la ruta el mismo dia.
 *  - Si no, se toma la primera que exista entre `fechaEfectiva`, la prorroga y
 *    el vencimiento original.
 */
export const getCuotaFechaEfectivaKeyRuta = (
  cuota: CuotaOperativa | null | undefined,
): string => {
  const estado = normalizeUpper(cuota?.estadoActual || cuota?.estado);

  const raw =
    estado === 'PRORROGADA' && cuota?.fechaVencimientoProrroga
      ? cuota.fechaVencimientoProrroga
      : cuota?.fechaEfectiva ||
        cuota?.fechaVencimientoProrroga ||
        cuota?.fechaVencimiento;

  return toBogotaDayKey(raw);
};

/**
 * Resuelve en que punto de la revision esta un prestamo.
 *
 * Un prestamo creado por un cobrador o supervisor surte efecto de inmediato
 * (sale la plata, se crean las cuotas) pero queda PENDIENTE de aprobacion. Ese
 * estado intermedio es el "efecto provisional":
 *  - `esProvisional`: ya opera, pero todavia lo tienen que aprobar.
 *  - `esRevertido`: lo rechazaron y sus movimientos ya se deshicieron. Deja de
 *    existir para la operacion.
 *
 * El estado llega por varios caminos segun quien arme el objeto
 * (`estadoEfectoProvisional`, `efectoProvisional.estado`, el primero de
 * `efectosProvisionales`, o las banderas `esProvisional`/`esRevertido`), asi que
 * se leen todos. `esRevertido` se evalua primero porque manda sobre lo demas: un
 * prestamo revertido no es provisional, esta muerto.
 */
export const getEstadoRevisionOperacion = (
  prestamo: PrestamoOperativo | null | undefined,
) => {
  const estadoAprobacion = normalizeUpper(prestamo?.estadoAprobacion);

  const estadoEfectoProvisional = normalizeUpper(
    prestamo?.estadoEfectoProvisional ||
      prestamo?.efectoProvisional?.estado ||
      prestamo?.efectosProvisionales?.[0]?.estado,
  );

  const estado = normalizeUpper(prestamo?.estado);

  const esRevertido =
    estadoEfectoProvisional === 'REVERTIDO' ||
    estadoEfectoProvisional === 'REVERSA_FALLIDA' ||
    Boolean(prestamo?.esRevertido);

  const esProvisional =
    !esRevertido &&
    (estadoAprobacion === 'PENDIENTE' ||
      estado === 'PENDIENTE_APROBACION' ||
      estadoEfectoProvisional === 'PENDIENTE_REVISION' ||
      Boolean(prestamo?.esProvisional));

  return {
    estadoAprobacion: estadoAprobacion || null,
    estadoEfectoProvisional: estadoEfectoProvisional || null,
    esProvisional,
    esRevertido,
    etiquetaRevision: esRevertido
      ? 'Revertido'
      : esProvisional
        ? 'Pendiente de revisión'
        : null,
  };
};

/**
 * Si un prestamo debe aparecer en la operacion de ruta.
 *
 * Quedan fuera, por orden: los borrados, los rechazados, los que estan en un
 * estado no operativo (ver `nonOperativePrestamoStates`), los revertidos tras un
 * rechazo, y las ventas de contado.
 *
 * Las ventas de contado se excluyen porque no generan cobro: se pagaron enteras
 * al momento. Si entraran, inflarian la meta del cobrador con plata que nadie
 * tiene que ir a recoger.
 *
 * Notar que un prestamo provisional SI es operativo: ya surtio efecto y hay que
 * cobrarlo aunque la aprobacion siga pendiente.
 */
export const isPrestamoOperativoRuta = (
  prestamo: PrestamoOperativo | null | undefined,
): boolean => {
  if (!prestamo) return false;
  if (prestamo.eliminadoEn) return false;

  const estado = normalizeUpper(prestamo.estado);
  const estadoAprobacion = normalizeUpper(prestamo.estadoAprobacion);
  const tipoPrestamo = normalizeUpper(prestamo.tipoPrestamo || prestamo.tipo);

  if (estadoAprobacion === 'RECHAZADO') return false;
  if (nonOperativePrestamoStates.has(estado)) return false;
  if (getEstadoRevisionOperacion(prestamo).esRevertido) return false;
  if (prestamo.esContado || tipoPrestamo === 'VENTA_CONTADO') return false;

  return true;
};

/**
 * Si una cuota entra en la jornada de un dia dado.
 *
 * La comparacion es `fechaCuota <= fechaOperativa`, no `===`: la ruta de hoy
 * arrastra lo que vencio antes y sigue sin pagarse. Con igualdad estricta, una
 * cuota atrasada desapareceria de la ruta al dia siguiente de vencer, que es
 * justo cuando hay que ir a cobrarla.
 */
export const isCuotaOperativaParaFechaRuta = (
  cuota: CuotaOperativa | null | undefined,
  fechaOperativaKey: string,
): boolean => {
  const fechaOperativa = normalizeFechaOperativaKey(fechaOperativaKey);

  if (!cuota || !fechaOperativa) return false;

  const fechaKey = claveCuotaActiva(cuota);

  return Boolean(fechaKey && fechaKey <= fechaOperativa);
};

function claveCuotaActiva(cuota: CuotaOperativa): string {
  const estado = normalizeUpper(cuota.estadoActual || cuota.estado);
  return operativeCuotaStates.has(estado) ? getCuotaFechaEfectivaKeyRuta(cuota) : '';
}

/**
 * La cuota que toca cobrar de un prestamo en un dia dado.
 *
 * Se toma la cuota con la fecha efectiva más antigua que siga siendo cobrable a
 * esa fecha, es decir la mas atrasada. El cobro va siempre de la mas vieja a la
 * mas nueva; dejar atras una cuota vencida para cobrar la de hoy descuadraria el
 * orden de imputacion del pago.
 *
 * La pasada conserva el orden de entrada cuando dos fechas empatan.
 */
export const resolveCuotaObjetivoOperativa = (
  prestamo: PrestamoOperativo | null | undefined,
  fechaOperativaKey: string,
  // El retorno se declara a proposito. Sin declararlo, TypeScript inferia la
  // union de las dos formas por las que puede salir —la cuota tal como la trae
  // `prestamo.cuotas`, ya tipada por Prisma, y `null`— y en el consumidor esa
  // union impedia leer los campos de `CuotaOperativa`, que es justamente lo que
  // este modulo dice que son estas cuotas. Quien llame recibe la forma laxa, que
  // es la que estas reglas manejan.
): CuotaOperativa | null => {
  const fechaOperativa = normalizeFechaOperativaKey(fechaOperativaKey);

  if (!isPrestamoOperativoRuta(prestamo) || !fechaOperativa) return null;

  const cuotas = Array.isArray(prestamo?.cuotas) ? prestamo.cuotas : [];

  if (cuotas.length === 0) {
    return null;
  }

  /*
   * ── Una pasada, y la clave una vez por cuota ───────────────────────────
   *
   * Antes esto era `[...cuotas].sort(comparador).find(...)`, con el
   * comparador llamando a `getCuotaFechaEfectivaKeyRuta` en CADA comparación.
   * Medido con 1.600 créditos de 24 cuotas: 75.200 llamadas a la clave de
   * fecha donde el mínimo necesario son 38.400. Justo el doble, y no más
   * porque V8 usa TimSort y las cuotas llegan casi ordenadas: con un juego
   * desordenado de verdad la cuenta sube.
   *
   * Lo que se busca es la cuota que cumple la regla con la clave más pequeña,
   * así que no hace falta ordenar nada: una pasada quedándose con el mínimo
   * basta. Y de paso desaparece la copia del array —1.600 copias por ruta—.
   *
   * El empate se resuelve igual que antes: `sort` es estable en V8, así que
   * entre dos cuotas con la misma clave ganaba la de índice menor. El `<`
   * estricto de aquí hace exactamente eso.
   */
  /*
   * Dos niveles, en una sola pasada:
   *
   *  1. La cuota cobrable más antigua que TODAVÍA NO tiene abonos: es la
   *     «cuota del periodo» que el cobrador sale a pedir completa, igual
   *     que en la tarjeta física — una cuota a la que el cliente ya dio un
   *     abono no se vuelve a ofrecer como cuota; su remanente queda como
   *     deuda dentro del saldo y lo absorbe la cascada del siguiente pago.
   *  2. Si todas las cobrables ya tienen abonos, la más antigua de todas:
   *     es la única deuda que queda por ofrecer.
   *
   * El empate se resuelve como antes: gana la de índice menor.
   */
  let elegida: CuotaOperativa | null = null;
  let claveElegida = '';
  let elegidaConAbono: CuotaOperativa | null = null;
  let claveConAbono = '';

  for (const cuota of cuotas) {
    const clave = claveCuotaActiva(cuota);
    if (!clave || clave > fechaOperativa) continue;
    const tieneAbono = Number(cuota.montoPagado ?? 0) > 0;
    if (tieneAbono) {
      if (elegidaConAbono === null || clave < claveConAbono) {
        elegidaConAbono = cuota;
        claveConAbono = clave;
      }
      continue;
    }
    if (elegida === null || clave < claveElegida) {
      elegida = cuota;
      claveElegida = clave;
    }
  }

  return elegida ?? elegidaConAbono;
};

/**
 * Version de `isCuotaOperativaParaFechaRuta` para los objetos de visita, que
 * llegan con formas distintas segun la pantalla.
 *
 * La cuota puede venir ya resuelta (`cuota`, `cuotaObjetivo`, `proximaCuota`) o
 * no venir: en ese ultimo caso se calcula con `resolveCuotaObjetivoOperativa`.
 * El prestamo puede venir anidado o ser el objeto mismo.
 *
 * El orden en que se buscan importa: primero lo que la pantalla ya decidio, y
 * solo al final el calculo, para no contradecir a quien ya eligio la cuota.
 */
export const isObligacionOperativaRuta = (
  // Los tres tipos ya existen en este archivo: se reutilizan en vez de `any`. La
  // obligacion puede venir envuelta (con el prestamo dentro) o ser el prestamo mismo, y
  // de ahi el `?? obligacion` de la linea siguiente.
  obligacion: PrestamoOperativo & {
    prestamo?: PrestamoOperativo | null;
    cuota?: CuotaOperativa | null;
    cuotaObjetivo?: CuotaOperativa | null;
  },
  fechaOperativaKey: string,
): boolean => {
  const fechaOperativa = normalizeFechaOperativaKey(fechaOperativaKey);
  const prestamo = obligacion?.prestamo ?? obligacion;

  if (!isPrestamoOperativoRuta(prestamo) || !fechaOperativa) {
    return false;
  }

  const cuota =
    obligacion?.cuota ??
    obligacion?.cuotaObjetivo ??
    prestamo?.cuotaObjetivo ??
    prestamo?.proximaCuota ??
    resolveCuotaObjetivoOperativa(prestamo, fechaOperativa);

  return isCuotaOperativaParaFechaRuta(cuota, fechaOperativa);
};

/**
 * Si una visita hay que QUITAR de la ruta del día.
 *
 * ── Qué decide ──────────────────────────────────────────────────────────────
 *
 * Se quita cuando se dan las dos cosas a la vez: todos los créditos del
 * cliente están pagados y sin saldo, y no hubo ninguna gestión real hoy. O
 * sea, un cliente que ya no debe nada y al que nadie visitó.
 *
 * Si se quedara, sumaría a la meta de la ruta un cobro que no existe, y el
 * cobrador vería un cliente al que no tiene nada que ir a cobrar.
 *
 * ── Las dos condiciones, por separado ───────────────────────────────────────
 *
 * **Saldado** es las dos cosas, no una: `estado === 'PAGADO'` en TODOS sus
 * créditos y la suma de saldos pendientes en cero o menos. Con solo el estado
 * no basta —un crédito marcado como pagado con saldo residual sigue
 * debiendo—, y con solo el saldo tampoco —un saldo en cero mientras el estado
 * sigue activo es un crédito a punto de cerrarse, no uno cerrado—.
 *
 * **Sin gestión** significa que el estado de gestión del cierre es
 * `PENDIENTE`. Si hubo un pago, una visita ausente o una reprogramación, la
 * visita SE QUEDA aunque esté saldada: el cobrador fue, y eso tiene que
 * aparecer en la jornada.
 *
 * ── De dónde sale ───────────────────────────────────────────────────────────
 *
 * Estaba escrita dentro de `getDailyVisits`, un método de 1.326 líneas, así
 * que solo se podía probar montando la jornada entera con Prisma simulado. Es
 * una regla de dinero de siete líneas; aquí se prueba sola.
 *
 * El estado de gestión se pasa como argumento en vez de calcularse aquí
 * porque lo resuelve el servicio con datos que esta regla no tiene —los
 * registros de visita y las reprogramaciones de la jornada—.
 */
export const debeQuitarseVisitaSaldadaSinGestion = (
  visita: { prestamos?: PrestamoOperativo[] | null } | null | undefined,
  estadoGestion: string | null | undefined,
): boolean => {
  const prestamos = visita?.prestamos ?? [];

  // Sin créditos no hay nada que decidir: no se quita. Una visita sin créditos
  // es un dato incoherente, y quitarla en silencio lo esconderia.
  if (prestamos.length === 0) return false;

  const todosPagados = prestamos.every(
    (p) => normalizeUpper(p?.estado) === 'PAGADO',
  );
  if (!todosPagados) return false;

  const saldoTotal = prestamos.reduce(
    (suma, p) => suma + Number(p?.saldoPendiente ?? 0),
    0,
  );
  if (saldoTotal > 0) return false;

  return normalizeUpper(estadoGestion) === 'PENDIENTE';
};
