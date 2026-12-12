import { getBogotaDayKey } from '../../utils/date-utils';
import { construirTablaCuotas, TIPO_AMORTIZACION_POR_DEFECTO } from '../interes-credito';
import { instanteHistorico } from './calendario-historico';

interface ImportesFicha {
  monto: number;
  precio: number | null;
  inicial: number;
  saldo: number;
  pagado: number;
  capitalPagado: number;
  margen: number | null;
}

interface ImportesCuota {
  id: string;
  numero: number;
  vence: string;
  monto: number;
  capital: number;
  pagado: number;
  estado: string;
  fechaPago: string | null;
}

export interface BaseFinancieraHistorica {
  ficha: ImportesFicha;
  costo: number | null;
  cuotas: ImportesCuota[];
  tieneContabilidadDirecta: boolean;
  tieneInteresOMora: boolean;
  pagos: { monto: number; valido: boolean; detalles: { cuotaId: string; capital: number }[] }[];
}

export interface CondicionesArticuloConfirmadas {
  precio: number;
  inicial: number;
  abonosPosterioresALaInicial: number;
}

export function prepararCorreccionFinanciera(
  credito: {
    tipo: string; estado: string; fechaCarga: string | null;
    ajustesConocidos: boolean;
  },
  base: BaseFinancieraHistorica,
  condiciones: CondicionesArticuloConfirmadas,
  hoyBogota: string,
) {
  if (credito.tipo !== 'ARTICULO' || !credito.fechaCarga ||
      !['BORRADOR', 'ACTIVO', 'EN_MORA'].includes(credito.estado) ||
      credito.ajustesConocidos || base.tieneContabilidadDirecta || base.tieneInteresOMora) {
    throw new Error('El crédito no admite un ajuste directo de importación: revise contrato, ajustes y contabilidad.');
  }
  const { precio, inicial, abonosPosterioresALaInicial: historico } = condiciones;
  const monto = precio - inicial;
  if (![precio, inicial, historico].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 9_999_999_999) ||
      monto <= 0 || historico > monto || base.cuotas.length < 1 || base.cuotas.length > 3600) {
    throw new Error('Las condiciones confirmadas no forman una obligación válida.');
  }
  const anterior = construirTablaCuotas(TIPO_AMORTIZACION_POR_DEFECTO, base.ficha.monto, 0, base.cuotas.length);
  const cuotasPorId = new Map(base.cuotas.map(c => [c.id, c]));
  if (base.cuotas.some((c, i) => c.numero !== i + 1 ||
      c.monto !== anterior[i].monto || c.capital !== c.monto ||
      !Number.isSafeInteger(c.pagado) || c.pagado < 0 || c.pagado > c.monto ||
      !['PENDIENTE', 'VENCIDA', 'PARCIAL', 'PAGADA'].includes(c.estado))) {
    throw new Error('El plan persistido no coincide con el capital original; no se van a reinterpretar ajustes previos.');
  }
  const realPorCuota = new Map<string, number>();
  for (const pago of base.pagos) {
    if (!pago.valido || pago.detalles.reduce((s, d) => s + d.capital, 0) !== pago.monto ||
        pago.detalles.some(d => !cuotasPorId.has(d.cuotaId) || !Number.isSafeInteger(d.capital) || d.capital <= 0)) {
      throw new Error('Un pago posterior no está conciliado con sus propias cuotas.');
    }
    for (const d of pago.detalles) realPorCuota.set(d.cuotaId, (realPorCuota.get(d.cuotaId) ?? 0) + d.capital);
  }
  const real = [...realPorCuota.values()].reduce((s, v) => s + v, 0);
  const aplicadoAntes = base.cuotas.reduce((s, c) => s + c.pagado, 0);
  if (base.cuotas.some(c => (realPorCuota.get(c.id) ?? 0) > c.pagado) ||
      aplicadoAntes !== base.ficha.pagado || aplicadoAntes !== base.ficha.capitalPagado ||
      base.ficha.saldo !== base.ficha.monto - aplicadoAntes) {
    throw new Error('Los acumulados existentes no concilian con los pagos y las cuotas; no se reescribieron.');
  }
  const plan = construirTablaCuotas(TIPO_AMORTIZACION_POR_DEFECTO, monto, 0, base.cuotas.length);
  if (plan.some(c => c.monto <= 0 || c.monto > 99_999_999)) {
    throw new Error('El plan propuesto no cabe en cuotas válidas en pesos.');
  }
  let porAplicar = historico;
  const cambios = base.cuotas.map((antes, i) => {
    const cuota = plan[i].monto;
    const abonoHistorico = Math.min(cuota, porAplicar);
    porAplicar -= abonoHistorico;
    const pagoReal = realPorCuota.get(antes.id) ?? 0;
    const pagado = abonoHistorico + pagoReal;
    if (pagado > cuota || (antes.estado === 'PAGADA' && pagoReal > 0 && pagado < cuota) ||
        (antes.fechaPago !== null && pagado === 0)) {
      throw new Error('La propuesta contradice un pago, abono o fecha de pago ya registrada.');
    }
    const vencimiento = getBogotaDayKey(instanteHistorico(antes.vence));
    if (!vencimiento ||
        (vencimiento <= hoyBogota && cuota - pagado > antes.monto - antes.pagado)) {
      throw new Error('La propuesta aumentaría deuda retroactiva en una cuota vencida o exigible.');
    }
    let estado = 'PENDIENTE';
    if (pagado === cuota) estado = 'PAGADA';
    else if (pagado > 0) estado = 'PARCIAL';
    else if (antes.estado === 'VENCIDA') estado = 'VENCIDA';
    return { antes, despues: { ...antes, monto: cuota, capital: cuota, pagado, estado }, pagoReal, abonoHistorico };
  });
  const pagado = historico + real;
  const saldo = monto - pagado;
  if (saldo === 0 && credito.estado !== 'BORRADOR') {
    throw new Error('El ajuste requiere un cierre de crédito con autorización separada.');
  }
  if (saldo < 0 || porAplicar !== 0) throw new Error('La obligación no puede contener un exceso de pago.');
  const despues: ImportesFicha = {
    monto, precio, inicial, saldo, pagado, capitalPagado: pagado,
    margen: base.costo === null ? null : precio - base.costo,
  };
  return {
    antes: base.ficha,
    despues,
    cambios,
    abonadoHistoricoAntes: aplicadoAntes - real,
    abonadoHistoricoDespues: historico,
    pagosPosterioresConservados: real,
  };
}
