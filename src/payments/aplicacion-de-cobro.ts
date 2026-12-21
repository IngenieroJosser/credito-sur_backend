import { BadRequestException, ConflictException } from '@nestjs/common';
import { EstadoCuota, type Cuota, type DetallePago } from '@prisma/client';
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
type CreditoParaAplicar = { cuotas: (CuotaDeCobro & AjustesDeCobro)[] };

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
  if (pendiente <= 0 || monto !== pendiente) {
    throw new BadRequestException(
      `El pago ordinario debe ser exactamente ${formatCurrency(pendiente)}. Para otro importe use Abono.`,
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

  if (truncCop(plan.montoRestante) > 0) {
    throw new BadRequestException(
      'El monto del pago supera lo que se puede aplicar a las cuotas seleccionadas.',
    );
  }

  return {
    detallesPago: plan.detallesPago,
    cuotasActualizar: plan.cuotasActualizar,
    capitalTotal: plan.capitalTotal,
    interesTotal: plan.interesTotal,
    moraTotal: plan.moraTotal,
    interesCondonado: 0,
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
 * Un abono extraordinario cubre primero lo exigible y luego PREPAGA CAPITAL
 * de las cuotas futuras, empezando por la siguiente.
 *
 * ── El defecto que esto corrige ─────────────────────────────────────────────
 *
 * Un abono de $300.000 sobre un credito de cuotas de $40.000 se repartia por
 * la cascada normal y dejaba SIETE cuotas futuras en PAGADA, la octava en
 * PARCIAL y al cliente «al dia» hasta febrero del año siguiente: el cobrador
 * dejaba de visitarlo y la jornada daba por cumplidas obligaciones que todavia
 * no habian nacido. Reproducido contra la API del entorno aislado antes de
 * tocar nada.
 *
 * ── Lo que hace ahora ───────────────────────────────────────────────────────
 *
 * Dos fases, y la frontera es la FECHA EFECTIVA del abono:
 *
 *  1. Las cuotas EXIGIBLES -las que vencen ese dia o antes- se cubren con la
 *     cascada normal (mora -> interes -> capital). Es dinero que ya se debia.
 *
 *  2. Lo que sobre es un PREPAGO DE CAPITAL y se aplica desde la PRIMERA
 *     cuota futura hacia adelante: el dinero adelanta la cuota siguiente
 *     (y si la cubre, la que sigue), que queda paga antes de tiempo.
 *     Decision del negocio, aprobada explicitamente.
 *
 * ── El interes no corrido se condona ────────────────────────────────────────
 *
 * El interes de Credisur es plano: se calcula una vez al abrir el credito y se
 * reparte entre las cuotas. Quien paga por adelantado no debe el interes de
 * la parte que ya cubrio, asi que al adelantar capital de una cuota se le
 * quita su parte de interes proporcional y el abono solo tiene que cubrir
 * su CAPITAL. Tambien aprobada explicitamente.
 *
 * No hay asiento contable por esa condonacion: la cartera contable (1.3.1) se
 * carga con el CAPITAL -`montoFinanciado` es `prestamo.monto`-, y el interes
 * se reconoce como ingreso (3.1) a medida que se cobra. Condonar interes que
 * nunca se reconocio no mueve ninguna cuenta.
 *
 * Invariantes que se conservan, y por que importan:
 *  - la suma de los `detalles` del pago es exactamente el dinero recibido;
 *  - la suma de `montoPagado` de las cuotas es exactamente ese mismo dinero
 *    (el interes condonado se descuenta del `monto` de la cuota, no se suma
 *    como si alguien lo hubiera pagado);
 *  - el saldo pendiente sigue siendo la suma de lo que falta por cobrar, por
 *    lo que hay que restarle el abono MAS el interes condonado.
 */
type DetallePagoAbono = {
  cuotaId: string;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
  interesCondonado: number;
  montoCuotaResultante?: number;
  pagadoCuotaResultante?: number;
  interesCuotaResultante?: number;
};

type AportePrepago = {
  aplicar: number;
  condonadoCuota: number;
  nuevoInteres: number;
  nuevoMonto: number;
  montoPagadoFinal: number;
  quedaPagada: boolean;
};

function aportePrepagoCuota(
  cuota: CreditoParaAplicar['cuotas'][number],
  excedente: number,
): AportePrepago | null {
  if (Number(cuota.montoInteresMora) > 0) return null;
  const cCapital = Number(cuota.montoCapital);
  const cInteres = Number(cuota.montoInteres);
  const yaPagado = Number(cuota.montoPagado);
  const pendientes = cuota.detallesPago?.length || cuota.ajustesDestino?.length
    ? partesPendientes(cuota)
    : null;
  const capitalPendiente =
    pendientes?.faltaCapital ?? cCapital - Math.min(yaPagado, cCapital);
  const interesPendiente = pendientes?.faltaInteres ?? cInteres;

  if (capitalPendiente <= 0) return null;

  const aplicar = Math.min(excedente, capitalPendiente);

  // Prorratea el interés aún no cobrado sobre el capital aún no pagado.
  const condonadoCuota = truncCop(
    (interesPendiente * aplicar) / capitalPendiente,
  );

  const nuevoInteres = cInteres - condonadoCuota;
  const nuevoMonto = cCapital + nuevoInteres;
  const nuevoMontoPagado = yaPagado + aplicar;
  const quedaPagada = truncCop(nuevoMontoPagado) >= truncCop(nuevoMonto);
  const montoPagadoFinal = quedaPagada ? nuevoMonto : nuevoMontoPagado;

  return {
    aplicar,
    condonadoCuota,
    nuevoInteres,
    nuevoMonto,
    montoPagadoFinal,
    quedaPagada,
  };
}

function aplicarPrepagoFuturas(
  cuotasBase: CreditoParaAplicar['cuotas'],
  esExigible: (cuota: CreditoParaAplicar['cuotas'][number]) => boolean,
  excedenteInicial: number,
  detallesPago: DetallePagoAbono[],
  cuotasActualizar: CuotaActualizar[],
) {
  // Fase 2: prepago de capital desde la primera cuota futura hacia adelante
  // (la siguiente cuota es la que recibe el excedente).
  const futuras = cuotasBase
    .filter((cuota) => !esExigible(cuota))
    .slice()
    .sort((a, b) => Number(a.numeroCuota) - Number(b.numeroCuota));

  let excedente = excedenteInicial;
  let capitalTotal = 0;
  let interesCondonado = 0;

  for (const cuota of futuras) {
    if (truncCop(excedente) <= 0) break;
    const aporte = aportePrepagoCuota(cuota, excedente);
    if (!aporte) continue;

    excedente -= aporte.aplicar;
    capitalTotal += aporte.aplicar;
    interesCondonado += aporte.condonadoCuota;

    detallesPago.push({
      cuotaId: cuota.id,
      monto: aporte.aplicar,
      montoCapital: aporte.aplicar,
      montoInteres: 0,
      montoInteresMora: 0,
      interesCondonado: aporte.condonadoCuota,
      ...(aporte.condonadoCuota > 0 && {
        montoCuotaResultante: aporte.nuevoMonto,
        pagadoCuotaResultante: aporte.montoPagadoFinal,
        interesCuotaResultante: aporte.nuevoInteres,
      }),
    });

    cuotasActualizar.push({
      id: cuota.id,
      montoPagado: aporte.montoPagadoFinal,
      estado: aporte.quedaPagada ? EstadoCuota.PAGADA : EstadoCuota.PARCIAL,
      monto: aporte.nuevoMonto,
      montoInteres: aporte.nuevoInteres,
    });
  }

  return { excedente, capitalTotal, interesCondonado };
}

export function calcularAplicacionAbono(
  prestamo: CreditoParaAplicar,
  montoTotal: number,
  fechaEfectiva: Date,
) {
  const cuotasBase = prestamo.cuotas || [];
  const { endDate: finDelDia } = getBogotaStartEndOfDayFromKey(
    getBogotaDayKey(fechaEfectiva),
  );

  const esExigible = (cuota: CreditoParaAplicar['cuotas'][number]) =>
    new Date(
      cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
    ).getTime() <= finDelDia.getTime();

  const exigibles = cuotasBase.filter(esExigible);
  const plan = aplicarCascadaEnCuotas(exigibles, montoTotal);

  const detallesPago: DetallePagoAbono[] = plan.detallesPago.map((detalle) => ({
    ...detalle,
    interesCondonado: 0,
  }));
  const cuotasActualizar = plan.cuotasActualizar;

  const prepago = aplicarPrepagoFuturas(
    cuotasBase,
    esExigible,
    plan.montoRestante,
    detallesPago,
    cuotasActualizar,
  );
  const excedente = prepago.excedente;

  if (truncCop(excedente) > 0) {
    throw new BadRequestException(
      `El abono de ${formatCurrency(montoTotal)} supera lo que falta por cobrar de este crédito. ` +
        `Sobran ${formatCurrency(truncCop(excedente))} sin aplicar.`,
    );
  }

  return {
    detallesPago,
    cuotasActualizar,
    capitalTotal: plan.capitalTotal + prepago.capitalTotal,
    interesTotal: plan.interesTotal,
    moraTotal: plan.moraTotal,
    interesCondonado: truncCop(prepago.interesCondonado),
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
    return calcularAplicacionAbono(credito, monto, fecha);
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
