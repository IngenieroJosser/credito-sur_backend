import { BadRequestException } from '@nestjs/common';
import { EstadoCuota, Prisma } from '@prisma/client';
import { getBogotaDayKey, getBogotaStartEndOfDayFromKey } from '../utils/date-utils';
import { partesPendientes } from '../payments/aplicacion-de-cobro';

/**
 * Corrección directa de la obligación de una cuota.
 *
 * Cuando el error está en el PAGO se usan los mecanismos de corrección o
 * reversión no destructiva. Cuando el error está en la OBLIGACIÓN (el valor
 * pactado de la cuota estaba mal registrado), aquí se corrige la cuota
 * conservando íntegros los pagos y abonos legítimamente recibidos: el
 * DetallePago original no se toca y ningún dinero vuelve a entrar ni sale de
 * caja por la corrección en sí.
 *
 * Si la cuota corregida queda por debajo de lo ya abonado, la diferencia es
 * un excedente a favor del cliente. Este módulo solo lo calcula y propone su
 * distribución; la persistencia, el asiento y la auditoría los hace
 * `editar-plan-administrativo` en la misma transacción.
 */

export type TratamientoExcedente = 'VENCIDAS' | 'CAPITAL' | 'SALDO_FAVOR' | 'DEVOLUCION';

export const TRATAMIENTOS_EXCEDENTE: readonly TratamientoExcedente[] = [
  'VENCIDAS',
  'CAPITAL',
  'SALDO_FAVOR',
  'DEVOLUCION',
];

export interface CorreccionCuotaInput {
  cuotaId: string;
  montoCapital: number;
  montoInteres: number;
  /** Si se omite se conserva el cargo de mora/prórroga registrado. */
  montoInteresMora?: number;
  /**
   * Abonado registrado corregido. Solo para cuotas sin pagos reales
   * (cartera histórica importada): ahí el abono vive en la cuota y no hay
   * DetallePago que revertir.
   */
  montoPagado?: number;
}

/** Cuota tal como la ve el motor: los campos que deciden protección y saldo. */
export interface CuotaCorreccion {
  id: string;
  numeroCuota: number;
  fechaVencimiento: Date;
  fechaVencimientoProrroga: Date | null;
  estado: EstadoCuota;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
  montoPagado: number;
  fechaPago: Date | null;
  extensionId: string | null;
  /** Cantidad de DetallePago vigentes (para la regla de protección). */
  detalles: number;
  /**
   * Componentes del dinero aplicado a la cuota según sus DetallePago
   * vigentes. Los abonos históricos sin detalle quedan cubiertos por la
   * regla `historico` de `partesPendientes`, igual que en el cobro normal.
   */
  pagos: { capital: number; interes: number; mora: number; monto: number };
  /**
   * Excedente que esta cuota YA generó y se repartió en correcciones
   * anteriores (suma de `ajustes_cuota` con esta cuota como origen). El
   * excedente nuevo se mide contra este acumulado: sin él, volver a
   * guardar el mismo abonado redistribuía el mismo dinero una y otra vez.
   */
  excedentePrevio?: number;
}

export interface ExcedenteOrigen {
  cuotaId: string;
  numeroCuota: number;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
}

export interface CuotaCorregida extends CuotaCorreccion {
  /** Valores antes de la corrección, para simulación y auditoría. */
  antes: {
    monto: number; montoCapital: number; montoInteres: number;
    montoInteresMora: number; montoPagado: number;
  };
}

const truncCop = (n: number) => Math.trunc(n + 0.0000001);
const efectivo = (c: CuotaCorreccion) => c.fechaVencimientoProrroga ?? c.fechaVencimiento;

/**
 * Estado de la cuota tras aplicar dinero sobre su obligación.
 * PAGADA vuelve a PARCIAL/PENDIENTE si quedó saldo (reapertura); una
 * PENDIENTE con algo pagado pasa a PARCIAL; el resto conserva su estado.
 */
