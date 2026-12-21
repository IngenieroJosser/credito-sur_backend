import {
  prepararCorreccionFinanciera,
  type BaseFinancieraHistorica,
} from './ajuste-financiero-historico';

/**
 * La importación asume que el cliente pagó las cuotas "perfectas": `montoPagado`,
 * `estado` y la única `fechaPago` son una distribución del total abonado, no
 * pagos uno a uno. Corregir el precio o el capital cambia el tamaño de cada
 * cuota y corre la frontera del abonado — eso NO es una contradicción: es la
 * corrección honesta, y la vista previa la muestra antes de confirmar.
 */

const CUOTA = 100_000;
const FECHA_PAGO = '2025-01-10T15:00:00.000Z';

function baseConAbonoSupuesto(): BaseFinancieraHistorica {
  return {
    ficha: {
      monto: 300_000,
      precio: 400_000,
      inicial: 100_000,
      saldo: 150_000,
      pagado: 150_000,
      capitalPagado: 150_000,
      margen: null,
    },
    costo: null,
    tieneContabilidadDirecta: false,
    tieneInteresOMora: false,
    pagos: [],
    cuotas: [0, 1, 2].map((i) => ({
      id: `cuota-${i + 1}`,
      numero: i + 1,
      vence: `2025-0${i + 2}-10T15:00:00.000Z`,
      monto: CUOTA,
      capital: CUOTA,
      // El pool de 150.000 cubrió la cuota 1 entera y la mitad de la 2; la
      // fecha del último abono informado quedó sobre la cuota 2.
      pagado: i === 0 ? CUOTA : i === 1 ? 50_000 : 0,
      estado: i === 0 ? 'PAGADA' : i === 1 ? 'PARCIAL' : 'PENDIENTE',
      fechaPago: i === 1 ? FECHA_PAGO : null,
    })),
  };
}

const creditoBase = {
  tipo: 'ARTICULO',
  estado: 'ACTIVO',
  fechaCarga: '2025-01-01T00:00:00.000Z',
};

describe('prepararCorreccionFinanciera con datos supuestos por la importación', () => {
  it('redistribuye el abonado al crecer la cuota y mueve la fecha del último pago', () => {
    // Precio 400.000 → 450.000: el capital sube a 350.000 y cada cuota queda
    // en ~116.667. El pool de 100.000 nuevos abonos ya no alcanza la cuota 2:
    // la fecha del último pago se mueve a la última cuota con abonado.
    const plan = prepararCorreccionFinanciera(
      creditoBase,
      baseConAbonoSupuesto(),
      { precio: 450_000, inicial: 100_000, abonosPosterioresALaInicial: 100_000 },
      '2026-12-10',
    );

    const [primera, segunda, tercera] = plan.cambios.map((c) => c.despues);
    expect(primera.pagado).toBe(100_000);
    expect(primera.estado).toBe('PARCIAL');
    expect(primera.fechaPago).toBe(FECHA_PAGO);
    expect(segunda.pagado).toBe(0);
    expect(segunda.estado).toBe('PENDIENTE');
    expect(segunda.fechaPago).toBeNull();
    expect(tercera.pagado).toBe(0);
    expect(tercera.estado).toBe('PENDIENTE');
    expect(plan.despues.saldo).toBe(250_000);
    expect(plan.despues.pagado).toBe(100_000);
  });

  it('conserva la fecha cuando la frontera del abonado no se mueve', () => {
    const plan = prepararCorreccionFinanciera(
      creditoBase,
      baseConAbonoSupuesto(),
      { precio: 400_000, inicial: 100_000, abonosPosterioresALaInicial: 150_000 },
      '2026-12-10',
    );
    expect(plan.cambios[1].despues.fechaPago).toBe(FECHA_PAGO);
    expect(plan.cambios[1].despues.pagado).toBe(50_000);
  });

  it('conserva el estado PRORROGADA de una cuota que sigue debiendo', () => {
    const base = baseConAbonoSupuesto();
    base.cuotas[2].estado = 'PRORROGADA';
    base.cuotas[2].prorroga = '2026-02-10T15:00:00.000Z';
    const plan = prepararCorreccionFinanciera(
      creditoBase,
      base,
      { precio: 400_000, inicial: 100_000, abonosPosterioresALaInicial: 150_000 },
      '2026-12-10',
    );
    // La prórroga es estado de calendario: sobrevive a la redistribución del
    // abonado aunque la cuota quede pendiente otra vez.
    expect(plan.cambios[2].despues.estado).toBe('PRORROGADA');
    expect(plan.cambios[2].despues.prorroga).toBe('2026-02-10T15:00:00.000Z');
  });

  it('una cuota pagada con pago real puede quedar parcial, pero nunca por encima de lo recibido', () => {
    const base = baseConAbonoSupuesto();
    base.pagos = [{
      monto: 60_000,
      valido: true,
      detalles: [{ cuotaId: 'cuota-1', capital: 60_000 }],
    }];
    // 60.000 reales + 100.000 del pool sobre una cuota de ~116.667: el pago
    // real más el supuesto supera la obligación → sí es excedente real.
    expect(() => prepararCorreccionFinanciera(
      creditoBase,
      base,
      { precio: 450_000, inicial: 100_000, abonosPosterioresALaInicial: 100_000 },
      '2026-12-10',
    )).toThrow(/supera la nueva obligación/);
  });

  it('tolera que los abonos previos superen el monto a financiar dejando saldo en cero', () => {
    const plan = prepararCorreccionFinanciera(
      creditoBase,
      baseConAbonoSupuesto(),
      { precio: 4_900_000, inicial: 1_000_000, abonosPosterioresALaInicial: 4_120_000 },
      '2026-12-10',
    );
    expect(plan.despues.monto).toBe(3_900_000);
    expect(plan.despues.saldo).toBe(0);
    expect(plan.despues.pagado).toBe(3_900_000);
    expect(plan.cambios.every((c) => c.despues.estado === 'PAGADA')).toBe(true);
  });
});
