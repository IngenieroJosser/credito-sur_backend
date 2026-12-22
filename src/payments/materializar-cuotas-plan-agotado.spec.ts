import { planMaterializacion } from './materializar-cuotas-plan-agotado';

describe('planMaterializacion', () => {
  it('no planifica nada si el plan ya cubre el saldo', () => {
    expect(planMaterializacion(0, 180_000)).toBeNull();
    expect(planMaterializacion(-50_000, 180_000)).toBeNull();
  });

  it('reparte el saldo descubierto en cuotas del valor regular', () => {
    // Gerlin: saldo descubierto 880.000, cuota regular 220.000 → 4 cuotas.
    const plan = planMaterializacion(880_000, 220_000);
    expect(plan).toEqual({
      cantidad: 4,
      valorCuota: 220_000,
      valorAjustado: false,
    });
  });

  it('la última cuota absorbe el remanente sin cuota vacía', () => {
    // 230.000 con cuota de 180.000 → 2 cuotas (180.000 + 50.000).
    const plan = planMaterializacion(230_000, 180_000);
    expect(plan?.cantidad).toBe(2);
    expect(plan?.valorCuota).toBe(180_000);
  });

  it('ajusta el valor hacia arriba si el faltante exigiría demasiadas cuotas', () => {
    const plan = planMaterializacion(10_000_000, 1_000);
    expect(plan?.valorAjustado).toBe(true);
    expect(plan?.cantidad).toBeLessThanOrEqual(120);
    expect(plan!.cantidad * plan!.valorCuota).toBeGreaterThanOrEqual(10_000_000);
  });

  it('nunca devuelve valor de cuota menor a 1 y acota el número de cuotas', () => {
    const plan = planMaterializacion(500, 0);
    expect(plan?.valorCuota).toBeGreaterThanOrEqual(1);
    expect(plan?.cantidad).toBe(100);
    expect(plan!.cantidad * plan!.valorCuota).toBeGreaterThanOrEqual(500);
  });
});
