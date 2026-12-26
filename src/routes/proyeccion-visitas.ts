/**
 * La proyeccion de la jornada del cobrador.
 *
 * Esto vivia dentro de `routes.service.ts`: `proyectarVisitas` con 1.165 lineas
 * y siete ayudantes, 1.576 en total, casi una cuarta parte de un archivo de
 * 6.745. Lo que lo hace separable esta medido y no es el tamano: **no toca la
 * base de datos ni abre transaccion**. Es una funcion de `(rutaId, fechaKey,
 * datos)` a la jornada, y los datos los carga `cargarVisitas` antes.
 *
 * Por eso sale como funciones y no como un servicio: no tiene dependencias que
 * inyectar. El servicio conserva `proyectarVisitas` como metodo privado que
 * delega aqui, asi que ni sus llamadores ni las pruebas que lo espian notan el
 * cambio.
 *
 * De los siete ayudantes solo se exportan TRES --`resolveEstadoGestionCierrePendiente`,
 * `computePendienteOperativoPrestamo` y `buildObligacionesOperativas`--, que son
 * los que el servicio sigue usando fuera de la proyeccion. Los otros cuatro se
 * contaron primero como compartidos y luego se midio que todos sus usos estaban
 * DENTRO del bloque movido, asi que se quedan privados del modulo.
 *
 * La salida esta caracterizada en `la-proyeccion-de-la-jornada-sale-igual.spec.ts`,
 * con las once cifras que mueven dinero en claro y una huella del resto.
 */

import { Prisma } from '@prisma/client';

