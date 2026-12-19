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
  /** Fecha efectiva de la prórroga registrada, si la cuota la tiene. */
  prorroga?: string | null;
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
  cuotas?: number;
}

/**
 * La importación solo conoce UNA fecha de pago: la del último abono
 * informado, puesta sobre la última cuota que el pool alcanzó. Cuando la
 * corrección mueve esa frontera —el pool cubre menos o más cuotas— la fecha
 * tiene que seguir al dinero: se mueve a la última cuota que quedó con
 * abonado, y si ninguna la tiene se limpia. Sin esto quedaría una cuota con
 * `fechaPago` y `montoPagado` en cero, o el último pago "fechado" en una
 * cuota que ya no fue la última abonada.
 *
 * Solo toca cuotas cuyo abonado es histórico (supuesto): una cuota con pago
 * real siempre tiene `pagado > 0`, así que su fecha nunca se mueve.
 */
function reconciliarFechasPago(
  cambios: { antes: ImportesCuota; despues: { fechaPago: string | null; pagado: number } }[],
) {
  const huerfanas = cambios.filter(
    (c) => c.despues.pagado === 0 && c.despues.fechaPago !== null,
  );
  if (huerfanas.length === 0) return;
  const fecha = huerfanas
    .map((c) => c.despues.fechaPago!)
    .sort((a, b) => a.localeCompare(b))
    .at(-1)!;
  for (const c of cambios) {
    if (c.despues.pagado === 0) c.despues.fechaPago = null;
  }
  const ultimaAbonada = [...cambios].reverse().find((c) => c.despues.pagado > 0);
  if (ultimaAbonada && !ultimaAbonada.despues.fechaPago) {
    ultimaAbonada.despues.fechaPago = fecha;
  }
}