function estadoCuotaTrasPago(
  estadoActual: EstadoCuota,
  montoPagado: number,
  monto: number,
): EstadoCuota {
  if (montoPagado >= monto) return EstadoCuota.PAGADA;
  if (montoPagado <= 0) {
    // Sin abonado no queda nada parcial: VENCIDA y PRORROGADA son estados
    // propios del calendario y se conservan.
    return estadoActual === EstadoCuota.VENCIDA || estadoActual === EstadoCuota.PRORROGADA
      ? estadoActual
      : EstadoCuota.PENDIENTE;
  }
  if (estadoActual === EstadoCuota.PAGADA) {
    return EstadoCuota.PARCIAL;
  }
  if (estadoActual === EstadoCuota.PENDIENTE) {
    return EstadoCuota.PARCIAL;
  }
  return estadoActual;
}

function composicionPagada(cuota: CuotaCorreccion) {
  const { capital, interes, monto } = cuota.pagos;
  const pagado = Number(cuota.montoPagado);
  // Orden inverso al de aplicación (mora → interés → capital): el excedente
  // se descuenta primero del capital, que fue el último componente aplicado.
  const historico = Math.max(0, pagado - monto);
  const historicoInteres = Math.min(
    historico,
    Math.max(0, Number(cuota.montoInteres) - interes),
  );
  const capitalCubierto = Math.min(
    pagado,
    capital + Math.max(0, historico - historicoInteres),
  );
  const interesCubierto = Math.min(
    pagado - capitalCubierto,
    interes + historicoInteres,
  );
  const moraCubierta = pagado - capitalCubierto - interesCubierto;
  return { capitalCubierto, interesCubierto, moraCubierta };
}

/**
 * Reparte el excedente entre lasnaturalezas que lo componen, en orden
 * inverso al de aplicación del cobro (capital → interés → mora). Si los
 * componentes registrados no explican todo el dinero (abonos históricos sin
 * detalle), el remanente se imputa a capital: es la naturaleza residual.
 */
function dividirExcedente(
  cuota: CuotaCorreccion,
  excedente: number,
): Pick<ExcedenteOrigen, 'montoCapital' | 'montoInteres' | 'montoInteresMora'> {
  const { capitalCubierto, interesCubierto, moraCubierta } = composicionPagada(cuota);
  let resto = excedente;
  const capital = Math.min(resto, capitalCubierto);
  resto -= capital;
  const interes = Math.min(resto, interesCubierto);
  resto -= interes;
  const mora = Math.min(resto, moraCubierta);
  resto -= mora;
  return {
    montoCapital: capital + resto,
    montoInteres: interes,
    montoInteresMora: mora,
  };
}

/**
 * Aplica las correcciones sobre una copia de las cuotas registradas.
 * Devuelve las filas corregidas y el excedente que cada una genera.
 */
type CambioCuota = { capital: number; interes: number; mora: number; pagado?: number };

/**
 * Valida una corrección contra la cuota registrada y la normaliza. Lanza
 * BadRequestException con el motivo exacto cuando algo no cuadra.
 */
function validarCorreccion(
  c: CorreccionCuotaInput,
  cuota: CuotaCorreccion | undefined,
  vistas: Set<string>,
): CambioCuota {
  if (vistas.has(c.cuotaId)) {
    throw new BadRequestException('La misma cuota no puede corregirse dos veces.');
  }
  vistas.add(c.cuotaId);
  if (!cuota) {
    throw new BadRequestException('La cuota indicada no pertenece a este crédito.');
  }
  const mora = c.montoInteresMora ?? Number(cuota.montoInteresMora);
  for (const valor of [c.montoCapital, c.montoInteres, mora]) {
    if (!Number.isSafeInteger(valor) || valor < 0) {
      throw new BadRequestException('Los componentes corregidos deben ser pesos enteros positivos o cero.');
    }
  }
  if (c.montoCapital + c.montoInteres + mora <= 0) {
    throw new BadRequestException('La cuota corregida debe conservar una obligación mayor que cero.');
  }
  if (c.montoPagado !== undefined) {
    if (!Number.isSafeInteger(c.montoPagado) || c.montoPagado < 0) {
      throw new BadRequestException('El abonado corregido debe ser un peso entero positivo o cero.');
    }
    /*
     * El DetallePago no se toca nunca: es el rastro del dinero recibido.
     * Corregir `montoPagado` aquí solo reescribe cuánto de ese dinero la
     * cuota reconoce como abonado — igual que corregir el capital o el
     * interés pactado. La distribución capital/interés del ajuste la hace
     * `calcularAjustesPagado` con la misma regla del resto de correcciones.
     */
  }
  return {
    capital: c.montoCapital, interes: c.montoInteres, mora,
    ...(c.montoPagado !== undefined ? { pagado: c.montoPagado } : {}),
  };
}

