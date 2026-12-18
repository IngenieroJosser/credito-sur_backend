/**
 * Desglose de lo pagado por cuota: capital, interés y mora.
 *
 * En cartera histórica importada las cuotas "pagadas" no tienen DetallePago:
 * la carga repartió el total abonado en orden y ese reparto se guardó solo
 * como `montoPagado`. La importación (`avance-historico`) cubrió cada cuota
 * en orden interés → capital (nunca mora), así que el mismo reparto es
 * derivable de forma determinista al leer: es lo que muestran las tarjetas
 * de capital/interés pagado del crédito.
 *
 * El dinero REAL siempre manda: DetallePago y AjusteCuota (excedentes
 * aplicados) traen sus propios componentes y no se mezclan con el supuesto.
 * Solo la parte de `montoPagado` que no tiene rastro real se reparte con la
 * regla histórica.
 */

import { Prisma } from '@prisma/client';

/** Prisma devuelve Decimal; los tests y otros llamadores pueden usar number. */
type Monto = Prisma.Decimal | number | string | null | undefined;

export interface CuotaParaDesglose {
  id: string;
  montoCapital: Monto;
  montoInteres: Monto;
  montoPagado: Monto;
}

export interface ComponentePago {
  cuotaId: string;
  monto: Monto;
  montoCapital: Monto;
  montoInteres: Monto;
  montoInteresMora: Monto;
}

export interface AjusteParaDesglose {
  cuotaDestinoId: string | null;
  monto: Monto;
  montoCapital: Monto;
  montoInteres: Monto;
  montoInteresMora: Monto;
}

export interface DesgloseCuota {
  capitalPagado: number;
  interesPagado: number;
  interesMoraPagado: number;
}

const num = (v: unknown) => Number(v ?? 0) || 0;

/**
 * Reparte el abonado sin rastro real con la regla de la importación:
 * primero el interés pactado de la cuota, luego el capital. La mora nunca
 * se cubre con abonos supuestos (la carga histórica no genera mora).
 */
function repartirAbonadoSupuesto(
  cuota: CuotaParaDesglose,
  supuesto: number,
): Pick<DesgloseCuota, 'capitalPagado' | 'interesPagado'> {
  const interes = Math.min(supuesto, num(cuota.montoInteres));
  const capital = Math.min(supuesto - interes, num(cuota.montoCapital));
  return { interesPagado: interes, capitalPagado: capital };
}

export function desglosePagosPorCuota(
  cuotas: readonly CuotaParaDesglose[],
  detalles: readonly ComponentePago[],
  ajustes: readonly AjusteParaDesglose[],
): Map<string, DesgloseCuota> {
  const realPorCuota = new Map<
    string,
    { total: number; capital: number; interes: number; mora: number }
  >();
  const acumular = (
    cuotaId: string | null | undefined,
    d: ComponentePago | AjusteParaDesglose,
  ) => {
    if (!cuotaId) return;
    const actual = realPorCuota.get(cuotaId) ?? {
      total: 0, capital: 0, interes: 0, mora: 0,
    };
    actual.total += num(d.monto);
    actual.capital += num(d.montoCapital);
    actual.interes += num(d.montoInteres);
    actual.mora += num(d.montoInteresMora);
    realPorCuota.set(cuotaId, actual);
  };
  for (const d of detalles) acumular(d.cuotaId, d);
  for (const a of ajustes) acumular(a.cuotaDestinoId, a);

  const resultado = new Map<string, DesgloseCuota>();
  for (const cuota of cuotas) {
    const real = realPorCuota.get(cuota.id) ?? {
      total: 0, capital: 0, interes: 0, mora: 0,
    };
    const supuesto = Math.max(0, num(cuota.montoPagado) - real.total);
    const reparto = repartirAbonadoSupuesto(cuota, supuesto);
    resultado.set(cuota.id, {
      capitalPagado: real.capital + reparto.capitalPagado,
      interesPagado: real.interes + reparto.interesPagado,
      interesMoraPagado: real.mora,
    });
  }
  return resultado;
}