export function prepararCorreccionFinanciera(
  credito: {
    tipo: string; estado: string; fechaCarga: string | null;
  },
  base: BaseFinancieraHistorica,
  condiciones: CondicionesArticuloConfirmadas,
  hoyBogota: string,
) {
  /*
   * Las prórrogas y reprogramaciones ya no bloquean: son datos de fecha que
   * la cuota conserva (`extensionId`, `fechaVencimientoProrroga`), no
   * importes. Los bloques que quedan sí protegen dinero: contabilidad
   * directa, interés o mora registrados (la redistribución no los carga) y
   * la conciliación estructural de más abajo.
   */
  if (credito.tipo !== 'ARTICULO' || !credito.fechaCarga ||
      !['BORRADOR', 'ACTIVO', 'EN_MORA'].includes(credito.estado) ||
      base.tieneContabilidadDirecta || base.tieneInteresOMora) {
    throw new Error('El crédito no admite un ajuste directo de importación: revise contrato, ajustes y contabilidad.');
  }
  const { precio, inicial, abonosPosterioresALaInicial: historico } = condiciones;
  const monto = precio - inicial;
  if (![precio, inicial, historico].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 9_999_999_999) ||
      monto <= 0 || historico > monto || base.cuotas.length < 1 || base.cuotas.length > 3600) {
    throw new Error('Las condiciones confirmadas no forman una obligación válida.');
  }
  /*
   * El plan persistido no tiene por qué ser el repartido "perfecto" en
   * pesos: una edición administrativa previa puede haber movido montos de
   * cuotas conservadas o futuro. Lo que sí debe cuadrar es la estructura:
   * numeración corrida, capital = monto (artículo sin interés ni mora, ya
   * validado arriba), abonado dentro de la obligación y la suma de las
   * cuotas igual al capital del crédito. Sin esa última igualdad el pool
   * de abonos no se podría reinterpretar sobre una base conocida.
   */
  const sumaCuotas = base.cuotas.reduce((s, c) => s + c.monto, 0);
  if (base.cuotas.some((c, i) => c.numero !== i + 1 ||
      c.capital !== c.monto ||
      !Number.isSafeInteger(c.pagado) || c.pagado < 0 || c.pagado > c.monto ||
      !['PENDIENTE', 'VENCIDA', 'PARCIAL', 'PAGADA', 'PRORROGADA'].includes(c.estado)) ||
      sumaCuotas !== base.ficha.monto) {
    throw new Error('El plan persistido no concilia con el capital registrado; no se van a reinterpretar ajustes previos.');
  }
  const cuotasPorId = new Map(base.cuotas.map(c => [c.id, c]));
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
  /*
   * El plan pedido puede ser más corto que el persistido: las cuotas que
   * sobren se eliminan (el calendario verifica antes que no tengan
   * historial) y el capital se reparte solo entre las que quedan.
   */
  const totalCuotas = Number.isInteger(condiciones.cuotas) && condiciones.cuotas! >= 1
    ? Math.min(condiciones.cuotas!, base.cuotas.length)
    : base.cuotas.length;
  const plan = construirTablaCuotas(TIPO_AMORTIZACION_POR_DEFECTO, monto, 0, totalCuotas);
  if (plan.some(c => c.monto <= 0 || c.monto > 99_999_999)) {
    throw new Error('El plan propuesto no cabe en cuotas válidas en pesos.');
  }
  let porAplicar = historico;
  const cambios = base.cuotas.map((antes, i) => {
    const propuesto = plan[i];
    const pagoReal = realPorCuota.get(antes.id) ?? 0;
    if (!propuesto) {
      // La cuota queda fuera del plan acortado: se conserva el antes para
      // que el calendario la elimine; el dinero real nunca se pierde aquí.
      return { antes, despues: { ...antes, pagado: pagoReal, fechaPago: null }, pagoReal, abonoHistorico: 0 };
    }
    const cuota = propuesto.monto;
    const abonoHistorico = Math.min(cuota, porAplicar);
    porAplicar -= abonoHistorico;
    const pagado = abonoHistorico + pagoReal;
    // Solo un pago REAL puede quedar por encima de la nueva cuota: eso es
    // dinero recibido de más y necesita el tratamiento de excedente, que
    // esta corrección no tiene. El abonado histórico es un supuesto de la
    // importación —se redistribuye en orden— así que nunca lo supera.
    if (pagado > cuota) {
      throw new Error('Un abono real ya registrado supera la nueva obligación de la cuota.');
    }
    /*
     * Lo que la importación asumió NO es intocable: `montoPagado`, `estado`
     * y `fechaPago` de cada cuota son una distribución del total abonado,
     * no pagos uno a uno. Si la nueva cuota es más grande, el mismo pool
     * cubre menos cuotas y la frontera del abonado se corre — una cuota
     * que figuraba pagada puede quedar parcial o pendiente, y eso es la
     * corrección honesta, visible en la vista previa antes de confirmar.
     * Lo único que sí era contradictorio —fecha de pago sin dinero detrás,
     * o una cuota realmente pagada que quedaba por debajo de un pago real—
     * se reconcilia abajo, en `reconciliarFechasPago`.
     */
    const vencimiento = getBogotaDayKey(instanteHistorico(antes.vence));
    if (!vencimiento) {
      throw new Error('La propuesta tiene un vencimiento que no se puede leer.');
    }
    let estado = 'PENDIENTE';
    if (pagado === cuota) estado = 'PAGADA';
    // La prórroga es un estado de calendario, no de pago: se conserva aunque
    // la cuota siga debiendo (la extensión sigue apuntando a la misma cuota).
    else if (antes.estado === 'PRORROGADA') estado = 'PRORROGADA';
    else if (pagado > 0) estado = 'PARCIAL';
    else if (antes.estado === 'VENCIDA') estado = 'VENCIDA';
    return { antes, despues: { ...antes, monto: cuota, capital: cuota, pagado, estado }, pagoReal, abonoHistorico };
  });
  reconciliarFechasPago(cambios);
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
