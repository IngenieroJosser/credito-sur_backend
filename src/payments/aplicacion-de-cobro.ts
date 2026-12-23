import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  EstadoCuota,
  type Cuota,
  type DetallePago,
  type Prisma,
} from '@prisma/client';
import {
  formatCurrency,
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';

type CuotaDeCobro = Pick<
  Cuota,
  | 'id'
  | 'numeroCuota'
  | 'estado'
  | 'monto'
  | 'montoCapital'
  | 'montoInteres'
  | 'montoInteresMora'
  | 'montoPagado'
  | 'fechaVencimiento'
  | 'fechaVencimientoProrroga'
> & {
  detallesPago?: Pick<
    DetallePago,
    'montoCapital' | 'montoInteres' | 'montoInteresMora'
  >[];
};
type AjustesDeCobro = { ajustesDestino?: NonNullable<CuotaDeCobro['detallesPago']> };
type CreditoParaAplicar = {
  cuotas: (CuotaDeCobro & AjustesDeCobro)[];
  /**
   * Saldo pendiente del crédito. Con él, la última cuota puede cobrarse por
   * el remanente efectivo —los excedentes de cuotas anteriores ya bajaron el
   * saldo— en vez de exigir el valor pleno de la cuota.
   */
  saldoPendiente?: Prisma.Decimal | number | null;
};

export const desgloseVigente = {
  where: { pago: { reversion: null } },
  select: { montoCapital: true, montoInteres: true, montoInteresMora: true },
} as const;

export const aplicacionVigente = {
  detallesPago: desgloseVigente,
  ajustesDestino: { select: desgloseVigente.select },
} as const;

export function partesPendientes(cuota: CuotaDeCobro & AjustesDeCobro) {
  const totales = {
    capital: 0,
    interes: 0,
    mora: 0,
  };
  for (const detalle of [...(cuota.detallesPago ?? []), ...(cuota.ajustesDestino ?? [])]) {
    totales.capital += Number(detalle.montoCapital);
    totales.interes += Number(detalle.montoInteres);
    totales.mora += Number(detalle.montoInteresMora);
  }
  const faltaInteres = Math.max(
    0,
    Number(cuota.montoInteres) - totales.interes,
  );
  const faltaCapital = Math.max(
    0,
    Number(cuota.montoCapital) - totales.capital,
  );
  // Los abonos históricos sin detalle no pagaron cargos agregados después.
  const historico = Math.max(
    0,
    Number(cuota.montoPagado) -
      totales.capital -
      totales.interes -
      totales.mora,
  );
  const interesHistorico = Math.min(historico, faltaInteres);
  return {
    faltaMora: Math.max(0, Number(cuota.montoInteresMora || 0) - totales.mora),
    faltaInteres: faltaInteres - interesHistorico,
    faltaCapital: Math.max(0, faltaCapital - (historico - interesHistorico)),
  };
}

type CuotaActualizar = {
  id: string;
  montoPagado: number;
  estado: EstadoCuota;
  monto?: number;
  montoInteres?: number;
};

const truncCop = (n: number) => Math.trunc(n + 0.0000001);

export function validarPagoOrdinario(
  credito: CreditoParaAplicar,
  monto: number,
  objetivo?: string,
  numeroEsperado?: number,
) {
  const cuota = objetivo
    ? credito.cuotas.find((c) => c.id === objetivo)
    : credito.cuotas[0];
  if (!cuota || (numeroEsperado && cuota.numeroCuota !== numeroEsperado)) {
    throw new ConflictException(
      'La cuota seleccionada cambió o ya no está pendiente. Actualice antes de pagar.',
    );
  }
  const pendiente = truncCop(Number(cuota.monto) - Number(cuota.montoPagado));
  if (pendiente <= 0) {
    throw new BadRequestException(
      `La cuota seleccionada cambió o ya no está pendiente. Actualice antes de pagar.`,
    );
  }
  const saldo = credito.saldoPendiente == null
    ? pendiente
    : truncCop(Number(credito.saldoPendiente));
  const aceptado = Math.min(pendiente, saldo);
  if (monto !== aceptado) {
    throw new BadRequestException(
      `El pago ordinario debe ser exactamente ${formatCurrency(aceptado)}. Para otro importe use Abono.`,
    );
  }
  return cuota.id;
}

export function calcularAplicacionPago(
  prestamo: CreditoParaAplicar,
  montoTotal: number,
  cuotaIdObjetivo?: string,
  aplicarDesdeCuotaObjetivo = false,
) {
  const cuotasBase = prestamo.cuotas || [];
  const cuotasAplicables = (() => {
    if (!cuotaIdObjetivo) return cuotasBase;

    if (!aplicarDesdeCuotaObjetivo) {
      return cuotasBase.filter((cuota) => cuota.id === cuotaIdObjetivo);
    }

    const cuotaIndex = cuotasBase.findIndex(
      (cuota) => cuota.id === cuotaIdObjetivo,
    );

    return cuotaIndex >= 0 ? cuotasBase.slice(cuotaIndex) : [];
  })();

  if (cuotaIdObjetivo && cuotasAplicables.length === 0) {
    throw new BadRequestException(
      'La cuota objetivo no está pendiente o no corresponde al préstamo indicado',
    );
  }

  const plan = aplicarCascadaEnCuotas(cuotasAplicables, montoTotal);

  /*
   * El dinero que sobre las cuotas seleccionadas queda como excedente en la
   * última cuota alcanzada —igual que en el abono—: se anota en la misma
   * cuota y se reconoce como saldo a favor, sin tocar cuotas futuras.
   */
  const excedente = truncCop(plan.montoRestante);
  if (excedente > 0) {
    const ultima = plan.detallesPago.at(-1);
    if (!ultima) {
      throw new BadRequestException(
        'El monto del pago supera lo que se puede aplicar a las cuotas seleccionadas.',
      );
    }
    ultima.montoExcedente = excedente;
  }

  return {
    detallesPago: plan.detallesPago,
    cuotasActualizar: plan.cuotasActualizar,
    capitalTotal: plan.capitalTotal,
    interesTotal: plan.interesTotal,
    moraTotal: plan.moraTotal,
    interesCondonado: 0,
    excedenteTotal: excedente,
  };
}

/**
 * La cascada propiamente dicha: recorre las cuotas en el orden recibido y va
 * aplicando mora -> interes -> capital hasta que se acaba el dinero.
 *
 * Estaba escrita dentro de `calcularAplicacionPago`. Se saco aqui porque el
 * abono extraordinario necesita exactamente esta misma cascada, pero solo
 * sobre las cuotas EXIGIBLES, y duplicarla habria dejado dos repartos de
 * dinero que divergen (ya paso con la matematica del credito, que tenia cinco
 * copias). El comportamiento del pago normal no cambia: recibe la misma lista
 * que antes.
 */
function aplicarCascadaEnCuotas(
  cuotas: CreditoParaAplicar['cuotas'],
  montoDisponible: number,
) {
  const detallesPago: {
    cuotaId: string;
    monto: number;
    montoCapital: number;
    montoInteres: number;
    montoInteresMora: number;
    montoExcedente?: number;
  }[] = [];

  const cuotasActualizar: CuotaActualizar[] = [];

  let montoRestante = montoDisponible;
  let capitalTotal = 0;
  let interesTotal = 0;
  let moraTotal = 0;

  for (const cuota of cuotas) {
    if (montoRestante <= 0) break;

    const aplicado = aplicarEnCuota(cuota, montoRestante);
    if (!aplicado) continue;

    montoRestante = aplicado.montoRestante;
    capitalTotal += aplicado.pagoAplicadoCapital;
    interesTotal += aplicado.pagoAplicadoInteres;
    moraTotal += aplicado.pagoAplicadoMora;

    detallesPago.push({
      cuotaId: cuota.id,
      monto: aplicado.totalAplicadoCuota,
      montoCapital: aplicado.pagoAplicadoCapital,
      montoInteres: aplicado.pagoAplicadoInteres,
      montoInteresMora: aplicado.pagoAplicadoMora,
    });

    cuotasActualizar.push(aplicado.cuotaActualizar);
  }

  return {
    detallesPago,
    cuotasActualizar,
    capitalTotal,
    interesTotal,
    moraTotal,
    montoRestante,
  };
}

function estadoCuotaTrasPago(
  cuota: CreditoParaAplicar['cuotas'][number],
  cuotaCompleta: boolean,
) {
  if (cuotaCompleta) return EstadoCuota.PAGADA;
  return cuota.estado === EstadoCuota.PENDIENTE
    ? EstadoCuota.PARCIAL
    : cuota.estado;
}

function aplicarEnCuota(
  cuota: CreditoParaAplicar['cuotas'][number],
  montoRestanteInicial: number,
) {
  const montoCuota = Number(cuota.monto);
  const yaPagado = Number(cuota.montoPagado);
  const pendienteCuota = montoCuota - yaPagado;

  if (pendienteCuota <= 0) return null;

  const { faltaMora, faltaInteres, faltaCapital } = partesPendientes(cuota);

  let montoRestante = montoRestanteInicial;
  const pagoAplicadoMora = Math.min(montoRestante, faltaMora);
  montoRestante -= pagoAplicadoMora;
  const pagoAplicadoInteres = Math.min(montoRestante, faltaInteres);
  montoRestante -= pagoAplicadoInteres;
  const pagoAplicadoCapital = Math.min(montoRestante, faltaCapital);
  montoRestante -= pagoAplicadoCapital;

  const totalAplicadoCuota =
    pagoAplicadoMora + pagoAplicadoInteres + pagoAplicadoCapital;

  if (totalAplicadoCuota <= 0) return null;

  const nuevoMontoPagado = yaPagado + totalAplicadoCuota;
  const cuotaCompleta = truncCop(nuevoMontoPagado) >= truncCop(montoCuota);
  const montoPagadoFinal = cuotaCompleta ? montoCuota : nuevoMontoPagado;

  const nuevoEstadoCuota = estadoCuotaTrasPago(cuota, cuotaCompleta);

  return {
    montoRestante,
    pagoAplicadoMora,
    pagoAplicadoInteres,
    pagoAplicadoCapital,
    totalAplicadoCuota,
    cuotaActualizar: {
      id: cuota.id,
      montoPagado: montoPagadoFinal,
      estado: nuevoEstadoCuota,
    },
  };
}

/**
 * Un abono extraordinario cubre las cuotas EXIGIBLES con la cascada normal
 * (mora -> interes -> capital). El dinero que sobre todas las exigibles NO se
 * reparte a cuotas futuras ni condona interés: queda como excedente en la
 * última cuota alcanzada —la cuota del día, como en la tarjeta física— y se
 * reconoce como saldo a favor del cliente (pasivo 2.4). Las cuotas
 * siguientes siguen su curso normal a su valor pleno; el excedente solo
 * achica el saldo del crédito y se liquida contra las cuotas del final
 * cuando el plan se agota.
 *
 * Invariantes que se conservan:
 *  - la suma de los `detalles` del pago es exactamente el dinero recibido
 *    (`monto` aplicado + `montoExcedente`);
 *  - la suma de `montoPagado` de las cuotas es el dinero APLICADO a
 *    obligaciones; el excedente vive aparte en `montoExcedente`;
 *  - el saldo pendiente baja por TODO el dinero recibido, excedente incluido.
 */
type DetallePagoAbono = {
  cuotaId: string;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
  interesCondonado: number;
  /**
   * Dinero recibido por encima de la obligación de la cuota: queda anotado
   * en la misma cuota (como en la tarjeta física) y se reconoce como saldo
   * a favor del cliente hasta que el plan se agota y las cuotas del final
   * quedan cortas. Nunca se prepaga ni se condona interés.
   */
  montoExcedente?: number;
  montoCuotaResultante?: number;
  pagadoCuotaResultante?: number;
  interesCuotaResultante?: number;
};

export function calcularAplicacionAbono(
  prestamo: CreditoParaAplicar,
  montoTotal: number,
  fechaEfectiva: Date,
  cuotaId?: string,
  numeroEsperado?: number,
) {
  const cuotasBase = prestamo.cuotas || [];
  const { endDate: finDelDia } = getBogotaStartEndOfDayFromKey(
    getBogotaDayKey(fechaEfectiva),
  );

  const esExigible = (cuota: CreditoParaAplicar['cuotas'][number]) =>
    new Date(
      cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
    ).getTime() <= finDelDia.getTime();

  const pendientes = cuotasBase.filter(c => Number(c.monto) > Number(c.montoPagado) &&
    c.estado !== EstadoCuota.PAGADA);

  /*
   * El abono no puede recibir mas dinero que la deuda total que queda por
   * cobrar: lo que sobre la cuota del dia queda como saldo a favor y solo se
   * puede liquidar contra lo que el credito todavia debe. Si entrara mas dinero
   * que esa deuda, el sobrante quedaria como saldo a favor para siempre (pasivo
   * 2.4) sin obligacion que lo absorba. Es la misma guarda que tenia el abono
   * cuando prepagaba: una sola cifra de "lo que falta por cobrar".
   */
  const totalPendiente = prestamo.saldoPendiente != null
    ? truncCop(Number(prestamo.saldoPendiente))
    : pendientes.reduce(
        (suma, c) => suma + truncCop(Number(c.monto) - Number(c.montoPagado)),
        0,
      );
  if (truncCop(montoTotal) > totalPendiente) {
    throw new BadRequestException(
      `El abono de ${formatCurrency(montoTotal)} supera lo que falta por cobrar de este crédito. ` +
        `Sobran ${formatCurrency(truncCop(montoTotal) - totalPendiente)} sin aplicar.`,
    );
  }

  const exigibles = pendientes.filter(esExigible);
  const objetivo = cuotaId ? pendientes.find(c => c.id === cuotaId) :
    exigibles.find(c => Number(c.montoPagado) === 0) ?? exigibles[0] ?? pendientes[0];
  if (!objetivo || (numeroEsperado != null && objetivo.numeroCuota !== numeroEsperado)) {
    throw new ConflictException('La cuota seleccionada cambió o ya no está pendiente. Actualice antes de pagar.');
  }
  const plan = aplicarCascadaEnCuotas([objetivo], montoTotal);

  const detallesPago: DetallePagoAbono[] = plan.detallesPago.map((detalle) => ({
    ...detalle,
    interesCondonado: 0,
  }));
  const cuotasActualizar = plan.cuotasActualizar;

  /*
   * El dinero que sobre TODAS las exigibles no se reparte a cuotas futuras:
   * queda como excedente en la última cuota que recibió aplicación —la cuota
   * del día, como en la tarjeta física— y se reconoce como saldo a favor del
   * cliente. Las cuotas siguientes siguen su curso normal a su valor pleno;
   * el excedente solo achica lo que queda por cobrar del crédito.
   */
  const excedente = truncCop(plan.montoRestante);
  if (excedente > 0) {
    const ultima = detallesPago.at(-1);
    if (!ultima) {
      throw new BadRequestException(
        `El abono de ${formatCurrency(montoTotal)} supera lo que falta por cobrar de este crédito.`,
      );
    }
    ultima.montoExcedente = excedente;
  }

  return {
    detallesPago,
    cuotasActualizar,
    capitalTotal: plan.capitalTotal,
    interesTotal: plan.interesTotal,
    moraTotal: plan.moraTotal,
    interesCondonado: 0,
    excedenteTotal: excedente,
  };
}

export function aplicarCobro(
  credito: CreditoParaAplicar,
  monto: number,
  fecha: Date,
  opciones: {
    tipo?: 'PAGO' | 'ABONO';
    cuotaId?: string;
    numeroEsperado?: number;
    cierrePendiente?: boolean;
  },
) {
  if (opciones.tipo === 'ABONO')
    return calcularAplicacionAbono(credito, monto, fecha, opciones.cuotaId, opciones.numeroEsperado);
  if (opciones.tipo === 'PAGO') {
    const cuotaId = validarPagoOrdinario(
      credito,
      monto,
      opciones.cuotaId,
      opciones.numeroEsperado,
    );
    return calcularAplicacionPago(credito, monto, cuotaId);
  }
  // Solicitudes de transferencia previas al registro de la modalidad.
  return calcularAplicacionPago(
    credito,
    monto,
    opciones.cuotaId,
    opciones.cierrePendiente,
  );
}