/**
 * Aplica el cambio sobre una cuota: recalcula monto, abonado (tope en la
 * obligación), estado y fecha de pago, y registra el excedente que genera.
 */
function aplicarCambioCuota(
  cuota: CuotaCorreccion,
  cambio: CambioCuota,
  excedentes: ExcedenteOrigen[],
): CuotaCorregida {
  const base: CuotaCorregida = {
    ...cuota,
    antes: {
      monto: cuota.monto, montoCapital: cuota.montoCapital,
      montoInteres: cuota.montoInteres, montoInteresMora: cuota.montoInteresMora,
      montoPagado: cuota.montoPagado,
    },
  };
  const monto = cambio.capital + cambio.interes + cambio.mora;
  const pagado = cambio.pagado ?? Number(cuota.montoPagado);
  /*
   * El excedente es el dinero que la cuota recibió por encima de su
   * obligación NUEVA, acumulado: lo que ya se reenvió en correcciones
   * anteriores (`excedentePrevio`, visible en ajustes_cuota) se descuenta.
   * Sin este neteo, corregir dos veces el mismo abonado generaba el
   * excedente otra vez y el dinero se movía a las cuotas siguientes en
   * cada guardado — un pago fantasma por cada reintento.
   */
  const excedentePrevio = cuota.excedentePrevio ?? 0;
  const recibido = cambio.pagado ?? pagado + excedentePrevio;
  const excedente = Math.max(0, recibido - monto - excedentePrevio);
  if (excedente > 0) {
    // La composición se calcula contra la obligación ORIGINAL: es el
    // dinero que efectivamente se aplicó a esos componentes.
    const partes = dividirExcedente(cuota, excedente);
    excedentes.push({
      cuotaId: cuota.id, numeroCuota: cuota.numeroCuota,
      monto: excedente, ...partes,
    });
  }
  const montoPagado = Math.min(pagado, monto);
  const reabierta = cuota.estado === EstadoCuota.PAGADA && montoPagado < monto;
  return {
    ...base,
    monto,
    montoCapital: cambio.capital,
    montoInteres: cambio.interes,
    montoInteresMora: cambio.mora,
    montoPagado,
    // Sin abonado no hay fecha de pago que conservar: queda en null para
    // que la corrección de fechas la asigne si corresponde.
    fechaPago: reabierta || pagado === 0 ? null : cuota.fechaPago,
    estado: estadoCuotaTrasPago(cuota.estado, montoPagado, monto),
  };
}

export function aplicarCorreccionesCuotas(
  cuotas: readonly CuotaCorreccion[],
  correcciones: readonly CorreccionCuotaInput[],
): { cuotas: CuotaCorregida[]; excedentes: ExcedenteOrigen[] } {
  const porId = new Map(cuotas.map((c) => [c.id, c]));
  const cambios = new Map<string, CambioCuota>();
  const vistas = new Set<string>();
  for (const c of correcciones) {
    cambios.set(c.cuotaId, validarCorreccion(c, porId.get(c.cuotaId), vistas));
  }

  const excedentes: ExcedenteOrigen[] = [];
  const resultado = cuotas.map((cuota) => {
    const cambio = cambios.get(cuota.id);
    if (!cambio) {
      return {
        ...cuota,
        antes: {
          monto: cuota.monto, montoCapital: cuota.montoCapital,
          montoInteres: cuota.montoInteres, montoInteresMora: cuota.montoInteresMora,
          montoPagado: cuota.montoPagado,
        },
      };
    }
    return aplicarCambioCuota(cuota, cambio, excedentes);
  });
  return { cuotas: resultado, excedentes };
}

