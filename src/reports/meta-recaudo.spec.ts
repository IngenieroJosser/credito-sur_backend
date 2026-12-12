/**
 * La meta de recaudo del periodo, caso por caso.
 *
 * El caso de las cinco cuotas es una prueba de REGRESION del acuerdo: meta
 * 730.000, recaudo 100.000, eficiencia 13,6986 %. No esta aqui como numero
 * magico: se arma de las cinco cuotas y sale de la regla.
 */
import {
  aporteDeCuotaAMeta,
  claveDeDiaBogota,
  computeEficienciaRecaudo,
  computeMetaRecaudoPeriodo,
  fechaEfectivaDeCuota,
  type CuotaParaMetaRecaudo,
  type PeriodoDeMeta,
} from './meta-recaudo';

const MARZO: PeriodoDeMeta = { inicio: '2026-03-01', fin: '2026-03-31' };

/** El caso acordado: cinco cuotas, una de cada situacion. */
const CINCO_CUOTAS: CuotaParaMetaRecaudo[] = [
  // Mora de enero, impaga: sigue siendo obligacion en marzo.
  { estado: 'VENCIDA', fechaVencimiento: '2026-01-15', monto: 300_000 },
  // Vence en marzo y se le abono dentro del periodo: entra BRUTA.
  {
    estado: 'PARCIAL',
    fechaVencimiento: '2026-03-10',
    monto: 200_000,
    montoPagado: 100_000,
    fechaPago: '2026-03-12',
    aplicaciones: [{ fecha: '2026-03-12', monto: 100_000 }],
    montoInteresMora: 24_000,
  } as CuotaParaMetaRecaudo,
  // Vencio en febrero y se cobro en marzo: entra BRUTA, porque la meta es lo
  // que habia que cobrar antes de cobrar.
  {
    estado: 'PAGADA',
    fechaVencimiento: '2026-02-10',
    fechaPago: '2026-03-05',
    monto: 180_000,
    montoPagado: 180_000,
    aplicaciones: [{ fecha: '2026-03-05', monto: 180_000 }],
  },
  // Prorrogada a abril: sale del periodo.
  {
    estado: 'PRORROGADA',
    fechaVencimiento: '2026-03-20',
    fechaVencimientoProrroga: '2026-04-20',
    monto: 120_000,
  },
  { estado: 'PENDIENTE', fechaVencimiento: '2026-03-25', monto: 50_000 },
];

describe('el caso acordado, como regresion', () => {
  it('da meta 730.000 y eficiencia 13,6986 % con recaudo 100.000', () => {
    const meta = computeMetaRecaudoPeriodo(CINCO_CUOTAS, MARZO);
    expect(meta).toBe(730_000);

    const eficiencia = computeEficienciaRecaudo(100_000, meta);
    expect(eficiencia).toBeCloseTo(13.6986, 4);
    expect(Math.round(eficiencia as number)).toBe(14);
  });

  it('cuota a cuota, para que la cifra sea explicable', () => {
    expect(CINCO_CUOTAS.map((c) => aporteDeCuotaAMeta(c, MARZO))).toEqual([
      300_000, 200_000, 180_000, 0, 50_000,
    ]);
  });

  it('NO suma el interes de mora: son 730.000, no 754.000', () => {
    expect(computeMetaRecaudoPeriodo(CINCO_CUOTAS, MARZO)).not.toBe(754_000);
  });
});

