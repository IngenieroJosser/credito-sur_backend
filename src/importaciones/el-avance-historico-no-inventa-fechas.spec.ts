import {
  aplicarAvanceHistorico,
  construirPlanCuotas,
} from './avance-historico';
import {
  aporteDeCuotaAMeta,
  type CuotaParaMetaRecaudo,
  type PeriodoDeMeta,
} from '../reports/meta-recaudo';

/*
 * El caso que origino esto: IMP-11811948-1, un televisor importado de cartera
 * vieja. El expediente mostraba pagos del 7 y del 22 de octubre y del 6 y 21
 * de noviembre que nadie registro, y la cuota 16 con fecha 1 de octubre, o sea
 * ANTERIOR a las cuotas 13 a 15. El Excel solo trae un total abonado.
 */
describe('el avance historico no inventa fechas de cobro', () => {
  const fechas = (cantidad: number) =>
    Array.from({ length: cantidad }, (_, i) => {
      const f = new Date(Date.UTC(2026, 3, 25));
      f.setUTCDate(f.getUTCDate() + 15 * i);
      return f;
    });

  const plan = (cantidad: number, monto: number, interesTotal = 0) =>
    construirPlanCuotas({
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto,
      interesTotal,
      cantidadCuotas: cantidad,
      fechasVencimiento: fechas(cantidad),
    });

  it('ninguna cuota cubierta se queda con el vencimiento como fecha de pago', () => {
    const cuotas = plan(16, 1_440_000);

    aplicarAvanceHistorico(cuotas, 0, 1_360_000, null);

    const cubiertas = cuotas.filter((c) => c.montoPagado > 0);
    expect(cubiertas.length).toBeGreaterThan(10);
    for (const cuota of cubiertas) {
      expect(cuota.fechaPago).toBeNull();
    }
  });

  it('conserva el avance y los importes, que si estan en la fuente', () => {
    const cuotas = plan(16, 1_440_000);

    const avance = aplicarAvanceHistorico(cuotas, 0, 1_360_000, null);

    expect(avance.totalPagado).toBe(1_360_000);
    expect(avance.capitalPagado).toBe(1_360_000);
    expect(avance.montoNoAplicado).toBe(0);
    expect(cuotas.reduce((s, c) => s + c.montoPagado, 0)).toBe(1_360_000);
  });

  it('solo la ultima cuota alcanzada lleva la fecha informada del ultimo pago', () => {
    const cuotas = plan(16, 1_440_000);
    const ultimoPago = new Date(Date.UTC(2026, 9, 1));

    aplicarAvanceHistorico(cuotas, 0, 1_360_000, ultimoPago);

    const conFecha = cuotas.filter((c) => c.fechaPago !== null);
    expect(conFecha).toHaveLength(1);
    expect(conFecha[0].fechaPago).toEqual(ultimoPago);
    expect(conFecha[0].numeroCuota).toBe(16);
  });

  it('no deja fechas de pago desordenadas', () => {
    const cuotas = plan(16, 1_440_000);
    aplicarAvanceHistorico(
      cuotas,
      0,
      1_360_000,
      new Date(Date.UTC(2026, 9, 1)),
    );

    const fechasDePago = cuotas
      .filter((c) => c.fechaPago)
      .map((c) => (c.fechaPago as Date).getTime());

    expect([...fechasDePago].sort((a, b) => a - b)).toEqual(fechasDePago);
  });
});

/*
 * Al dejar de inventar la fecha, el respaldo de la meta se quedaba sin fecha y
 * cada cuota ya cobrada de cartera vieja volvia a entrar ENTERA en la meta del
 * periodo. Lo que sustituye a la fecha inventada es un dato real: el dia en
 * que se trasladó la cartera.
 */
describe('la meta no vuelve a cobrar lo que entro antes del sistema', () => {
  const periodo: PeriodoDeMeta = { inicio: '2026-12-01', fin: '2026-12-31' };
  const base: CuotaParaMetaRecaudo = {
    estado: 'PAGADA',
    monto: 90_000,
    montoPagado: 90_000,
    fechaPago: null,
    fechaVencimiento: new Date(Date.UTC(2026, 9, 7, 17, 0, 0)),
    aplicaciones: [],
  };

  it('una cuota importada y cobrada antes del traslado no aporta a la meta', () => {
    expect(
      aporteDeCuotaAMeta(
        {
          ...base,
          cargaHistoricaEn: new Date(Date.UTC(2026, 10, 28, 15, 0, 0)),
        },
        periodo,
      ),
    ).toBe(0);
  });

  it('sin fecha de traslado la cuota aporta entera: no se adivina', () => {
    expect(aporteDeCuotaAMeta(base, periodo)).toBe(90_000);
  });

  it('un traslado dentro del periodo no cuenta como cobro anterior', () => {
    expect(
      aporteDeCuotaAMeta(
        {
          ...base,
          cargaHistoricaEn: new Date(Date.UTC(2026, 11, 10, 15, 0, 0)),
        },
        periodo,
      ),
    ).toBe(90_000);
  });

  /*
   * `aplicaciones` llega ya filtrada a lo aplicado ANTES del periodo: el unico
   * llamador la consulta con `pago.fechaPago < inicio`. Cuando dice algo, manda
   * ella, porque sabe partir un abono entre dos periodos y la fecha de traslado
   * no.
   */
  it('los detalles reales mandan sobre la fecha de traslado', () => {
    expect(
      aporteDeCuotaAMeta(
        {
          ...base,
          cargaHistoricaEn: new Date(Date.UTC(2026, 10, 28, 15, 0, 0)),
          aplicaciones: [
            {
              fecha: new Date(Date.UTC(2026, 10, 30, 15, 0, 0)),
              monto: 40_000,
            },
          ],
        },
        periodo,
      ),
    ).toBe(50_000);
  });
});