export interface AplicacionExcedente {
  /** Cuota cuya corrección generó el excedente. */
  origenCuotaId: string;
  cuotaId: string;
  numeroCuota: number;
  tratamiento: 'VENCIDAS' | 'CAPITAL';
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
}

export interface RemanenteExcedente {
  origenCuotaId: string;
  numeroCuota: number;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
}

export interface ResultadoExcedente {
  /** Números de cuota del plan final que el excedente modifica. */
  cuotasTocadas: Set<number>;
  aplicaciones: AplicacionExcedente[];
  /** Lo que no se aplicó a obligaciones: saldo a favor o devolución. */
  remanentes: RemanenteExcedente[];
  /** Interés no corrido condonado por el tratamiento CAPITAL (regla de abono). */
  interesCondonadoAdicional: number;
}

type CuotaMotor = CuotaCorreccion;

/** Parte pendiente con la misma regla del cobro (`partesPendientes`). */
function partesPendientesCuota(cuota: CuotaMotor) {
  const tieneDetalle = cuota.detalles > 0 ||
    cuota.pagos.capital > 0 || cuota.pagos.interes > 0 ||
    cuota.pagos.mora > 0 || cuota.pagos.monto > 0;
  return partesPendientes({
    id: cuota.id,
    numeroCuota: cuota.numeroCuota,
    estado: cuota.estado,
    monto: new Prisma.Decimal(Number(cuota.monto)),
    montoCapital: new Prisma.Decimal(Number(cuota.montoCapital)),
    montoInteres: new Prisma.Decimal(Number(cuota.montoInteres)),
    montoInteresMora: new Prisma.Decimal(Number(cuota.montoInteresMora)),
    montoPagado: new Prisma.Decimal(Number(cuota.montoPagado)),
    fechaVencimiento: cuota.fechaVencimiento,
    fechaVencimientoProrroga: cuota.fechaVencimientoProrroga,
    detallesPago: tieneDetalle
      ? [{
          montoCapital: new Prisma.Decimal(cuota.pagos.capital),
          montoInteres: new Prisma.Decimal(cuota.pagos.interes),
          montoInteresMora: new Prisma.Decimal(cuota.pagos.mora),
        }]
      : [],
  });
}

type MutarCuota = (cuota: CuotaMotor, data: Partial<CuotaMotor>) => void;

/** Cuotas objetivo del excedente: con saldo, no pagadas, en el orden de aplicación. */
function objetivosDeExcedente(
  cuotas: readonly CuotaMotor[],
  tratamiento: 'VENCIDAS' | 'CAPITAL',
  hoy: string,
  exigible: (c: CuotaMotor) => boolean,
): CuotaMotor[] {
  return [...cuotas]
    .filter((c) => {
      const pendiente = truncCop(Number(c.monto) - Number(c.montoPagado));
      return pendiente > 0 && c.estado !== EstadoCuota.PAGADA &&
        (tratamiento === 'VENCIDAS'
          ? getBogotaDayKey(efectivo(c)) < hoy
          : exigible(c));
    })
    .sort((a, b) =>
      efectivo(a).getTime() - efectivo(b).getTime() || a.numeroCuota - b.numeroCuota);
}

/**
 * Fase de capital del tratamiento CAPITAL: prepago desde la primera cuota
 * futura hacia adelante (la siguiente cuota recibe el excedente), con la
 * misma regla del abono extraordinario (condona el interés no corrido).
 * Devuelve el remanente sin aplicar.
 */
function aplicarPrepagoCapital(
  cuotas: readonly CuotaMotor[],
  restante: number,
  cuotaIdOrigen: string,
  exigible: (c: CuotaMotor) => boolean,
  mutar: MutarCuota,
  resultado: ResultadoExcedente,
): number {
  const futuras = [...cuotas]
    .filter((c) => !exigible(c))
    .sort((a, b) => a.numeroCuota - b.numeroCuota);
  for (const cuota of futuras) {
    if (truncCop(restante) <= 0) break;
    if (Number(cuota.montoInteresMora) > 0) continue;
    restante = aplicarPrepagoACuota(cuota, restante, cuotaIdOrigen, mutar, resultado);
  }
  return restante;
}

