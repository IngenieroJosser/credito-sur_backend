import { desglosePagosPorCuota } from './desglose-pagos-cuota';

const cuota = (id: string, capital: number, interes: number, pagado: number) => ({
  id, montoCapital: capital, montoInteres: interes, montoPagado: pagado,
});

const detalle = (cuotaId: string, monto: number, capital = 0, interes = 0, mora = 0) => ({
  cuotaId, monto, montoCapital: capital, montoInteres: interes, montoInteresMora: mora,
});

describe('desglosePagosPorCuota', () => {
  it('reparte el abonado supuesto interés primero y luego capital, como la importación', () => {
    // Cuota de $100.000: $20.000 interés + $80.000 capital, abonada completa.
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 100_000)],
      [],
      [],
    );
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 80_000, interesPagado: 20_000, interesMoraPagado: 0,
    });
  });

  it('un abono parcial que no alcanza el interés se imputa todo a interés', () => {
    // Abonó $10.000 de una cuota de $20.000 interés + $80.000 capital.
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 10_000)],
      [],
      [],
    );
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 0, interesPagado: 10_000, interesMoraPagado: 0,
    });
  });

  it('un abono parcial que cubre el interés y parte del capital', () => {
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 50_000)],
      [],
      [],
    );
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 30_000, interesPagado: 20_000, interesMoraPagado: 0,
    });
  });

  it('el dinero real (DetallePago) manda y el supuesto solo cubre el resto', () => {
    // Cuota con $40.000 reales (capital) + $10.000 supuestos sobre obligación
    // de $20.000 interés + $80.000 capital. El supuesto cubre interés primero:
    // 10.000 de interés, 0 de capital extra.
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 50_000)],
      [detalle('c1', 40_000, 40_000, 0, 0)],
      [],
    );
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 40_000, interesPagado: 10_000, interesMoraPagado: 0,
    });
  });

  it('los excedentes aplicados (AjusteCuota) cuentan como dinero real, no supuesto', () => {
    // El excedente aplicó $30.000 con desglose propio; el resto del
    // montoPagado es abonado supuesto.
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 60_000)],
      [],
      [{
        cuotaDestinoId: 'c1', monto: 30_000,
        montoCapital: 5_000, montoInteres: 25_000, montoInteresMora: 0,
      }],
    );
    // supuesto = 60.000 - 30.000 = 30.000 → interés 20.000 + capital 10.000
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 15_000, interesPagado: 45_000, interesMoraPagado: 0,
    });
  });

  it('la mora solo viene de pagos reales; el supuesto nunca la cubre', () => {
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 100_000)],
      [detalle('c1', 15_000, 10_000, 0, 5_000)],
      [],
    );
    // real: 10k cap + 5k mora; supuesto: 85.000 → 20k interés + 65k capital
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 75_000, interesPagado: 20_000, interesMoraPagado: 5_000,
    });
  });

  it('una cuota sin abono queda en cero y los ajustes sin destino se ignoran', () => {
    const mapa = desglosePagosPorCuota(
      [cuota('c1', 80_000, 20_000, 0), cuota('c2', 50_000, 0, 50_000)],
      [],
      [{
        cuotaDestinoId: null, monto: 10_000,
        montoCapital: 10_000, montoInteres: 0, montoInteresMora: 0,
      }],
    );
    expect(mapa.get('c1')).toEqual({
      capitalPagado: 0, interesPagado: 0, interesMoraPagado: 0,
    });
    // Crédito de artículo: sin interés, todo el abono es capital.
    expect(mapa.get('c2')).toEqual({
      capitalPagado: 50_000, interesPagado: 0, interesMoraPagado: 0,
    });
  });
});