import {
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';
import {
  getCuotaFechaEfectivaKeyRuta,
  getEstadoRevisionOperacion,
  isPrestamoOperativoRuta,
  resolveCuotaObjetivoOperativa,
  isObligacionOperativaRuta,
  normalizeUpper,
  debeQuitarseVisitaSaldadaSinGestion,
  type CuotaOperativa,
  type PrestamoOperativo,
} from './ruta-operational-rules';
import { type DatosVisitas } from './datos-visitas';
import { objetoDeJson, textoDeJson } from '../common/json.util';
import { computeEficienciaRecaudo } from '../reports/meta-recaudo';
import { ORIGEN_OFICINA } from '../payments/origen-de-gestion';

/**
 * Un credito dentro de una visita del dia.
 *
 * No es el credito de Prisma: los tres bloques que arman las visitas parten del
 * credito y le agregan dos campos calculados (`estadoGestion` y
 * `montoMetaOperativaPendiente`) mas la cuota objetivo ya resuelta. Se declaran
 * solo los campos que alguien lee —contados: once—, no el credito entero, porque
 * el resto llega por el spread y nadie lo consulta aqui.
 */
export interface PrestamoDeVisita {
  id: string;
  numeroPrestamo: string;
  tipoPrestamo?: string;
  estado: string;
  monto: Prisma.Decimal | number;
  saldoPendiente: Prisma.Decimal | number;
  cantidadCuotas: number;
  frecuenciaPago: string;
  cuotas?: Array<{ monto: Prisma.Decimal | number }>;
  estadoGestion?: string | null;
  montoMetaOperativaPendiente?: number;
  cuotaObjetivo?: CuotaOperativaONula;
  // Lo que agregan las pasadas posteriores y lee `buildObligacionesOperativas`:
  // el estado de aprobacion y de efecto provisional, la etiqueta de revision, y
  // la gestion y el recaudo por credito.
  estadoAprobacion?: string | null;
  estadoEfectoProvisional?: string | null;
  esProvisional?: boolean;
  esRevertido?: boolean;
  etiquetaRevision?: string | null;
  estadoVisita?: string | null;
  notasVisita?: string | null;
  recaudadoDelDia?: number;
  recaudadoHoy?: number;
  proximaCuota?: CuotaOperativaONula;
}

/**
 * Una visita del dia, tal como la arma `getDailyVisits`.
 *
 * Antes esto era `any[]` y no habia en ningun sitio una descripcion de lo que la
 * ruta devuelve, aunque lo arman tres `push` distintos y luego dos pasadas lo
 * mutan. Las ocho primeras claves las ponen los tres; las cinco marcadas como
 * opcionales solo las ponen los dos bloques sinteticos (el de reprogramaciones y
 * el de cierre pendiente) y la pasada que reparte lo recaudado.
 *
 * La cuota objetivo va como `CuotaOperativa` y no con una forma propia: es el tipo
 * que las reglas de ruta ya declararon para estas cuotas, que llegan con formas
 * distintas segun la pantalla.
 */
export interface VisitaDelDia {
  asignacionId: string | null;
  ordenVisita: number;
  cliente: {
    id: string;
    codigo: string | null;
    dni: string | null;
    nombres: string;
    apellidos: string;
    telefono: string | null;
    direccion: string | null;
    nivelRiesgo: string;
    prestamosActivos: number;
  };
  prestamos: PrestamoDeVisita[];
  cuotaObjetivo: CuotaOperativaONula;
  prestamoObjetivoId: string | null;
  cuotaObjetivoId: string | null;
  /** Deprecado: se mantiene por compatibilidad temporal. */
  cuotaObjetivoPrestamoId: string | null;
  registroSintetico?: boolean;
  origenGestion?: string;
  recaudadoDelDia?: number;
  estadoVisita?: string | null;
  notasVisita?: string | null;
  /**
   * NADIE escribe este campo en la visita: `estadoGestion` se pone en los
   * CREDITOS de dentro, y `getDailyVisits` devuelve las visitas tal cual. El
   * estado de la visita esta en `estadoVisita`, que si se rellena.
   *
   * Se conserva declarado porque queda una lectura, en
   * `resolveEstadoGestionPrestamo`, escrita como
   * `visita?.estadoVisita || visita?.estadoGestion`: el respaldo no entra nunca,
   * pero el orden ya era el correcto.
   *
   * `notificaciones.gateway` leia solo este campo para contar ausentes y
   * faltantes, y por eso los ausentes salian siempre en 0. Ya lee `estadoVisita`.
   */
  estadoGestion?: string | null;
  /**
   * Nadie lo escribe. Los consumidores lo leen como respaldo de `cliente.id`
   * (`v.cliente?.id || v.clienteId`), y ese respaldo no entra nunca. Se declara
   * para que el tipo lo diga en vez de esconderlo.
   */
  clienteId?: string;
}


/**
 * La cuota objetivo ya normalizada para la vista: importes como número y
 * fecha efectiva en clave de ruta. La comparten los dos bloques que arman
 * las visitas —el del día y el sintético de cierre pendiente—, que antes
 * repetían las mismas veinte líneas.
 */
const cuotaObjetivoNormalizada = (base: CuotaOperativa) => ({
  ...base,
  montoCuota: Number(base.montoCuota ?? base.monto ?? 0),
  montoNominal: Number(base.montoNominal ?? base.montoCuota ?? base.monto ?? 0),
  montoPagado: Number(base.montoPagado ?? 0),
  saldoExigibleEnFechaOperativa: Math.max(
    0,
    Number(
      base.saldoExigibleEnFechaOperativa ??
        Number(base.montoCuota ?? base.monto ?? 0) -
          Number(base.montoPagado ?? 0),
    ),
  ),
  fechaEfectiva: getCuotaFechaEfectivaKeyRuta(base),
});

type PrestamoBaseDeVisita = {
  id: string;
  numeroPrestamo: string;
  tipoPrestamo?: string;
  estado: string;
  monto: Prisma.Decimal | number;
  saldoPendiente: Prisma.Decimal | number;
  frecuenciaPago: string;
  cantidadCuotas: number;
};

/**
 * El crédito dentro de una visita, con la cuota objetivo resuelta y los
 * datos de recaudo del día. `montoTotalCuotas` llega resuelto por el
 * llamador: el bloque del día prefiere el `SUM` de la base cuando las
 * cuotas vienen acotadas, y el sintético siempre suma el arreglo.
 */
const prestamoConCuotaObjetivo = (args: {
  prestamo: PrestamoBaseDeVisita;
  cuotaObjetivoBase: CuotaOperativa;
  estadoRevision: ReturnType<typeof getEstadoRevisionOperacion>;
  recaudadoHoy: number;
  cobradoPor: { id: string; nombre: string; rol: string } | null;
  fechaUltimoPago: number;
  recaudadoTotal: number;
  montoTotalCuotas: number;
  adicionales?: { registroSintetico?: boolean; origenGestion?: string };
}) => {
  const { prestamo, cuotaObjetivoBase, estadoRevision } = args;
  const cuotaObjetivo = cuotaObjetivoNormalizada(cuotaObjetivoBase);
  const proximaCuota = {
    id: cuotaObjetivo.id,
    numeroCuota: cuotaObjetivo.numeroCuota,
    monto: cuotaObjetivo.montoCuota,
    montoNominal: cuotaObjetivo.montoNominal,
    montoPagado: cuotaObjetivo.montoPagado,
    saldoExigibleEnFechaOperativa:
      cuotaObjetivo.saldoExigibleEnFechaOperativa,
    estado: cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado,
    fechaVencimiento: cuotaObjetivo.fechaVencimiento,
    fechaVencimientoProrroga: cuotaObjetivo.fechaVencimientoProrroga,
    fechaEfectiva: cuotaObjetivo.fechaEfectiva,
    enProrroga:
      String(cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado).toUpperCase() ===
      'PRORROGADA',
  };
  return {
    id: prestamo.id,
    numeroPrestamo: prestamo.numeroPrestamo,
    tipoPrestamo: prestamo.tipoPrestamo,
    monto: Number(prestamo.monto),
    saldoPendiente: Number(prestamo.saldoPendiente),
    frecuenciaPago: prestamo.frecuenciaPago,
    cantidadCuotas: prestamo.cantidadCuotas,
    estado: prestamo.estado,
    // Lo cobrado hoy a ESTE crédito y la fecha de su último
    // pago. Son los dos únicos datos por los que la pantalla del
    // cobrador se descargaba el historial completo de pagos: el
    // primero para el recaudo del día y el segundo para ordenar
    // las visitas.
    recaudadoHoy: args.recaudadoHoy,
    // Quien lo cobro, para que la pantalla pueda decirlo cuando no
    // es el cobrador de la ruta.
    cobradoPor: args.cobradoPor,
    fechaUltimoPago: args.fechaUltimoPago,
    recaudadoTotal: args.recaudadoTotal,
    estadoAprobacion: estadoRevision.estadoAprobacion,
    estadoEfectoProvisional: estadoRevision.estadoEfectoProvisional,
    esProvisional: estadoRevision.esProvisional,
    esRevertido: estadoRevision.esRevertido,
    etiquetaRevision: estadoRevision.etiquetaRevision,
    montoMetaOperativaPendiente:
      cuotaObjetivo.saldoExigibleEnFechaOperativa,
    proximaCuota: { ...proximaCuota, montoTotalDeuda: args.montoTotalCuotas },
    ...args.adicionales,
    cuotaObjetivo,
  };
};

export function proyectarVisitas(
  rutaId: string,
  fechaKey: string,
  datos: DatosVisitas,
) {
  const {
    jornada,
    pagosDeHoy,
    resumenPagosPorPrestamo,
    asignaciones,
    registrosVisitas,
    reprogramacionesJornada,
    gastosFinal,
  } = datos;
  const { startDate: fInicio, endDate: fFin } =
    getBogotaStartEndOfDayFromKey(fechaKey);

  const indices = indicesDePagosDelDia(pagosDeHoy, resumenPagosPorPrestamo);
  const { pagosPorCliente } = indices;

  const visitasDelDia = construirVisitasDesdeAsignaciones(
    asignaciones,
    fechaKey,
    datos,
    indices,
  );

  const { visitasMap, visitasMapPorPrestamo } =
    indexarRegistrosVisita(registrosVisitas);

  const reprogramacionPorPrestamo = indexarReprogramacionesJornada(
    reprogramacionesJornada,
    asignaciones,
    fechaKey,
  );

  agregarVisitasReprogramadas(
    visitasDelDia,
    reprogramacionPorPrestamo,
    asignaciones,
    pagosPorCliente,
  );

  // Separar recaudo: contable (pagos reales del día) vs regularizado (pagos de jornadas viejas)
  const recaudo = clasificarRecaudoDelDia(pagosDeHoy, fechaKey, fInicio, fFin);
  const {
    recaudoContable,
    recaudoRegularizado,
    recaudoOperativo,
    pagosOperativos,
    pagosContables,
    pagosRegularizados,
  } = recaudo;

  const { cuotaPagadaPorPrestamo, cuotaPagadaPorCliente } =
    indexarCuotasPagadas(pagosOperativos, fechaKey);

  const recaudoEfectivo = sumarPagosPorMetodo(pagosOperativos, 'EFECTIVO');
  const recaudoTransferencia = sumarPagosPorMetodo(
    pagosOperativos,
    'TRANSFERENCIA',
  );
  const recaudoContableEfectivo = sumarPagosPorMetodo(pagosContables, 'EFECTIVO');
  const recaudoContableTransferencia = sumarPagosPorMetodo(
    pagosContables,
    'TRANSFERENCIA',
  );
  const recaudoRegularizadoEfectivo = sumarPagosPorMetodo(
    pagosRegularizados,
    'EFECTIVO',
  );
  const recaudoRegularizadoTransferencia = sumarPagosPorMetodo(
    pagosRegularizados,
    'TRANSFERENCIA',
  );

  aplicarReprogramacionesAVisitas(visitasDelDia, reprogramacionPorPrestamo);

  // Enriquecer visitas con su recaudo individual del día y su estado de visita (ausente)
  enriquecerVisitasDelDia(visitasDelDia, {
    pagosPorCliente,
    cuotaPagadaPorPrestamo,
    cuotaPagadaPorCliente,
    visitasMap,
    visitasMapPorPrestamo,
    reprogramacionPorPrestamo,
  });

  // Agregar visitas sintéticas para pagos regularizados cuyo cliente no aparece en visitasDelDia
  agregarVisitasCierrePendiente(visitasDelDia, datos, fechaKey, indices);

  // Quitar los saldados sin gestion real: si se quedaran, sumarian a la meta
  // de la ruta un cobro que no existe. La regla esta en
  // `ruta-operational-rules`, donde se puede probar sola; aqui solo se le
  // pasa el estado de gestion, que lo resuelve el servicio con los registros
  // de visita y las reprogramaciones de la jornada.
  const visitasDelDiaFinales = visitasDelDia.filter(
    (v) =>
      !debeQuitarseVisitaSaldadaSinGestion(
        v,
        resolveEstadoGestionCierrePendiente(v),
      ),
  );

  const recaudoFinal = recaudoOperativo;

  const netoEfectivoRuta = Math.max(0, recaudoEfectivo - gastosFinal);

  const obligacionesOperativas =
    buildObligacionesOperativas(visitasDelDiaFinales);

  const totalEsperadoFinal = obligacionesOperativas.reduce(
    (sum: number, item) => sum + Number(item.metaPendiente || 0),
    0,
  );

  // Regla canonica (`src/reports/meta-recaudo.ts`): sin meta no es 100 %.
  // El redondeo a un decimal se conserva, que es otra cosa que el techo.
  const efectividadSinRecortar = computeEficienciaRecaudo(
    recaudoFinal,
    totalEsperadoFinal,
  );
  const efectividad =
    efectividadSinRecortar === null
      ? 0
      : Number(efectividadSinRecortar.toFixed(1));

  const gestionados = obligacionesOperativas.filter((item) => {
    return item.estadoGestion !== 'PENDIENTE';
  }).length;

  const totalObligaciones = obligacionesOperativas.length;

  return {
    fecha: fechaKey, // Clave de fecha Bogotá YYYY-MM-DD
    rutaId,
    totalVisitas: totalObligaciones,
    resumen: {
      recaudo: recaudoOperativo,
      recaudoOperativo,
      recaudoContable,
      recaudoRegularizado,
      recaudoEfectivo,
      recaudoTransferencia,
      recaudoContableEfectivo,
      recaudoContableTransferencia,
      recaudoRegularizadoEfectivo,
      recaudoRegularizadoTransferencia,
      jornadaId: jornada?.id || null,
      jornadaEstado: jornada?.estado || null,
      jornadaCerradaEn: jornada?.cerradaEn || null,
      jornadaRegularizadaEn: jornada?.regularizadaEn || null,
      meta: totalEsperadoFinal,
      gastos: gastosFinal,
      netoEfectivoRuta,
      efectividad,
      visitados: gestionados,
      total: totalObligaciones,
      clientesOperativosHoy: new Set(
        obligacionesOperativas
          .map((item) => item.visita?.cliente?.id || item.visita?.clienteId)
          .filter(Boolean),
      ).size,
    },
    visitas: visitasDelDiaFinales,
    obligaciones: obligacionesOperativas.map((item) => ({
      asignacionId: item.visita.asignacionId,
      ordenVisita: item.visita.ordenVisita,
      cliente: item.visita.cliente,
      prestamo: item.prestamo,
      prestamoId: item.prestamo?.id || null,
      cuotaObjetivo: item.prestamo?.cuotaObjetivo || null,
      montoMoraAcumulada:
        item.prestamo?.cuotaObjetivo?.montoMoraAcumulada ??
        item.prestamo?.cuotaObjetivo?.saldoVencidoAcumulado ??
        0,
      saldoVencidoAcumulado:
        item.prestamo?.cuotaObjetivo?.saldoVencidoAcumulado ??
        item.prestamo?.cuotaObjetivo?.montoMoraAcumulada ??
        0,
      cuotasVencidas: item.prestamo?.cuotaObjetivo?.cuotasVencidas ?? 0,
      estadoGestion: item.estadoGestion,
      estadoVisita:
        item.prestamo?.estadoVisita || item.visita?.estadoVisita || null,
      notasVisita:
        item.prestamo?.notasVisita || item.visita?.notasVisita || null,
      recaudadoDelDia: item.recaudado,
      montoMetaOperativaPendiente: item.metaPendiente,
      estadoAprobacion: item.prestamo?.estadoAprobacion || null,
      estadoEfectoProvisional: item.prestamo?.estadoEfectoProvisional || null,
      esProvisional: Boolean(item.prestamo?.esProvisional),
      esRevertido: Boolean(item.prestamo?.esRevertido),
      etiquetaRevision: item.prestamo?.etiquetaRevision || null,
    })),
  };
}

function buildCuotaObjetivoDesdeReprogramacion(
  aprobacion: {
    id?: string;
    estado?: string | null;
    datosSolicitud?: Prisma.JsonValue;
    referenciaId?: string | null;
  } | null,
  prestamoIdFallback?: string | null,
) {
  // `objetoDeJson` y no `|| {}`: con la columna declarada `Prisma.JsonValue`, el `||`
  // dejaba pasar un texto o un numero como si fuera el objeto.
  const datos = objetoDeJson(aprobacion?.datosSolicitud);
  const cuotaId = String(
    textoDeJson(datos.cuotaId) || aprobacion?.referenciaId || '',
  );
  if (!cuotaId) return null;

  // Las tres fechas pasan por `textoDeJson`: vienen de una columna `Json` y solo sirven
  // si son texto. Antes eran `any`, y un objeto ahi hacia `new Date({})` = Invalid Date,
  // que se guardaba como fecha de la cuota sin una queja.
  const fechaOriginal =
    textoDeJson(datos.fechaVencimientoOriginal) ??
    textoDeJson(datos.fechaVencimiento) ??
    null;
  const fechaOriginalKey = fechaOriginal
    ? getBogotaDayKey(new Date(fechaOriginal))
    : null;
  const nuevaFecha = textoDeJson(datos.nuevaFecha) ?? null;

  return {
    id: cuotaId,
    prestamoId:
      String(
        textoDeJson(datos.prestamoId) || prestamoIdFallback || '',
      ).trim() || null,
    numeroCuota: Number(datos.numeroCuota || 0) || null,
    estadoActual: 'REPROGRAMADA',
    fechaVencimiento: fechaOriginal,
    fechaVencimientoProrroga: nuevaFecha,
    fechaEfectiva: fechaOriginalKey,
    nuevaFechaReprogramada: nuevaFecha,
    montoCuota: Number(datos.montoCuota || 0),
    montoPagado: 0,
    saldoCuota: Number(datos.montoCuota || 0),
    saldoExigibleEnFechaOperativa: 0,
    enMoraEnFechaOperativa: false,
    puedePagar: false,
    puedeReprogramar: false,
    esCuotaFuturaEnFechaOperativa: false,
    esCuotaPagadaHistorica: false,
    esCuotaReprogramadaJornada: true,
    aprobacionReprogramacionId: aprobacion?.id || null,
    estadoReprogramacion: aprobacion?.estado || null,
    motivoBloqueoPago:
      'La cuota fue reprogramada desde esta jornada pendiente.',
    motivoBloqueoReprogramacion:
      'La cuota ya tiene una reprogramación registrada para esta jornada.',
  };
}

type CuotaOperativaONula = CuotaOperativa | null;
type MontoONulo = Prisma.Decimal | number | null;

type EstadoGestionProyectada =
  | 'PAGO_REGISTRADO'
  | 'AUSENTE'
  | 'REPROGRAMADO'
  | 'PENDIENTE';

export function resolveEstadoGestionCierrePendiente(
  v: {
    estadoVisita?: string | null;
    recaudadoDelDia?: MontoONulo;
  } | null,
): EstadoGestionProyectada {
  const estadoVisita = String(v?.estadoVisita || '').toLowerCase();
  const recaudado = Number(v?.recaudadoDelDia || 0);

  const esPagadoPorVisita = [
    'pagado',
    'pago',
    'pago_registrado',
    'gestionado',
  ].includes(estadoVisita);

  if (recaudado > 0 || esPagadoPorVisita) {
    return 'PAGO_REGISTRADO';
  }

  if (estadoVisita === 'ausente') {
    return 'AUSENTE';
  }

  if (
    estadoVisita === 'reprogramado' ||
    estadoVisita === 'reprogramada' ||
    estadoVisita === 'reprogramacion' ||
    estadoVisita === 'reprogramación'
  ) {
    return 'REPROGRAMADO';
  }

  return 'PENDIENTE';
}

export function computePendienteOperativoPrestamo(
  prestamo: PrestamoOperativo,
  fechaKey: string,
): number {
  if (!isPrestamoOperativoRuta(prestamo)) return 0;

  const cuotaObjetivo = computeCuotaObjetivo(prestamo, fechaKey);
  if (!cuotaObjetivo) return 0;
  return Math.max(0, Number(cuotaObjetivo.saldoExigibleEnFechaOperativa || 0));
}

export function buildObligacionesOperativas(visitas: VisitaDelDia[]) {
  return visitas.flatMap((visita) => {
    return (visita.prestamos || [])
      .filter((prestamo) => isPrestamoOperativoRuta(prestamo))
      .map((prestamo) => {
        const estadoGestion = resolveEstadoGestionPrestamo(visita, prestamo);

        const metaPendienteRaw = Number(
          prestamo?.montoMetaOperativaPendiente ??
            prestamo?.cuotaObjetivo?.saldoExigibleEnFechaOperativa ??
            prestamo?.proximaCuota?.montoNominal ??
            prestamo?.proximaCuota?.monto ??
            0,
        );

        const prestamosVisita = Array.isArray(visita?.prestamos)
          ? visita.prestamos
          : [];
        const esPrestamoObjetivo =
          String(prestamo?.id || '') ===
            String(visita?.prestamoObjetivoId || '') ||
          prestamosVisita.length === 1;
        const recaudado = Number(
          prestamo?.recaudadoDelDia ||
            prestamo?.recaudadoHoy ||
            (esPrestamoObjetivo ? visita?.recaudadoDelDia : 0) ||
            0,
        );

        // La meta del día es lo que había que cobrar ANTES de cobrar: el saldo
        // que queda más lo ya recaudado hoy. Antes se tomaba solo el saldo, así
        // que cada abono parcial le encogía la meta al cobrador y le inflaba la
        // efectividad (que es recaudo ÷ meta). Con el pago completo no pasaba,
        // porque un caso especial la reponía: la cifra significaba una cosa
        // distinta según cuánto hubiera pagado el cliente.
        const metaBase = metaPendienteRaw + recaudado;

        const metaPendiente =
          estadoGestion === 'PENDIENTE' || recaudado > 0 ? metaBase : 0;

        return {
          visita,
          prestamo,
          estadoGestion,
          metaPendiente,
          recaudado,
        };
      })
      .filter((item) => {
        return (
          item.metaPendiente > 0 ||
          item.recaudado > 0 ||
          item.estadoGestion !== 'PENDIENTE'
        );
      });
  });
}

function resolveEstadoGestionPrestamo(
  visita: {
    estadoVisita?: string | null;
    estadoGestion?: string | null;
    prestamos?: unknown[] | null;
    prestamoObjetivoId?: string | null;
    cuotaObjetivoPrestamoId?: string | null;
    recaudadoDelDia?: MontoONulo;
  } | null,
  prestamo: {
    id?: string;
    estadoGestion?: string | null;
    estadoVisita?: string | null;
    proximaCuota?: CuotaOperativaONula;
    recaudadoDelDia?: MontoONulo;
    recaudadoHoy?: MontoONulo;
  } | null,
): EstadoGestionProyectada {
  const estadoPrestamo = normalizeGestionValue(
    prestamo?.estadoGestion ||
      prestamo?.estadoVisita ||
      prestamo?.proximaCuota?.estado ||
      '',
  );

  const estadoVisita = normalizeGestionValue(
    visita?.estadoVisita || visita?.estadoGestion || '',
  );

  const prestamosVisita = Array.isArray(visita?.prestamos)
    ? visita.prestamos
    : [];

  const esPrestamoObjetivo =
    String(prestamo?.id || '') === String(visita?.prestamoObjetivoId || '') ||
    String(prestamo?.id || '') ===
      String(visita?.cuotaObjetivoPrestamoId || '') ||
    prestamosVisita.length === 1;

  const recaudadoPrestamo = Number(
    prestamo?.recaudadoDelDia ??
      prestamo?.recaudadoHoy ??
      (esPrestamoObjetivo ? visita?.recaudadoDelDia : 0) ??
      0,
  );

  const estadosPago = new Set([
    'pagado',
    'pago',
    'pago_registrado',
    'pago registrado',
    'cobrado',
    'cobranza',
    'gestionado',
  ]);

  if (
    recaudadoPrestamo > 0 ||
    estadosPago.has(estadoPrestamo) ||
    estadosPago.has(estadoVisita)
  ) {
    return 'PAGO_REGISTRADO';
  }

  if (estadoVisita === 'ausente' || estadoPrestamo === 'ausente') {
    return 'AUSENTE';
  }

  const estadosReprogramado = new Set([
    'reprogramado',
    'reprogramada',
    'reprogramacion',
    'reprogramacion de pago',
  ]);

  if (
    estadosReprogramado.has(estadoPrestamo) ||
    estadosReprogramado.has(estadoVisita)
  ) {
    return 'REPROGRAMADO';
  }

  return 'PENDIENTE';
}

function normalizeGestionValue(value: string | null | undefined) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Elige la cuota que representa al prestamo en una jornada y dice que se puede
 * hacer con ella.
 *
 * Prioridad para elegir:
 *  1. La cuota impaga mas antigua que ya vencio a esa fecha: es la que se cobra.
 *  2. Si todas las vencidas estan pagadas, la ultima de ellas ("cuota pagada
 *     historica"): la jornada tiene que poder mostrar que ese dia se pago.
 *  3. Si no hay ninguna vencida, la proxima futura, solo para mostrarla.
 *
 * `saldoExigibleEnFechaOperativa` es 0 para una cuota futura aunque tenga saldo:
 * todavia no se le puede exigir. Eso es lo que evita que una jornada pasada
 * aparezca cobrando cuotas que en ese momento no habian vencido.
 *
 * `montoMoraAcumulada` suma TODAS las cuotas vencidas impagas, no solo la
 * objetivo: es la cartera atrasada que se muestra aparte de la cuota normal.
 *
 * Los `motivoBloqueo*` existen para que la pantalla explique por que el boton de
 * pagar o reprogramar esta deshabilitado, en vez de solo apagarlo.
 */
function computeCuotaObjetivo(prestamo: PrestamoOperativo, fechaKey: string) {
  if (!isPrestamoOperativoRuta(prestamo)) return null;

  if (!prestamo.cuotas || prestamo.cuotas.length === 0) return null;

  const sortedCuotas = [...prestamo.cuotas].sort((a, b) => {
    const ak = getCuotaFechaEfectivaKeyRuta(a);
    const bk = getCuotaFechaEfectivaKeyRuta(b);
    return ak.localeCompare(bk);
  });

  const { cuotaObjetivo, cuotasVencidasPendientes } = elegirCuotaObjetivo(
    sortedCuotas,
    fechaKey,
  );

  if (!cuotaObjetivo) return null;

  return describirCuotaObjetivo(
    cuotaObjetivo,
    cuotasVencidasPendientes,
    fechaKey,
    Number(prestamo.saldoPendiente ?? 0),
  );
}

/**
 * Elige la cuota que representa al crédito y separa las vencidas impagas,
 * que alimentan `montoMoraAcumulada`.
 */
function elegirCuotaObjetivo(
  sortedCuotas: CuotaOperativa[],
  fechaKey: string,
) {
  const cuotasHastaFecha = sortedCuotas.filter((cuota) => {
    return getCuotaFechaEfectivaKeyRuta(cuota) <= fechaKey;
  });

  /*
   * La cuota que se ofrece es la más antigua que todavía NO tiene abonos:
   * una cuota a la que el cliente ya dio un abono no vuelve a aparecer
   * como «la cuota a cobrar» — su remanente queda dentro de la deuda y lo
   * absorbe la cascada del siguiente pago. Si TODAS las vencidas tienen
   * abonos, se ofrece la más antigua de todas (es la única deuda que
   * queda por cobrar).
   */
  const cuotaNoPagadaVencida =
    cuotasHastaFecha.find(
      (cuota) =>
        !CUOTA_ESTADOS_TERMINALES.has(
          String(cuota.estado || '').toUpperCase(),
        ) &&
        Number(cuota.montoPagado ?? 0) === 0,
    ) ??
    cuotasHastaFecha.find((cuota) => {
      return !CUOTA_ESTADOS_TERMINALES.has(
        String(cuota.estado || '').toUpperCase(),
      );
    });

  const cuotaPagadaHistorica = cuotasHastaFecha.at(-1) ?? null;

  const cuotaFutura = sortedCuotas.find((cuota) => {
    return getCuotaFechaEfectivaKeyRuta(cuota) > fechaKey;
  });

  const cuotaObjetivo =
    cuotaNoPagadaVencida || cuotaPagadaHistorica || cuotaFutura || null;

  const cuotasVencidasPendientes = sortedCuotas.filter((cuota) => {
    const estadoCuota = String(cuota?.estado || '').toUpperCase();
    if (CUOTA_ESTADOS_TERMINALES.has(estadoCuota)) {
      return false;
    }

    return getCuotaFechaEfectivaKeyRuta(cuota) <= fechaKey;
  });

  return { cuotaObjetivo, cuotasVencidasPendientes };
}

function describirCuotaObjetivo(
  cuotaObjetivo: CuotaOperativa,
  cuotasVencidasPendientes: CuotaOperativa[],
  fechaKey: string,
  saldoPendienteCredito: number,
) {
  const estado = String(cuotaObjetivo.estado || '').toUpperCase();
  const estadoTerminal = CUOTA_ESTADOS_TERMINALES.has(estado);
  const pagada = CUOTA_ESTADOS_PAGADA.has(estado);
  const anulada = CUOTA_ESTADOS_ANULADA.has(estado);

  const fechaEfectivaKey = getCuotaFechaEfectivaKeyRuta(cuotaObjetivo);
  const esCuotaFuturaEnFechaOperativa = fechaEfectivaKey > fechaKey;
  const esCuotaPagadaHistorica = pagada && fechaEfectivaKey <= fechaKey;

  const montoCuota = Number(cuotaObjetivo.monto || 0);
  const montoPagado = Number(cuotaObjetivo.montoPagado || 0);
  const montoMoraAcumulada = cuotasVencidasPendientes.reduce(
    (sum: number, cuota) =>
      sum +
      Math.max(0, Number(cuota?.monto || 0) - Number(cuota?.montoPagado || 0)),
    0,
  );

  const saldoCuota = estadoTerminal ? 0 : Math.max(0, montoCuota - montoPagado);

  /*
   * Lo que el cobrador sale a cobrar es la CUOTA NORMAL del periodo, no el
   * remanente de una cuota parcial: en la tarjeta física la cuota no se
   * "devuelve" — el cliente abona lo que puede y el siguiente pago sigue
   * avanzando. Pedir el remanente ($90.000 de una cuota de $180.000) haría
   * que la ruta mostrara una cifra que en la calle nadie espera; el dinero
   * se distribuye igual en cascada (lo que sobre de la cuota parcial lo
   * absorbe la siguiente). El tope es el saldo total del crédito: si la
   * parcial es la última deuda, no se puede pedir más de lo que se debe.
   */
  const saldoExigibleEnFechaOperativa =
    estadoTerminal || esCuotaFuturaEnFechaOperativa
      ? 0
      : Math.min(montoCuota, Math.max(0, saldoPendienteCredito));

  const puedePagar = saldoExigibleEnFechaOperativa > 0;
  const puedeReprogramar = !estadoTerminal && !esCuotaFuturaEnFechaOperativa;

  const { pago: motivoBloqueoPago, reprogramacion: motivoBloqueoReprogramacion } =
    motivosBloqueoCuota({
      yaPagada: pagada,
      anulada,
      esFutura: esCuotaFuturaEnFechaOperativa,
      mensajeFuturaPago: 'La cuota encontrada es futura para esta jornada.',
      mensajeFuturaReprogramacion:
        'No se recomienda reprogramar una cuota futura desde una jornada pasada.',
      mensajeSinSaldo:
        saldoCuota <= 0 ? 'La cuota no tiene saldo pendiente.' : null,
    });

  return {
    id: cuotaObjetivo.id,
    numeroCuota: cuotaObjetivo.numeroCuota,
    estadoActual: cuotaObjetivo.estado,
    fechaVencimiento: cuotaObjetivo.fechaVencimiento,
    fechaVencimientoProrroga: cuotaObjetivo.fechaVencimientoProrroga || null,
    fechaEfectiva: fechaEfectivaKey,
    montoCuota,
    montoPagado,
    saldoCuota,
    montoMoraAcumulada,
    saldoVencidoAcumulado: montoMoraAcumulada,
    cuotasVencidas: cuotasVencidasPendientes.length,
    saldoExigibleEnFechaOperativa,
    enMoraEnFechaOperativa: fechaEfectivaKey < fechaKey && !estadoTerminal,
    puedePagar,
    puedeReprogramar,
    esCuotaFuturaEnFechaOperativa,
    esCuotaPagadaHistorica,
    motivoBloqueoPago,
    motivoBloqueoReprogramacion,
  };
}

// ════════════════════════════════════════════════════════════════════════
// Fases de `proyectarVisitas`, extraídas para que cada una tenga un solo
// motivo de cambio. El orden de las llamadas dentro de `proyectarVisitas`
// es el mismo que tenía el cuerpo original: índices → visitas del día →
// reprogramaciones → recaudo → enriquecimiento → sintéticas → respuesta.
// ════════════════════════════════════════════════════════════════════════

type PagoDeLaJornada = DatosVisitas['pagosDeHoy'][number];
type ResumenPagosPorPrestamo =
  DatosVisitas['resumenPagosPorPrestamo'][number];
type ReprogramacionDeJornada =
  DatosVisitas['reprogramacionesJornada'][number];
type RegistroVisitaDeLaJornada = DatosVisitas['registrosVisitas'][number];
type AsignacionDeLaJornada = DatosVisitas['asignaciones'][number];
type ClienteDeLaJornada = AsignacionDeLaJornada['cliente'];
type PrestamoDeLaJornada = NonNullable<
  ClienteDeLaJornada['prestamos']
>[number];
type ClienteCierrePendiente = NonNullable<
  ReturnType<DatosVisitas['clienteRegularizado']>
>;
type PrestamoCierrePendiente = ClienteCierrePendiente['prestamos'][number];
type CuotaReprogramada = NonNullable<
  ReturnType<typeof buildCuotaObjetivoDesdeReprogramacion>
>;
type CuotaObjetivoDePago = NonNullable<
  ReturnType<typeof cuotaObjetivoDesdePago>
>;
type IndicesDeLaJornada = ReturnType<typeof indicesDePagosDelDia>;

const CUOTA_ESTADOS_PAGADA = new Set(['PAGADA', 'PAGADO']);
const CUOTA_ESTADOS_ANULADA = new Set(['ANULADO', 'ANULADA']);
const CUOTA_ESTADOS_TERMINALES = new Set([
  ...CUOTA_ESTADOS_PAGADA,
  ...CUOTA_ESTADOS_ANULADA,
]);

/**
 * Los índices que las distintas fases de la proyección consultan una y otra
 * vez: lo pagado por cliente y por crédito, quién cobró cada crédito y el
 * último pago y total histórico por crédito.
 */
function indicesDePagosDelDia(
  pagosDeHoy: PagoDeLaJornada[],
  resumenPagosPorPrestamo: ResumenPagosPorPrestamo[],
) {
  // Mapear pagos por cliente para asignar a visitas
  const pagosPorCliente: Record<string, number> = {};
  pagosDeHoy.forEach((p) => {
    pagosPorCliente[p.clienteId] =
      (pagosPorCliente[p.clienteId] || 0) + Number(p.montoTotal || 0);
  });

  /**
   * Lo mismo pero por CRÉDITO, que es como lo necesita la pantalla.
   *
   * El agrupado de arriba es por cliente, y la pantalla del cobrador trabaja
   * por obligación: un cliente puede tener dos créditos en la misma ruta y
   * haber pagado solo uno.
   *
   * Por eso el frontend se descargaba el historial COMPLETO de pagos y
   * rehacía esta cuenta en el navegador. Medido al entrar como cobrador con
   * 64.088 pagos en la base: 5.918 KB en 52 peticiones, de las cuales 26 eran
   * `/payments?page=N&limit=200` —`obtenerPagos({ limit: 5000 })` pide al
   * servidor de 200 en 200—. En el teléfono del cobrador, con datos móviles,
   * eso es el historial entero de la financiera cada vez que abre la app.
   *
   * Los pagos de hoy de esta ruta ya estaban cargados aquí (`pagosDeHoy`,
   * con los filtros correctos, incluido el caso del cierre pendiente): esto
   * solo los agrupa de otra forma. No añade ninguna consulta.
   */
  const recaudadoHoyPorPrestamo: Record<string, number> = {};
  pagosDeHoy.forEach((p) => {
    if (!p.prestamoId) return;
    recaudadoHoyPorPrestamo[p.prestamoId] =
      (recaudadoHoyPorPrestamo[p.prestamoId] || 0) + Number(p.montoTotal || 0);
  });

  /**
   * Quien cobro hoy cada credito.
   *
   * Se queda con el ULTIMO pago del dia: si hubo varios, el que cierra la
   * visita es el que se cuenta en pantalla.
   */
  const cobradoPorPorPrestamo: Record<
    string,
    { id: string; nombre: string; rol: string }
  > = {};
  pagosDeHoy.forEach((p) => {
    if (!p.prestamoId) return;

    /*
     * El pago que recibio la oficina.
     *
     * Su `cobradorId` es el cobrador de la RUTA —se fuerza asi para que el
     * recaudo y la meta lo cuenten, que el cliente pago su cuota— de modo
     * que por ese campo no se distingue de un cobro en la calle, y la
     * tarjeta se quedaba muda: el cobrador veia al cliente pagado sin saber
     * que el dinero esta en CAJA-OFICINA y no lo tiene que pedir.
     *
     * `OFICINA` no es el id de ningun usuario: es un centinela para que
     * `cobradoPorOtro` —que compara contra `visita.cobradorId`— se active.
     * El id real de quien registro queda en la `Transaccion`
     * (`creadoPorId`), que es donde se audita.
     */
    if (String(p.origenGestion || '').toUpperCase() === ORIGEN_OFICINA) {
      cobradoPorPorPrestamo[p.prestamoId] = {
        id: ORIGEN_OFICINA,
        nombre: 'la oficina',
        rol: ORIGEN_OFICINA,
      };
      return;
    }

    if (!p.cobrador) return;
    const nombre =
      `${p.cobrador.nombres || ''} ${p.cobrador.apellidos || ''}`.trim();
    if (!nombre) return;
    cobradoPorPorPrestamo[p.prestamoId] = {
      id: p.cobrador.id,
      nombre,
      rol: String(p.cobrador.rol || ''),
    };
  });

  const fechaUltimoPagoPorPrestamo: Record<string, number> = {};
  const totalPagadoPorPrestamo: Record<string, number> = {};
  for (const fila of resumenPagosPorPrestamo) {
    const t = new Date(fila.ultimoPago).getTime();
    if (!Number.isNaN(t)) fechaUltimoPagoPorPrestamo[fila.prestamoId] = t;
    totalPagadoPorPrestamo[fila.prestamoId] = Number(fila.totalPagado || 0);
  }

  return {
    pagosPorCliente,
    recaudadoHoyPorPrestamo,
    cobradoPorPorPrestamo,
    fechaUltimoPagoPorPrestamo,
    totalPagadoPorPrestamo,
  };
}

/**
 * Las visitas del día que salen de las asignaciones de la ruta: una por
 * cliente, con sus créditos operativos y la cuota objetivo de cada uno.
 */
function construirVisitasDesdeAsignaciones(
  asignaciones: AsignacionDeLaJornada[],
  fechaKey: string,
  datos: DatosVisitas,
  indices: IndicesDeLaJornada,
): VisitaDelDia[] {
  const visitasDelDia: VisitaDelDia[] = [];
  const clientesProcesados = new Set<string>();

  for (const asignacion of asignaciones) {
    const cliente = asignacion.cliente;

    // Si el cliente ya fue agregado a la lista de hoy (evitar duplicados por múltiples asignaciones)
    if (clientesProcesados.has(cliente.id)) continue;

    const visita = construirVisitaDesdeAsignacion(
      asignacion,
      fechaKey,
      datos,
      indices,
    );
    if (!visita) continue;

    visitasDelDia.push(visita);
    clientesProcesados.add(cliente.id);
  }

  return visitasDelDia;
}

function construirVisitaDesdeAsignacion(
  asignacion: AsignacionDeLaJornada,
  fechaKey: string,
  datos: DatosVisitas,
  indices: IndicesDeLaJornada,
): VisitaDelDia | null {
  const cliente = asignacion.cliente;

  // Step 0: Check if this client has any payment today
  const tienePagoHoy = Number(indices.pagosPorCliente[cliente.id] || 0) > 0;

  // Step 1: Get prestamos that are operationally valid OR are paid but have a payment today
  const prestamosConPrestamoOperativo = prestamosOperativosDelCliente(
    cliente.prestamos ?? [],
    tienePagoHoy,
  );

  // Step 2: For each prestamo, resolve cuota objetivo and validate obligacion operativa
  const prestamosOperativos = prestamosConPrestamoOperativo
    .map((prestamo) => resolverPrestamoOperativo(prestamo, fechaKey, tienePagoHoy))
    .filter((entrada): entrada is NonNullable<typeof entrada> =>
      Boolean(entrada),
    );

  // Step 3: If no operational prestamos AND no payment today, don't add to visitas
  if (prestamosOperativos.length === 0 && !tienePagoHoy) return null;

  const prestamosConCuotaObjetivo = prestamosOperativos.map(
    ({ prestamo, cuotaObjetivoBase }) => {
      /*
       * El total de la deuda del crédito.
       *
       * Cuando las cuotas vienen acotadas por fecha -el camino del
       * LISTADO, ver `cuotasHastaLaFecha`-, sumar el arreglo daría MENOS
       * de lo que el cliente debe, porque faltan las cuotas futuras. En
       * ese caso la cifra sale del `SUM` de la base, que es exacta. En el
       * camino del cobrador, que trae todas las cuotas, no hay mapa y se
       * suma el arreglo como siempre.
       */
      const montoTotalCuotas =
        datos.totalCuotasPorPrestamo?.get(prestamo.id) ??
        prestamo.cuotas.reduce((sum, c) => sum + Number(c.monto), 0);
      return prestamoConCuotaObjetivo({
        prestamo,
        cuotaObjetivoBase,
        estadoRevision: getEstadoRevisionOperacion(prestamo),
        recaudadoHoy: indices.recaudadoHoyPorPrestamo[prestamo.id] || 0,
        cobradoPor: indices.cobradoPorPorPrestamo[prestamo.id] || null,
        fechaUltimoPago: indices.fechaUltimoPagoPorPrestamo[prestamo.id] || 0,
        recaudadoTotal: indices.totalPagadoPorPrestamo[prestamo.id] || 0,
        montoTotalCuotas,
      });
    },
  );

  // Una primera elección: el primer préstamo con cuotaObjetivo.
  //
  // Aquí no se prioriza por pagable/reprogramable, y no hace falta: la
  // priorización SÍ ocurre, más abajo. La pasada que reasigna el objetivo
  // busca `montoMetaOperativaPendiente > 0`, que se rellena desde
  // `cuotaObjetivo.saldoExigibleEnFechaOperativa`, y eso es exactamente
  // `puedePagar || puedeReprogramar`: las dos banderas exigen ese mismo
  // saldo mayor que cero. Si lo encuentra, sobrescribe `prestamoObjetivoId`.
  //
  // Antes había aquí un `find` que buscaba `puedePagar || puedeReprogramar`
  // en este objeto, que no lleva esas dos claves, así que no acertaba nunca
  // y el resultado salía siempre del segundo `find`. Era redundante además
  // de muerto. Lo fija la prueba "se elige el credito que todavia debe".
  const prestamoObjetivo =
    prestamosConCuotaObjetivo.find((p) => p.cuotaObjetivo) || null;

  const clienteCuotaObjetivo = prestamoObjetivo?.cuotaObjetivo || null;
  const prestamoObjetivoId = prestamoObjetivo?.id || null;
  const cuotaObjetivoId = clienteCuotaObjetivo?.id || null;

  return {
    asignacionId: asignacion.id,
    ordenVisita: asignacion.ordenVisita,
    cliente: {
      id: cliente.id,
      codigo: cliente.codigo,
      dni: cliente.dni,
      nombres: cliente.nombres,
      apellidos: cliente.apellidos,
      telefono: cliente.telefono,
      direccion: cliente.direccion,
      nivelRiesgo: cliente.nivelRiesgo,
      prestamosActivos: prestamosOperativos.length,
    },
    prestamos: prestamosConCuotaObjetivo,
    cuotaObjetivo: clienteCuotaObjetivo,
    prestamoObjetivoId,
    cuotaObjetivoId,
    // Deprecado: mantener para compatibilidad temporal
    cuotaObjetivoPrestamoId: cuotaObjetivoId,
  };
}

function prestamosOperativosDelCliente(
  prestamos: PrestamoDeLaJornada[],
  tienePagoHoy: boolean,
) {
  const operativos = prestamos.filter((prestamo) =>
    isPrestamoOperativoRuta(prestamo),
  );

  // Si el cliente pagó hoy, incluir también sus préstamos ya pagados
  if (!tienePagoHoy) return operativos;

  const prestamosPagados = prestamos.filter(
    (prestamo) =>
      normalizeUpper(prestamo?.estado) === 'PAGADO' &&
      !operativos.some((p) => p.id === prestamo.id),
  );
  return [...operativos, ...prestamosPagados];
}

function resolverPrestamoOperativo(
  prestamo: PrestamoDeLaJornada,
  fechaKey: string,
  tienePagoHoy: boolean,
): { prestamo: PrestamoDeLaJornada; cuotaObjetivoBase: CuotaOperativa } | null {
  const cuotaObjetivoBase = cuotaObjetivoBaseOperativa(prestamo, fechaKey);
  if (!cuotaObjetivoBase) return null;

  const esValida =
    isObligacionOperativaRuta(
      { prestamo, cuota: cuotaObjetivoBase },
      fechaKey,
    ) ||
    (tienePagoHoy && normalizeUpper(prestamo?.estado) === 'PAGADO');

  if (!esValida) return null;

  return { prestamo, cuotaObjetivoBase };
}

function cuotaObjetivoBaseOperativa(
  prestamo: PrestamoDeLaJornada,
  fechaKey: string,
): CuotaOperativaONula {
  // Se declara el tipo para que las dos ramas del `||` no formen una
  // union: la de la izquierda ya es `CuotaOperativa` y la de la derecha es
  // la cuota tal como la trae Prisma. Sin esto, leer abajo los campos que
  // estas reglas manejan (`montoCuota`, `montoNominal`,
  // `saldoExigibleEnFechaOperativa`) no compilaba, y era lo que tapaba el
  // `as any` de mas abajo.
  const resuelta = resolveCuotaObjetivoOperativa(prestamo, fechaKey);
  if (resuelta) return resuelta;

  const cuotas = prestamo.cuotas ?? [];
  if (cuotas.length === 0) return null;

  return (
    [...cuotas]
      .sort((a, b) =>
        getCuotaFechaEfectivaKeyRuta(a).localeCompare(
          getCuotaFechaEfectivaKeyRuta(b),
        ),
      )
      .find(
        (c) =>
          getCuotaFechaEfectivaKeyRuta(c) <= fechaKey &&
          !CUOTA_ESTADOS_ANULADA.has(
            // `estadoActual` no existe en la cuota de Prisma, asi
            // que el `|| c.estadoActual` que habia aqui nunca entraba.
            normalizeUpper(c.estado),
          ),
      ) ?? null
  );
}

function indexarRegistrosVisita(registrosVisitas: RegistroVisitaDeLaJornada[]) {
  const visitasMap = new Map(registrosVisitas.map((r) => [r.clienteId, r]));
  // El tipo del valor se DERIVA de la consulta que lo llena, igual que `visitasMap`
  // de la linea de arriba, que ya lo inferia por construirse con datos.
  const visitasMapPorPrestamo = new Map<string, RegistroVisitaDeLaJornada>();
  registrosVisitas.forEach((registro) => {
    const clienteId = String(registro?.clienteId || '');
    const prestamoId = String(registro?.prestamoId || '');
    if (clienteId && prestamoId) {
      visitasMapPorPrestamo.set(`${clienteId}:${prestamoId}`, registro);
    }
  });
  return { visitasMap, visitasMapPorPrestamo };
}

function indexarReprogramacionesJornada(
  reprogramacionesJornada: ReprogramacionDeJornada[],
  asignaciones: AsignacionDeLaJornada[],
  fechaKey: string,
) {
  const clientesRutaIds = new Set(
    asignaciones.map((a) => a?.cliente?.id || a?.clienteId).filter(Boolean),
  );

  // El tipo del valor se DERIVA de la consulta que lo llena, con
  // `(typeof reprogramacionesJornada)[number]`. Era `Map<string, any>`, y de ahi salia
  // el `any` de las dos variables del objetivo mas abajo.
  const reprogramacionPorPrestamo = new Map<string, ReprogramacionDeJornada>();

  reprogramacionesJornada.forEach((aprobacion) => {
    const datos = objetoDeJson(aprobacion?.datosSolicitud);
    const clienteId = textoDeJson(datos.clienteId) ?? '';
    const fechaGestion =
      textoDeJson(datos.fechaOperativaRuta) ??
      textoDeJson(datos.fechaGestionOriginal) ??
      '';

    if (
      !clienteId ||
      !clientesRutaIds.has(clienteId) ||
      fechaGestion !== fechaKey
    ) {
      return;
    }

    const prestamoId = resolverPrestamoIdDeReprogramacion(
      aprobacion,
      asignaciones,
    );

    if (prestamoId && !reprogramacionPorPrestamo.has(prestamoId)) {
      reprogramacionPorPrestamo.set(prestamoId, aprobacion);
    }
  });

  return reprogramacionPorPrestamo;
}

function resolverPrestamoIdDeReprogramacion(
  aprobacion: ReprogramacionDeJornada | null,
  asignaciones: AsignacionDeLaJornada[],
): string | null {
  const datos = objetoDeJson(aprobacion?.datosSolicitud);

  const prestamoIdDirecto = (textoDeJson(datos.prestamoId) ?? '').trim();
  if (prestamoIdDirecto) return prestamoIdDirecto;

  const cuotaId = (
    textoDeJson(datos.cuotaId) ||
    aprobacion?.referenciaId ||
    ''
  ).trim();
  if (!cuotaId) return null;

  for (const asignacion of asignaciones) {
    const prestamos = asignacion?.cliente?.prestamos || [];

    for (const prestamo of prestamos) {
      const cuotas = prestamo?.cuotas || [];

      const pertenece = cuotas.some(
        (cuota) => String(cuota?.id || '') === cuotaId,
      );

      if (pertenece) {
        return String(prestamo.id);
      }
    }
  }

  return null;
}

/**
 * Las visitas sintéticas de reprogramaciones aprobadas cuyo cliente no
 * aparece entre las visitas del día por la vía normal.
 */
function agregarVisitasReprogramadas(
  visitasDelDia: VisitaDelDia[],
  reprogramacionPorPrestamo: Map<string, ReprogramacionDeJornada>,
  asignaciones: AsignacionDeLaJornada[],
  pagosPorCliente: Record<string, number>,
) {
  const clientesEnVisitasIniciales = new Set(
    visitasDelDia.map((v) => v?.cliente?.id || v?.clienteId),
  );

  for (const [
    prestamoId,
    reprogramacion,
  ] of reprogramacionPorPrestamo.entries()) {
    const nueva = construirVisitaReprogramada(
      visitasDelDia,
      clientesEnVisitasIniciales,
      prestamoId,
      reprogramacion,
      asignaciones,
      pagosPorCliente,
    );
    if (!nueva) continue;

    visitasDelDia.push(nueva.visita);
    clientesEnVisitasIniciales.add(nueva.clienteId);
  }
}

function construirVisitaReprogramada(
  visitasDelDia: VisitaDelDia[],
  clientesEnVisitas: Set<unknown>,
  prestamoId: string,
  reprogramacion: ReprogramacionDeJornada,
  asignaciones: AsignacionDeLaJornada[],
  pagosPorCliente: Record<string, number>,
): { visita: VisitaDelDia; clienteId: string } | null {
  const cuotaReprogramada = buildCuotaObjetivoDesdeReprogramacion(
    reprogramacion,
    prestamoId,
  );
  if (!cuotaReprogramada) return null;

  const datosReprogramacion = objetoDeJson(reprogramacion?.datosSolicitud);
  const clienteId = textoDeJson(datosReprogramacion.clienteId) ?? '';
  if (!clienteId || !prestamoId) return null;

  const clienteTieneVisita = visitasDelDia.some((v) => {
    if (String(v?.cliente?.id || v?.clienteId || '') !== clienteId)
      return false;
    return (v?.prestamos || []).some(
      (p) => String(p?.id || '') === prestamoId,
    );
  });

  if (clienteTieneVisita) return null;

  const asignacion = asignaciones.find(
    (a) => String(a?.cliente?.id || a?.clienteId || '') === clienteId,
  );
  const cliente = asignacion?.cliente;
  if (!cliente) return null;

  const clienteTienePagoHoy = Number(pagosPorCliente[cliente.id] || 0) > 0;
  const prestamosOperativosReprogramacion = (cliente.prestamos || []).filter(
    (prestamo) =>
      isPrestamoOperativoRuta(prestamo) ||
      (clienteTienePagoHoy && normalizeUpper(prestamo?.estado) === 'PAGADO'),
  );
  const prestamosConCuotaObjetivoReprogramacion =
    prestamosOperativosReprogramacion.map((p) =>
      prestamoReprogramadoEnVista(p, prestamoId, cuotaReprogramada),
    );

  return {
    clienteId,
    visita: {
      asignacionId: asignacion.id,
      ordenVisita: asignacion.ordenVisita,
      cliente: {
        id: cliente.id,
        codigo: cliente.codigo,
        dni: cliente.dni,
        nombres: cliente.nombres,
        apellidos: cliente.apellidos,
        telefono: cliente.telefono,
        direccion: cliente.direccion,
        nivelRiesgo: cliente.nivelRiesgo,
        prestamosActivos: prestamosOperativosReprogramacion.length,
      },
      prestamos: prestamosConCuotaObjetivoReprogramacion,
      cuotaObjetivo: cuotaReprogramada,
      prestamoObjetivoId: prestamoId || null,
      cuotaObjetivoId: cuotaReprogramada.id,
      cuotaObjetivoPrestamoId: cuotaReprogramada.id,
      registroSintetico: true,
      origenGestion: 'REPROGRAMACION',
      recaudadoDelDia: pagosPorCliente[cliente.id] || 0,
      estadoVisita: 'reprogramado',
      notasVisita: `Reprogramación aprobada: ${
        textoDeJson(objetoDeJson(reprogramacion?.datosSolicitud).motivo) ||
        'Sin motivo'
      }`,
    },
  };
}

function prestamoReprogramadoEnVista(
  p: PrestamoDeLaJornada,
  prestamoId: string,
  cuotaReprogramada: CuotaReprogramada,
) {
  const estadoRevision = getEstadoRevisionOperacion(p);
  const isObjetivo = String(p?.id || '') === prestamoId;
  return {
    id: p.id,
    numeroPrestamo: p.numeroPrestamo,
    tipoPrestamo: p.tipoPrestamo,
    monto: Number(p.monto || 0),
    saldoPendiente: Number(p.saldoPendiente || 0),
    frecuenciaPago: p.frecuenciaPago,
    cantidadCuotas: p.cantidadCuotas,
    estado: p.estado,
    estadoAprobacion: estadoRevision.estadoAprobacion,
    estadoEfectivoProvisional: estadoRevision.estadoEfectoProvisional,
    esProvisional: estadoRevision.esProvisional,
    esRevertido: estadoRevision.esRevertido,
    etiquetaRevision: estadoRevision.etiquetaRevision,
    montoMetaOperativaPendiente: isObjetivo ? 0 : undefined,
    proximaCuota: isObjetivo
      ? {
          id: cuotaReprogramada.id,
          numeroCuota: cuotaReprogramada.numeroCuota,
          fechaVencimiento: cuotaReprogramada.fechaVencimiento,
          monto: cuotaReprogramada.montoCuota,
          montoTotalDeuda: cuotaReprogramada.montoCuota,
          montoNominal: 0,
          estado: 'REPROGRAMADA',
        }
      : null,
    cuotaObjetivo: isObjetivo ? cuotaReprogramada : null,
  };
}

/**
 * Separa el recaudo del día en sus tres cortes: contable (pagos con fecha
 * del día), regularizado (pagos de jornadas viejas aplicados a esta fecha
 * operativa) y operativo (la unión de los dos).
 */
function clasificarRecaudoDelDia(
  pagosDeHoy: PagoDeLaJornada[],
  fechaKey: string,
  fInicio: Date,
  fFin: Date,
) {
  // El tipo se deriva del arreglo que los alimenta en vez de escribirse a mano:
  // si la consulta deja de traer un campo, el compilador lo dice aqui.
  const esPagoEnRango = (p: PagoDeLaJornada) => {
    const fechaPago = new Date(p.fechaPago);
    return fechaPago >= fInicio && fechaPago <= fFin;
  };

  const esRegularizadoParaJornada = (p: PagoDeLaJornada) => {
    return (
      p.fechaOperativaRuta === fechaKey &&
      p.origenGestion === 'CIERRE_PENDIENTE'
    );
  };

  const suma = (pagos: PagoDeLaJornada[]) =>
    pagos.reduce((sum, p) => sum + Number(p.montoTotal || 0), 0);

  const pagosContables = pagosDeHoy.filter(esPagoEnRango);
  const pagosRegularizados = pagosDeHoy.filter(
    (p) => esRegularizadoParaJornada(p) && !esPagoEnRango(p),
  );
  const pagosOperativos = pagosDeHoy.filter(
    (p) => esPagoEnRango(p) || esRegularizadoParaJornada(p),
  );

  return {
    recaudoContable: suma(pagosContables),
    recaudoRegularizado: suma(pagosRegularizados),
    recaudoOperativo: suma(pagosOperativos),
    pagosOperativos,
    pagosContables,
    pagosRegularizados,
  };
}

function sumarPagosPorMetodo(
  pagos: PagoDeLaJornada[],
  metodo: 'EFECTIVO' | 'TRANSFERENCIA',
) {
  return pagos.reduce((sum, p) => {
    const metodoPago = String(p.metodoPago || 'EFECTIVO').toUpperCase();
    if (metodoPago !== metodo) return sum;
    return sum + Number(p.montoTotal || 0);
  }, 0);
}

/**
 * La cuota objetivo que representa al crédito en la visita cuando el pago
 * del día ya la cubrió: se reconstruye desde el detalle del pago, no desde
 * la cuota de la proyección.
 */
function cuotaObjetivoDesdePago(pago: PagoDeLaJornada, fechaKey: string) {
  const detalle = Array.isArray(pago?.detalles)
    ? [...pago.detalles]
        .filter((d) => d?.cuota)
        .sort(
          (a, b) =>
            Number(a?.cuota?.numeroCuota || 0) -
            Number(b?.cuota?.numeroCuota || 0),
        )[0]
    : null;
  const cuota = detalle?.cuota;
  if (!cuota) return null;

  const fechaEfectivaKey = getCuotaFechaEfectivaKeyRuta(cuota);
  const montoCuota = Number(cuota.monto || 0);
  const estado = String(cuota.estado || '').toUpperCase();
  const pagada = CUOTA_ESTADOS_PAGADA.has(estado);
  const anulada = CUOTA_ESTADOS_ANULADA.has(estado);
  const estadoTerminal = pagada || anulada;
  const montoAplicado = Math.max(
    Number(cuota.montoPagado || 0),
    Number(detalle?.monto || 0),
  );
  const montoPagado = montoAplicado + Number(detalle?.montoExcedente ?? 0);
  const saldoCuota = estadoTerminal
    ? 0
    : Math.max(0, montoCuota - montoAplicado);
  const esCuotaFuturaEnFechaOperativa = fechaEfectivaKey > fechaKey;
  const saldoExigibleEnFechaOperativa =
    estadoTerminal || esCuotaFuturaEnFechaOperativa ? 0 : saldoCuota;
  const cubiertaPorPagoJornada = saldoExigibleEnFechaOperativa <= 0;
  const puedePagar = saldoExigibleEnFechaOperativa > 0;
  const puedeReprogramar =
    !estadoTerminal &&
    !esCuotaFuturaEnFechaOperativa &&
    saldoExigibleEnFechaOperativa > 0;

  const { pago: motivoBloqueoPago, reprogramacion: motivoBloqueoReprogramacion } =
    motivosBloqueoCuota({
      yaPagada: pagada || cubiertaPorPagoJornada,
      anulada,
      esFutura: esCuotaFuturaEnFechaOperativa,
      mensajeFuturaPago: 'La cuota encontrada es futura para esta jornada.',
      mensajeFuturaReprogramacion:
        'No se recomienda reprogramar una cuota futura desde una jornada pasada.',
    });

  return {
    id: cuota.id,
    numeroCuota: cuota.numeroCuota,
    estadoActual: cuota.estado,
    fechaVencimiento: cuota.fechaVencimiento,
    fechaVencimientoProrroga: cuota.fechaVencimientoProrroga || null,
    fechaEfectiva: fechaEfectivaKey,
    montoCuota,
    montoPagado,
    saldoCuota,
    saldoExigibleEnFechaOperativa,
    enMoraEnFechaOperativa: fechaEfectivaKey < fechaKey && !estadoTerminal,
    puedePagar,
    puedeReprogramar,
    esCuotaFuturaEnFechaOperativa,
    esCuotaPagadaHistorica: pagada && fechaEfectivaKey <= fechaKey,
    cubiertaPorPagoJornada,
    motivoBloqueoPago,
    motivoBloqueoReprogramacion,
  };
}

/**
 * Los motivos por los que la pantalla deshabilita pagar o reprogramar la
 * cuota objetivo. Las dos lecturas comparten las dos primeras causas
 * (ya pagada, anulada) y difieren en la de cuota futura y en el motivo
 * extra de "sin saldo" que solo aplica al pago.
 */
function motivosBloqueoCuota(o: {
  yaPagada: boolean;
  anulada: boolean;
  esFutura: boolean;
  mensajeFuturaPago: string;
  mensajeFuturaReprogramacion: string;
  mensajeSinSaldo?: string | null;
}): { pago: string | null; reprogramacion: string | null } {
  let comun: string | null = null;
  if (o.yaPagada) comun = 'La cuota objetivo ya está pagada.';
  else if (o.anulada) comun = 'La cuota objetivo está anulada.';

  return {
    pago:
      comun ??
      (o.esFutura ? o.mensajeFuturaPago : (o.mensajeSinSaldo ?? null)),
    reprogramacion:
      comun ?? (o.esFutura ? o.mensajeFuturaReprogramacion : null),
  };
}

// Los dos guardan lo que devuelve `cuotaObjetivoDesdePago`: el tipo se saca de
// ahi con `NonNullable<ReturnType<...>>`, no se vuelve a escribir.
function indexarCuotasPagadas(
  pagosOperativos: PagoDeLaJornada[],
  fechaKey: string,
) {
  const cuotaPagadaPorPrestamo = new Map<string, CuotaObjetivoDePago>();
  const cuotaPagadaPorCliente = new Map<string, CuotaObjetivoDePago>();
  pagosOperativos.forEach((p) => {
    const cuotaObjetivoPago = cuotaObjetivoDesdePago(p, fechaKey);
    if (!cuotaObjetivoPago) return;

    const prestamoId = String(p?.prestamoId || '');
    const clienteId = String(p?.clienteId || '');
    if (prestamoId) {
      cuotaPagadaPorPrestamo.set(prestamoId, cuotaObjetivoPago);
    }
    if (clienteId) {
      cuotaPagadaPorCliente.set(clienteId, cuotaObjetivoPago);
    }
  });
  return { cuotaPagadaPorPrestamo, cuotaPagadaPorCliente };
}

type ObjetivoReprogramacion = {
  reprogramacion: ReprogramacionDeJornada | null;
  cuota: CuotaReprogramada | null;
};

/**
 * La pasada que reparte las reprogramaciones aprobadas de la jornada sobre
 * las visitas ya armadas: marca el crédito reprogramado y, cuando el
 * objetivo de la visita es ese crédito, lo convierte en el objetivo.
 */
function aplicarReprogramacionesAVisitas(
  visitasDelDia: VisitaDelDia[],
  reprogramacionPorPrestamo: Map<string, ReprogramacionDeJornada>,
) {
  for (const v of visitasDelDia) {
    aplicarReprogramacionesAUnaVisita(v, reprogramacionPorPrestamo);
  }
}

function aplicarReprogramacionesAUnaVisita(
  v: VisitaDelDia,
  reprogramacionPorPrestamo: Map<string, ReprogramacionDeJornada>,
) {
  // Van en un objeto y no como dos `let`, por dos razones.
  //
  // Una: `let x = null` sin anotacion es un `any` EVOLUTIVO para TypeScript y
  // `noImplicitAny` no lo marca, asi que quitar el `: any` a secas lo habria
  // escondido en vez de arreglarlo.
  //
  // Dos: con `let x: T | null = null` el compilador los estrecha a `null` en el sitio
  // donde se leen, porque la asignacion ocurre dentro de un callback que no puede
  // seguir. Una propiedad de objeto conserva su tipo declarado. Es el mismo dato, sin
  // un solo cast.
  const objetivo: ObjetivoReprogramacion = {
    reprogramacion: null,
    cuota: null,
  };

  if (Array.isArray(v.prestamos)) {
    v.prestamos = v.prestamos.map((prestamo) =>
      aplicarReprogramacionAPrestamo(v, prestamo, reprogramacionPorPrestamo, objetivo),
    );
  }

  const prestamoOperativo = buscarPrestamoOperativoConMeta(
    v.prestamos,
    reprogramacionPorPrestamo,
  );

  if (prestamoOperativo?.cuotaObjetivo) {
    v.estadoVisita = null;
    v.notasVisita = null;
    v.cuotaObjetivo = prestamoOperativo.cuotaObjetivo;
    v.cuotaObjetivoId = prestamoOperativo.cuotaObjetivo.id || null;
    v.cuotaObjetivoPrestamoId = prestamoOperativo.cuotaObjetivo.id || null;
    v.prestamoObjetivoId = prestamoOperativo.id || null;
    return;
  }

  if (objetivo.cuota) {
    v.estadoVisita = 'reprogramado';
    v.notasVisita = `Reprogramación aprobada: ${
      textoDeJson(
        objetoDeJson(objetivo.reprogramacion?.datosSolicitud).motivo,
      ) || 'Sin motivo'
    }`;
    v.cuotaObjetivo = objetivo.cuota;
    v.cuotaObjetivoId = objetivo.cuota.id;
    v.cuotaObjetivoPrestamoId = objetivo.cuota.id;
    v.prestamoObjetivoId =
      objetivo.cuota.prestamoId || v.prestamoObjetivoId || null;
  }
}

function aplicarReprogramacionAPrestamo(
  v: VisitaDelDia,
  prestamo: PrestamoDeVisita,
  reprogramacionPorPrestamo: Map<string, ReprogramacionDeJornada>,
  objetivo: ObjetivoReprogramacion,
) {
  const prestamoId = String(prestamo?.id || '');
  // `?? null` porque `Map.get` devuelve `undefined` cuando no esta, y luego se
  // compara contra `null`. Con `any` las dos cosas eran iguales; declarado, no.
  const reprogramacion = prestamoId
    ? (reprogramacionPorPrestamo.get(prestamoId) ?? null)
    : null;
  const cuotaReprogramada = buildCuotaObjetivoDesdeReprogramacion(
    reprogramacion,
    prestamoId,
  );
  if (!cuotaReprogramada) {
    return {
      ...prestamo,
      estadoGestion: prestamo.estadoGestion || 'PENDIENTE',
    };
  }

  if (prestamoId === String(v?.prestamoObjetivoId || '')) {
    objetivo.reprogramacion = reprogramacion;
    objetivo.cuota = cuotaReprogramada;
  }

  return {
    ...prestamo,
    estadoGestion: 'REPROGRAMADO',
    estadoVisita: 'reprogramado',
    notasVisita: `Reprogramación aprobada: ${
      textoDeJson(objetoDeJson(reprogramacion?.datosSolicitud).motivo) ||
      'Sin motivo'
    }`,
    montoMetaOperativaPendiente: 0,
    cuotaObjetivo: cuotaReprogramada,
    proximaCuota: {
      id: cuotaReprogramada.id,
      numeroCuota: cuotaReprogramada.numeroCuota,
      fechaVencimiento: cuotaReprogramada.fechaVencimiento,
      monto: cuotaReprogramada.montoCuota,
      montoTotalDeuda: cuotaReprogramada.montoCuota,
      montoNominal: 0,
      estado: 'REPROGRAMADA',
    },
  };
}

function buscarPrestamoOperativoConMeta(
  prestamos: PrestamoDeVisita[] | undefined,
  reprogramacionPorPrestamo: Map<string, ReprogramacionDeJornada>,
) {
  if (!Array.isArray(prestamos)) return null;

  const sinReprogramacion = (prestamo: PrestamoDeVisita) =>
    !reprogramacionPorPrestamo.has(String(prestamo?.id || ''));

  return (
    prestamos.find((prestamo) => {
      if (!sinReprogramacion(prestamo)) return false;
      const objetivo = prestamo?.cuotaObjetivo;
      const meta = Number(prestamo?.montoMetaOperativaPendiente || 0);
      return (
        meta > 0 && (objetivo?.puedePagar || objetivo?.puedeReprogramar)
      );
    }) ||
    prestamos.find((prestamo) => {
      if (!sinReprogramacion(prestamo)) return false;
      return Number(prestamo?.montoMetaOperativaPendiente || 0) > 0;
    }) ||
    null
  );
}

interface ContextoEnriquecimientoVisitas {
  pagosPorCliente: Record<string, number>;
  cuotaPagadaPorPrestamo: Map<string, CuotaObjetivoDePago>;
  cuotaPagadaPorCliente: Map<string, CuotaObjetivoDePago>;
  visitasMap: Map<string, RegistroVisitaDeLaJornada>;
  visitasMapPorPrestamo: Map<string, RegistroVisitaDeLaJornada>;
  reprogramacionPorPrestamo: Map<string, ReprogramacionDeJornada>;
}

/**
 * Enriquece cada visita con su recaudo individual del día y el estado de
 * visita que dejó el registro del cobrador (pagado, ausente, reprogramado).
 */
function enriquecerVisitasDelDia(
  visitasDelDia: VisitaDelDia[],
  ctx: ContextoEnriquecimientoVisitas,
) {
  for (const v of visitasDelDia) {
    enriquecerUnaVisita(v, ctx);
  }
}

function enriquecerUnaVisita(v: VisitaDelDia, ctx: ContextoEnriquecimientoVisitas) {
  const cid = v.cliente?.id || v.clienteId || '';
  v.recaudadoDelDia = ctx.pagosPorCliente[cid] || 0;

  if (Number(v.recaudadoDelDia || 0) > 0) {
    aplicarCuotaPagadaDelDia(v, cid, ctx);
  }

  const registro = ctx.visitasMap.get(cid);
  if (registro) {
    aplicarRegistroVisitaDelDia(v, cid, registro, ctx);
  }
}

function aplicarCuotaPagadaDelDia(
  v: VisitaDelDia,
  cid: string,
  ctx: ContextoEnriquecimientoVisitas,
) {
  const prestamoId = String(v.prestamoObjetivoId || '');
  const cuotaPagada =
    (prestamoId ? ctx.cuotaPagadaPorPrestamo.get(prestamoId) : null) ||
    ctx.cuotaPagadaPorCliente.get(String(cid || ''));

  if (!cuotaPagada) return;

  v.cuotaObjetivo = cuotaPagada;
  v.cuotaObjetivoId = cuotaPagada.id;
  v.cuotaObjetivoPrestamoId = cuotaPagada.id;

  if (Array.isArray(v.prestamos)) {
    v.prestamos = v.prestamos.map((prestamo) => {
      if (
        prestamo?.id === prestamoId ||
        ctx.cuotaPagadaPorPrestamo.get(String(prestamo?.id || ''))?.id ===
          cuotaPagada.id
      ) {
        return { ...prestamo, cuotaObjetivo: cuotaPagada };
      }
      return prestamo;
    });
  }
}

function aplicarRegistroVisitaDelDia(
  v: VisitaDelDia,
  cid: string,
  registro: RegistroVisitaDeLaJornada,
  ctx: ContextoEnriquecimientoVisitas,
) {
  const prestamoId = String(v.prestamoObjetivoId || '');
  const registroPorPrestamo = prestamoId
    ? ctx.visitasMapPorPrestamo.get(`${String(cid || '')}:${prestamoId}`)
    : null;
  const estadoCliente = String(registro.estadoVisita || '').toLowerCase();
  const registroAplicable =
    registroPorPrestamo || (estadoCliente === 'ausente' ? registro : null);
  if (!registroAplicable) return;

  v.estadoVisita = registroAplicable.estadoVisita;
  v.notasVisita = registroAplicable.notas;

  if (
    String(registroAplicable.estadoVisita || '').toLowerCase() ===
    'reprogramado'
  ) {
    aplicarCuotaReprogramadaDelRegistro(v, prestamoId, ctx);
  }
}

function aplicarCuotaReprogramadaDelRegistro(
  v: VisitaDelDia,
  prestamoId: string,
  ctx: ContextoEnriquecimientoVisitas,
) {
  // `?? null` porque `Map.get` devuelve `undefined` cuando no esta, y luego se
  // compara contra `null`. Con `any` las dos cosas eran iguales; declarado, no.
  const reprogramacion = prestamoId
    ? (ctx.reprogramacionPorPrestamo.get(prestamoId) ?? null)
    : null;
  const cuotaReprogramada = buildCuotaObjetivoDesdeReprogramacion(
    reprogramacion,
    prestamoId,
  );
  if (!cuotaReprogramada) return;

  v.cuotaObjetivo = cuotaReprogramada;
  v.cuotaObjetivoId = cuotaReprogramada.id;
  v.cuotaObjetivoPrestamoId = cuotaReprogramada.id;
  v.prestamoObjetivoId =
    cuotaReprogramada.prestamoId || v.prestamoObjetivoId || null;

  if (Array.isArray(v.prestamos)) {
    v.prestamos = v.prestamos.map((prestamo) => {
      if (prestamo?.id === cuotaReprogramada.prestamoId) {
        return { ...prestamo, cuotaObjetivo: cuotaReprogramada };
      }
      return prestamo;
    });
  }
}

/**
 * Las visitas sintéticas de cierre pendiente: clientes con pagos
 * regularizados cuya visita no aparece entre las del día.
 */
function agregarVisitasCierrePendiente(
  visitasDelDia: VisitaDelDia[],
  datos: DatosVisitas,
  fechaKey: string,
  indices: IndicesDeLaJornada,
) {
  const clientesEnVisitas = new Set(
    visitasDelDia.map((v) => v.cliente?.id || v.clienteId),
  );

  const clientesIdsPagoSintetico = [
    ...new Set(
      datos.pagosDeHoy
        .filter(
          (p) =>
            p.clienteId &&
            !clientesEnVisitas.has(p.clienteId) &&
            p.fechaOperativaRuta === fechaKey &&
            p.origenGestion === 'CIERRE_PENDIENTE',
        )
        .map((p) => p.clienteId)
        .filter(Boolean),
    ),
  ];

  for (const clienteId of clientesIdsPagoSintetico) {
    const visita = construirVisitaCierrePendiente(
      datos,
      clienteId,
      fechaKey,
      indices,
    );
    if (visita) visitasDelDia.push(visita);
  }
}

function construirVisitaCierrePendiente(
  datos: DatosVisitas,
  clienteId: string,
  fechaKey: string,
  indices: IndicesDeLaJornada,
): VisitaDelDia | null {
  const cliente = datos.clienteRegularizado(clienteId);
  if (!cliente) return null;

  const prestamosOperativos = (cliente.prestamos ?? [])
    .filter((p) => isPrestamoOperativoRuta(p))
    .map((p) => resolverPrestamoOperativoCierre(p, fechaKey))
    .filter((entrada): entrada is NonNullable<typeof entrada> =>
      Boolean(entrada),
    );

  if (prestamosOperativos.length === 0) return null;

  const prestamosConCuotaObjetivo = prestamosOperativos.map(
    ({ prestamo, cuotaObjetivoBase }) =>
      prestamoConCuotaObjetivo({
        prestamo,
        cuotaObjetivoBase,
        estadoRevision: getEstadoRevisionOperacion(prestamo),
        recaudadoHoy: indices.recaudadoHoyPorPrestamo[prestamo.id] || 0,
        cobradoPor: indices.cobradoPorPorPrestamo[prestamo.id] || null,
        fechaUltimoPago: indices.fechaUltimoPagoPorPrestamo[prestamo.id] || 0,
        recaudadoTotal: indices.totalPagadoPorPrestamo[prestamo.id] || 0,
        montoTotalCuotas: prestamo.cuotas.reduce(
          (sum, c) => sum + Number(c.monto),
          0,
        ),
        adicionales: {
          registroSintetico: true,
          origenGestion: 'CIERRE_PENDIENTE',
        },
      }),
  );

  // Igual que en el bloque gemelo de más arriba: esta es una primera
  // elección, y la priorización por saldo exigible ocurre después, en la
  // pasada que busca `montoMetaOperativaPendiente > 0`. Aquí había un `find`
  // por `puedePagar || puedeReprogramar` que no acertaba nunca, porque este
  // objeto no lleva esas dos claves.
  const prestamoObjetivo =
    prestamosConCuotaObjetivo.find((p) => p.cuotaObjetivo) || null;

  const clienteCuotaObjetivo = prestamoObjetivo?.cuotaObjetivo || null;
  const prestamoObjetivoId = prestamoObjetivo?.id || null;
  const cuotaObjetivoId = clienteCuotaObjetivo?.id || null;

  return {
    asignacionId: null,
    ordenVisita: 9999,
    cliente: {
      id: cliente.id,
      codigo: cliente.codigo,
      dni: cliente.dni,
      nombres: cliente.nombres,
      apellidos: cliente.apellidos,
      telefono: cliente.telefono,
      direccion: cliente.direccion,
      nivelRiesgo: cliente.nivelRiesgo,
      prestamosActivos: prestamosOperativos.length,
    },
    prestamos: prestamosConCuotaObjetivo,
    cuotaObjetivo: clienteCuotaObjetivo,
    prestamoObjetivoId,
    cuotaObjetivoId,
    // Deprecado: mantener para compatibilidad temporal
    cuotaObjetivoPrestamoId: cuotaObjetivoId,
    registroSintetico: true,
    origenGestion: 'CIERRE_PENDIENTE',
    recaudadoDelDia: indices.pagosPorCliente[cliente.id] || 0,
    estadoVisita: null,
    notasVisita: null,
  };
}

function resolverPrestamoOperativoCierre(
  prestamo: PrestamoCierrePendiente,
  fechaKey: string,
): { prestamo: PrestamoCierrePendiente; cuotaObjetivoBase: CuotaOperativa } | null {
  const cuotaObjetivoBase = resolveCuotaObjetivoOperativa(prestamo, fechaKey);
  if (!cuotaObjetivoBase) return null;
  if (
    !isObligacionOperativaRuta(
      { prestamo, cuota: cuotaObjetivoBase },
      fechaKey,
    )
  ) {
    return null;
  }
  return { prestamo, cuotaObjetivoBase };
}