/** Aplica el prepago de capital a una cuota futura; devuelve el restante. */
function aplicarPrepagoACuota(
  cuota: CuotaMotor,
  restante: number,
  cuotaIdOrigen: string,
  mutar: MutarCuota,
  resultado: ResultadoExcedente,
): number {
  const cCapital = Number(cuota.montoCapital);
  const cInteres = Number(cuota.montoInteres);
  const yaPagado = Number(cuota.montoPagado);
  // Misma regla del abono: con DetallePago se usa la cascada exacta;
  // sin detalle (cuota futura recién proyectada) el pagado se imputa
  // primero a capital.
  const pendientes = cuota.detalles > 0 || cuota.pagos.monto > 0 ? partesPendientesCuota(cuota) : null;
  const capitalPendiente = pendientes?.faltaCapital ?? cCapital - Math.min(yaPagado, cCapital);
  const interesPendiente = pendientes?.faltaInteres ?? cInteres;
  if (capitalPendiente <= 0) return restante;
  const aplicar = Math.min(restante, capitalPendiente);
  if (aplicar <= 0) return restante;
  const restanteNuevo = restante - aplicar;
  const condonadoCuota = truncCop((interesPendiente * aplicar) / capitalPendiente);
  resultado.interesCondonadoAdicional += condonadoCuota;
  const nuevoInteres = cInteres - condonadoCuota;
  const nuevoMonto = cCapital + nuevoInteres;
  const nuevoPagado = yaPagado + aplicar;
  cuota.pagos = { ...cuota.pagos, capital: cuota.pagos.capital + aplicar, monto: cuota.pagos.monto + aplicar };
  const completa = truncCop(nuevoPagado) >= truncCop(nuevoMonto);
  mutar(cuota, {
    monto: nuevoMonto,
    montoInteres: nuevoInteres,
    montoPagado: completa ? nuevoMonto : nuevoPagado,
    estado: completa ? EstadoCuota.PAGADA : EstadoCuota.PARCIAL,
  });
  resultado.aplicaciones.push({
    origenCuotaId: cuotaIdOrigen,
    cuotaId: cuota.id, numeroCuota: cuota.numeroCuota, tratamiento: 'CAPITAL',
    monto: aplicar, montoCapital: aplicar, montoInteres: 0, montoInteresMora: 0,
  });
  return restanteNuevo;
}

/**
 * Reparte el excedente sobre las cuotas del plan final.
 *
 * - VENCIDAS: solo obligaciones vencidas (fecha efectiva anterior a hoy),
 *   de la más antigua a la más reciente, con la cascada mora → interés →
 *   capital. El remanente queda a favor del cliente.
 * - CAPITAL: replica el abono extraordinario — primero las cuotas
 *   exigibles con la cascada normal y luego prepago de capital desde la
 *   primera cuota futura hacia adelante, condonando el interés no corrido.
 * - SALDO_FAVOR / DEVOLUCION: no tocan ninguna cuota.
 *
 * Nunca crea pagos ni detalles: el dinero ya fue recibido y el Pago y su
 * DetallePago originales quedan intactos. La trazabilidad se guarda en
 * `ajustes_cuota`.
 */
