import { BadRequestException } from '@nestjs/common';
import { EstadoCuota } from '@prisma/client';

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
 * un excedente a favor del cliente: se reconoce íntegro como saldo a favor
 * (pasivo 2.4) sobre la misma cuota donde se recibió. Este módulo solo lo
 * calcula; la persistencia, el asiento y la auditoría los hace
 * `editar-plan-administrativo` en la misma transacción.
 */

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

export interface RemanenteExcedente {
  origenCuotaId: string;
  numeroCuota: number;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
}

export interface ResultadoExcedente {
  /**
   * Excedente que queda a favor del cliente (pasivo 2.4). Con la regla
   * vigente el excedente se registra SIEMPRE íntegro en la cuota origen como
   * saldo a favor: no se reparte a otras cuotas ni prepaga capital.
   */
  remanentes: RemanenteExcedente[];
}

/**
 * Registra el excedente como saldo a favor del cliente (pasivo 2.4).
 *
 * El excedente nace cuando la obligación corregida de una cuota queda por
 * debajo de lo ya abonado. Ese dinero ya fue recibido: aquí solo se reconoce
 * a favor del cliente sobre la MISMA cuota donde se recibió, sin tocar las
 * demás cuotas —cuyo valor pactado no cambia— y sin condonar interés.
 * Nunca crea pagos ni detalles: el Pago y su DetallePago originales quedan
 * intactos y la trazabilidad se guarda en `ajustes_cuota`.
 */
export function distribuirExcedente(
  excedentes: readonly ExcedenteOrigen[],
): ResultadoExcedente {
  return {
    remanentes: excedentes.map((e) => ({
      origenCuotaId: e.cuotaId,
      numeroCuota: e.numeroCuota,
      monto: e.monto,
      montoCapital: e.montoCapital,
      montoInteres: e.montoInteres,
      montoInteresMora: e.montoInteresMora,
    })),
  };
}
