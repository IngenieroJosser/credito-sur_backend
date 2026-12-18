import { calcularInteresTotal, derivarPlazoMeses } from '../importaciones/interes-credito';
import { aplicarAvanceHistorico, construirPlanCuotas } from '../importaciones/avance-historico';
import { desglosePagosPorCuota } from './desglose-pagos-cuota';

/**
 * Consistencia con la importación real: estos casos salen de la hoja
 * «Créditos de dinero» del Excel de producción (todos HISTORICA, tasa 20%,
 * «Interés simple»). Se reconstruye el plan con las MISMAS funciones que usa
 * la carga (`construirPlanCuotas` + `aplicarAvanceHistorico`) y se verifica
 * que el desglose que ahora expone `getLoanById` por cuota reproduce
 * exactamente el capital/interés pagado que la importación calculó.
 */

// [monto, frecuencia, cantidadCuotas, totalAbonado] — filas 10, 14, 16 y 17
// de «Créditos de dinero» en «Credisur importación de producción..xlsx».
const CASOS_EXCEL: ReadonlyArray<readonly [number, string, number, number]> = [
  [2_500_000, 'QUINCENAL', 7, 1_160_000],
  [1_500_000, 'MENSUAL', 2, 900_000],
  [1_200_000, 'QUINCENAL', 6, 267_000],
  [1_000_000, 'QUINCENAL', 4, 200_000],
];

const FECHAS = Array.from({ length: 120 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)));

describe('desglosePagosPorCuota — consistencia con la importación', () => {
  it.each(CASOS_EXCEL)(
    'monto %i %s x%s abonado %i reproduce el reparto de la carga',
    (monto, frecuencia, cantidadCuotas, abonado) => {
      const plazoMeses = derivarPlazoMeses(cantidadCuotas, frecuencia);
      const interesTotal = calcularInteresTotal(
        'INTERES_SIMPLE', monto, 20, plazoMeses,
      );
      const plan = construirPlanCuotas({
        tipoAmortizacion: 'INTERES_SIMPLE',
        monto,
        interesTotal,
        cantidadCuotas,
        fechasVencimiento: FECHAS,
      });
      aplicarAvanceHistorico(plan, 0, abonado, null);

      const desglose = desglosePagosPorCuota(
        plan.map((c) => ({
          id: `c${c.numeroCuota}`,
          montoCapital: c.montoCapital,
          montoInteres: c.montoInteres,
          montoPagado: c.montoPagado,
        })),
        [],
        [],
      );

      for (const c of plan) {
        const d = desglose.get(`c${c.numeroCuota}`)!;
        expect(d.capitalPagado).toBe(c.capitalPagado);
        expect(d.interesPagado).toBe(c.interesPagado);
        expect(d.interesMoraPagado).toBe(0);
      }
      // Y el total por cuota no puede pasar de lo abonado en esa cuota.
      for (const c of plan) {
        const d = desglose.get(`c${c.numeroCuota}`)!;
        expect(d.capitalPagado + d.interesPagado + d.interesMoraPagado)
          .toBeLessThanOrEqual(c.montoPagado);
      }
    },
  );
});