export function distribuirExcedente(
  cuotas: readonly CuotaMotor[],
  excedentes: readonly ExcedenteOrigen[],
  tratamiento: TratamientoExcedente,
  hoy: string,
): ResultadoExcedente {
  const resultado: ResultadoExcedente = {
    cuotasTocadas: new Set(),
    aplicaciones: [],
    remanentes: [],
    interesCondonadoAdicional: 0,
  };
  if (!excedentes.length) return resultado;

  const mutar = (cuota: CuotaMotor, data: Partial<CuotaMotor>) => {
    Object.assign(cuota, data);
    resultado.cuotasTocadas.add(cuota.numeroCuota);
  };

  const aplicarCascada = (
    cuota: CuotaMotor,
    disponible: number,
    tipo: 'VENCIDAS' | 'CAPITAL',
    origenCuotaId: string,
  ) => {
    const pendiente = truncCop(Number(cuota.monto) - Number(cuota.montoPagado));
    if (pendiente <= 0 || disponible <= 0) return disponible;
    const { faltaMora, faltaInteres, faltaCapital } = partesPendientesCuota(cuota);
    const mora = Math.min(disponible, faltaMora);
    const interes = Math.min(disponible - mora, faltaInteres);
    const capital = Math.min(disponible - mora - interes, faltaCapital);
    const aplicado = mora + interes + capital;
    if (aplicado <= 0) return disponible;
    const nuevoPagado = Number(cuota.montoPagado) + aplicado;
    // La siguiente aplicación del mismo lote también debe ver este desglose.
    cuota.pagos = {
      capital: cuota.pagos.capital + capital, interes: cuota.pagos.interes + interes,
      mora: cuota.pagos.mora + mora, monto: cuota.pagos.monto + aplicado,
    };
    const completa = truncCop(nuevoPagado) >= truncCop(Number(cuota.monto));
    mutar(cuota, {
      montoPagado: completa ? Number(cuota.monto) : nuevoPagado,
      estado: estadoCuotaTrasPago(cuota.estado, completa ? Number(cuota.monto) : nuevoPagado, Number(cuota.monto)),
    });
    resultado.aplicaciones.push({
      origenCuotaId,
      cuotaId: cuota.id, numeroCuota: cuota.numeroCuota, tratamiento: tipo,
      monto: aplicado, montoCapital: capital, montoInteres: interes, montoInteresMora: mora,
    });
    return disponible - aplicado;
  };

  const finHoy = getBogotaStartEndOfDayFromKey(hoy).endDate;
  const exigible = (c: CuotaMotor) =>
    new Date(efectivo(c)).getTime() <= finHoy.getTime();

  for (const excedente of excedentes) {
    distribuirUnExcedente(excedente, tratamiento, cuotas, { hoy, exigible }, aplicarCascada, mutar, resultado);
  }
  return resultado;
}

/**
 * Reparte un solo excedente: primero la cascada sobre las cuotas objetivo
 * del tratamiento y después, solo en CAPITAL, el prepago de capital desde
 * la primera cuota futura. Lo que sobre queda como remanente a favor.
 */
function distribuirUnExcedente(
  excedente: ExcedenteOrigen,
  tratamiento: TratamientoExcedente,
  cuotas: readonly CuotaMotor[],
  { hoy, exigible }: { hoy: string; exigible: (c: CuotaMotor) => boolean },
  aplicarCascada: (
    cuota: CuotaMotor,
    disponible: number,
    tipo: 'VENCIDAS' | 'CAPITAL',
    origenCuotaId: string,
  ) => number,
  mutar: MutarCuota,
  resultado: ResultadoExcedente,
) {
  let restante = excedente.monto;

  if (tratamiento === 'VENCIDAS' || tratamiento === 'CAPITAL') {
    for (const cuota of objetivosDeExcedente(cuotas, tratamiento, hoy, exigible)) {
      if (truncCop(restante) <= 0) break;
      restante = aplicarCascada(cuota, restante, tratamiento, excedente.cuotaId);
    }
  }

  // Fase de capital (solo CAPITAL): prepago desde la primera cuota futura
  // hacia adelante, con la misma regla del abono extraordinario.
  if (tratamiento === 'CAPITAL' && truncCop(restante) > 0) {
    restante = aplicarPrepagoCapital(cuotas, restante, excedente.cuotaId, exigible, mutar, resultado);
  }

  const remanente = truncCop(restante);
  if (remanente > 0) {
    // El remanente se imputa en el mismo orden en que se consumió el
    // excedente: primero capital, luego interés y el resto a mora.
    const deInteres = Math.min(excedente.montoInteres, Math.max(0, remanente - excedente.montoCapital));
    const deMora = Math.min(excedente.montoInteresMora, Math.max(0, remanente - excedente.montoCapital - deInteres));
    resultado.remanentes.push({
      origenCuotaId: excedente.cuotaId,
      numeroCuota: excedente.numeroCuota,
      monto: remanente,
      montoCapital: remanente - deInteres - deMora,
      montoInteres: deInteres,
      montoInteresMora: deMora,
    });
  }
}