describe('registrar un pago no encoge la meta del periodo', () => {
  const base: CuotaParaMetaRecaudo = {
    estado: 'PENDIENTE',
    fechaVencimiento: '2026-03-10',
    monto: 200_000,
  };

  it('sin cobrar, cobrada a medias y cobrada entera dan la misma meta', () => {
    const sinCobrar = computeMetaRecaudoPeriodo([base], MARZO);
    const aMedias = computeMetaRecaudoPeriodo(
      [
        {
          ...base,
          estado: 'PARCIAL',
          montoPagado: 80_000,
          fechaPago: '2026-03-11',
          aplicaciones: [{ fecha: '2026-03-11', monto: 80_000 }],
        },
      ],
      MARZO,
    );
    const entera = computeMetaRecaudoPeriodo(
      [
        {
          ...base,
          estado: 'PAGADA',
          montoPagado: 200_000,
          fechaPago: '2026-03-11',
          aplicaciones: [{ fecha: '2026-03-11', monto: 200_000 }],
        },
      ],
      MARZO,
    );
    expect([sinCobrar, aMedias, entera]).toEqual([200_000, 200_000, 200_000]);
  });

  it('lo cobrado ANTES del periodo si descuenta: eso ya no se puede volver a cobrar', () => {
    expect(
      computeMetaRecaudoPeriodo(
        [
          {
            ...base,
            estado: 'PARCIAL',
            montoPagado: 80_000,
            fechaPago: '2026-02-20',
            aplicaciones: [{ fecha: '2026-02-20', monto: 80_000 }],
          },
        ],
        MARZO,
      ),
    ).toBe(120_000);
  });

  it('un abono partido entre dos periodos usa los detalles, no el montoPagado', () => {
    // 80.000 en febrero y 50.000 en marzo: solo los 80.000 descuentan.
    expect(
      computeMetaRecaudoPeriodo(
        [
          {
            ...base,
            estado: 'PARCIAL',
            montoPagado: 130_000,
            fechaPago: '2026-03-14',
            aplicaciones: [
              { fecha: '2026-02-20', monto: 80_000 },
              { fecha: '2026-03-14', monto: 50_000 },
            ],
          },
        ],
        MARZO,
      ),
    ).toBe(120_000);
  });

  it('sin detalles, el respaldo por fechaPago subestima lo pagado antes y la meta sale MAS alta', () => {
    // La misma cuota del caso anterior sin aplicaciones: la unica
    // fecha que tiene es marzo, asi que no descuenta nada. El error va en la
    // direccion segura, y esa es la razon de que el respaldo sea este.
    expect(
      computeMetaRecaudoPeriodo(
        [
          {
            ...base,
            estado: 'PARCIAL',
            montoPagado: 130_000,
            fechaPago: '2026-03-14',
          },
        ],
        MARZO,
      ),
    ).toBe(200_000);
  });
});

describe('los cinco estados de EstadoCuota', () => {
  const cuota = (estado: string, extra: Partial<CuotaParaMetaRecaudo> = {}) =>
    ({
      estado,
      fechaVencimiento: '2026-03-10',
      monto: 100_000,
      ...extra,
    }) as CuotaParaMetaRecaudo;

  it('PENDIENTE, PARCIAL y VENCIDA aportan su saldo bruto del periodo', () => {
    expect(aporteDeCuotaAMeta(cuota('PENDIENTE'), MARZO)).toBe(100_000);
    expect(
      aporteDeCuotaAMeta(
        cuota('PARCIAL', {
          montoPagado: 40_000,
          aplicaciones: [{ fecha: '2026-03-12', monto: 40_000 }],
        }),
        MARZO,
      ),
    ).toBe(100_000);
    expect(aporteDeCuotaAMeta(cuota('VENCIDA'), MARZO)).toBe(100_000);
  });

  it('PAGADA aporta si se cobro dentro del periodo y no aporta si se cobro antes', () => {
    expect(
      aporteDeCuotaAMeta(
        cuota('PAGADA', {
          montoPagado: 100_000,
          fechaPago: '2026-03-12',
          aplicaciones: [{ fecha: '2026-03-12', monto: 100_000 }],
        }),
        MARZO,
      ),
    ).toBe(100_000);
    expect(
      aporteDeCuotaAMeta(
        cuota('PAGADA', {
          montoPagado: 100_000,
          fechaPago: '2026-02-12',
          aplicaciones: [{ fecha: '2026-02-12', monto: 100_000 }],
        }),
        MARZO,
      ),
    ).toBe(0);
  });

  it('PRORROGADA se mueve al periodo de su prorroga', () => {
    const prorrogada = cuota('PRORROGADA', {
      fechaVencimientoProrroga: '2026-04-20',
    });
    expect(aporteDeCuotaAMeta(prorrogada, MARZO)).toBe(0);
    expect(
      aporteDeCuotaAMeta(prorrogada, {
        inicio: '2026-04-01',
        fin: '2026-04-30',
      }),
    ).toBe(100_000);
  });

  it('PRORROGADA sin fecha de prorroga se queda en su vencimiento', () => {
    expect(aporteDeCuotaAMeta(cuota('PRORROGADA'), MARZO)).toBe(100_000);
  });
});

describe('pagos anticipados y recaudo por encima de la meta', () => {
  it('una cuota futura no entra en la meta aunque ya este pagada', () => {
    expect(
      computeMetaRecaudoPeriodo(
        [
          {
            estado: 'PAGADA',
            fechaVencimiento: '2026-05-10',
            fechaPago: '2026-03-20',
            monto: 400_000,
            montoPagado: 400_000,
            aplicaciones: [{ fecha: '2026-03-20', monto: 400_000 }],
          },
        ],
        MARZO,
      ),
    ).toBe(0);
  });

  it('la eficiencia NO se recorta al 100 %', () => {
    expect(computeEficienciaRecaudo(300_000, 200_000)).toBeCloseTo(150, 6);
  });
});

