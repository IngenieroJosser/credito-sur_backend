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

export interface AjusteConOrigenYDestino extends AjusteParaDesglose {
  cuotaOrigenId: string | null;
  tratamiento: string;
}

export interface ExcedentesDeCuota {
  excedenteEnviado: number;
  excedentesEnviados: Array<{
    numeroCuotaDestino: number | null;
    monto: number;
    tratamiento: string;
  }>;
  excedenteRecibido: number;
  excedentesRecibidos: Array<{
    numeroCuotaOrigen: number | null;
    monto: number;
    tratamiento: string;
  }>;
}

/**
 * Resume por cuota los excedentes enviados hacia otras cuotas (o saldo a
 * favor) y los recibidos desde cuotas anteriores, para que el plan de pagos
 * muestre tanto lo abonado exacto a la cuota como el excedente que dio el
 * cliente.
 */
export function enriquecerExcedentesPorCuota(
  cuotas: readonly { id: string; numeroCuota: number }[],
  ajustes: readonly AjusteConOrigenYDestino[],
): Map<string, ExcedentesDeCuota> {
  const resultado = new Map<string, ExcedentesDeCuota>();
  if (!ajustes.length) return resultado;

  const numeroPorId = new Map(cuotas.map((c) => [c.id, c.numeroCuota]));
  const obtener = (id: string): ExcedentesDeCuota => {
    let actual = resultado.get(id);
    if (!actual) {
      actual = {
        excedenteEnviado: 0,
        excedentesEnviados: [],
        excedenteRecibido: 0,
        excedentesRecibidos: [],
      };
      resultado.set(id, actual);
    }
    return actual;
  };

  for (const a of ajustes) {
    const monto = num(a.monto);
    if (monto <= 0) continue;
    if (a.cuotaOrigenId) {
      const origen = obtener(a.cuotaOrigenId);
      origen.excedenteEnviado += monto;
      origen.excedentesEnviados.push({
        numeroCuotaDestino: a.cuotaDestinoId
          ? (numeroPorId.get(a.cuotaDestinoId) ?? null)
          : null,
        monto,
        tratamiento: a.tratamiento,
      });
    }
    if (a.cuotaDestinoId) {
      const destino = obtener(a.cuotaDestinoId);
      destino.excedenteRecibido += monto;
      destino.excedentesRecibidos.push({
        numeroCuotaOrigen: a.cuotaOrigenId
          ? (numeroPorId.get(a.cuotaOrigenId) ?? null)
          : null,
        monto,
        tratamiento: a.tratamiento,
      });
    }
  }
  return resultado;
}