describe('meta cero: no se divide, y no se miente con un 0 %', () => {
  it('sin cuotas la meta es 0 y la eficiencia es null', () => {
    expect(computeMetaRecaudoPeriodo([], MARZO)).toBe(0);
    expect(computeEficienciaRecaudo(0, 0)).toBeNull();
  });

  it('con recaudo y meta cero la eficiencia sigue siendo null, no Infinity', () => {
    const eficiencia = computeEficienciaRecaudo(500_000, 0);
    expect(eficiencia).toBeNull();
    expect(Number.isFinite(eficiencia as unknown as number)).toBe(false);
  });

  it('una meta negativa por datos sucios tampoco divide', () => {
    expect(computeEficienciaRecaudo(100, -5)).toBeNull();
  });

  it('null y undefined no revientan', () => {
    expect(computeMetaRecaudoPeriodo(null, MARZO)).toBe(0);
    expect(computeMetaRecaudoPeriodo(undefined, MARZO)).toBe(0);
    expect(computeEficienciaRecaudo(null, null)).toBeNull();
  });
});

describe('periodos distintos sobre las mismas cuotas', () => {
  it('cada periodo da su cifra, y NO se pueden sumar', () => {
    const porPeriodo = {
      enero: computeMetaRecaudoPeriodo(CINCO_CUOTAS, {
        inicio: '2026-01-01',
        fin: '2026-01-31',
      }),
      febrero: computeMetaRecaudoPeriodo(CINCO_CUOTAS, {
        inicio: '2026-02-01',
        fin: '2026-02-28',
      }),
      marzo: computeMetaRecaudoPeriodo(CINCO_CUOTAS, MARZO),
      abril: computeMetaRecaudoPeriodo(CINCO_CUOTAS, {
        inicio: '2026-04-01',
        fin: '2026-04-30',
      }),
    };
    expect(porPeriodo).toEqual({
      enero: 300_000,
      febrero: 480_000,
      marzo: 730_000,
      abril: 570_000,
    });

    // La suma (2.180.000) pasa del nominal de las cinco cuotas (850.000). Es la
    // propiedad medida: la mora arrastrada reaparece en cada periodo porque
    // sigue siendo cobrable. Esta fijada aqui para que nadie sume periodos
    // creyendo que da un total.
    const suma = Object.values(porPeriodo).reduce((a, b) => a + b, 0);
    const nominal = CINCO_CUOTAS.reduce((s, c) => s + Number(c.monto), 0);
    expect(suma).toBe(2_080_000);
    expect(suma).toBeGreaterThan(nominal);
  });

  it('un periodo de UN dia no es la meta de la jornada, y es a proposito', () => {
    // La regla del dia toma UNA cuota por credito (la vencida impaga mas
    // antigua) y da 300.000 el 25 de marzo. La del periodo toma todas las
    // vencidas hasta la fecha, descontando lo aplicado antes del dia 25.
    // Medido: 300.000 contra 450.000.
    expect(
      computeMetaRecaudoPeriodo(CINCO_CUOTAS, {
        inicio: '2026-03-25',
        fin: '2026-03-25',
      }),
    ).toBe(450_000);
  });
});

describe('zona horaria: America/Bogota manda', () => {
  it('una clave YYYY-MM-DD se respeta tal cual, sin convertirla a Date', () => {
    expect(claveDeDiaBogota('2026-03-01')).toBe('2026-03-01');
  });

  it('un instante UTC del dia siguiente que en Bogota es el dia anterior', () => {
    // 2026-03-02T03:00Z son las 22:00 del 1 de marzo en Bogota.
    expect(claveDeDiaBogota(new Date('2026-03-02T03:00:00.000Z'))).toBe(
      '2026-03-01',
    );
  });

  it('la cuota del 31 a las 23:00 de Bogota sigue dentro de marzo', () => {
    const cuota: CuotaParaMetaRecaudo = {
      estado: 'PENDIENTE',
      fechaVencimiento: new Date('2026-04-01T04:00:00.000Z'),
      monto: 90_000,
    };
    expect(fechaEfectivaDeCuota(cuota)).toBe('2026-03-31');
    expect(aporteDeCuotaAMeta(cuota, MARZO)).toBe(90_000);
  });

  it('fechas invalidas o ausentes no aportan', () => {
    expect(claveDeDiaBogota(null)).toBe('');
    expect(claveDeDiaBogota('no-es-fecha')).toBe('');
    expect(aporteDeCuotaAMeta({ estado: 'PENDIENTE', monto: 100 }, MARZO)).toBe(
      0,
    );
  });
});
