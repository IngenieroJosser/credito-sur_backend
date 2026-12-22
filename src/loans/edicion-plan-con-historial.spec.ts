import {
  estadoDePlanEditado,
  proyectarCuotasRestantes,
} from './edicion-plan-con-historial';

const dia = (d: string) => new Date(d + 'T05:00:00.000Z');
const cuota = (numeroCuota: number, fecha: string, cambios = {}) => ({
  id: `cuota-${numeroCuota}`,
  numeroCuota,
  fechaVencimiento: dia(fecha),
  fechaVencimientoProrroga: null,
  extensionId: null,
  monto: 110,
  montoCapital: 100,
  montoInteres: 10,
  montoPagado: 0,
  montoInteresMora: 0,
  estado: 'PENDIENTE' as const,
  fechaPago: null,
  detalles: 0,
  ...cambios,
});

it('no activa borradores ni aprueba una solicitud al editar sus cuotas', () => {
  const vencida = cuota(1, '2026-11-21');
  expect(estadoDePlanEditado('BORRADOR', [vencida], '2026-12-10')).toBe(
    'BORRADOR',
  );
  expect(
    estadoDePlanEditado('PENDIENTE_APROBACION', [vencida], '2026-12-10'),
  ).toBe('PENDIENTE_APROBACION');
  expect(estadoDePlanEditado('ACTIVO', [vencida], '2026-12-10')).toBe(
    'EN_MORA',
  );
  expect(
    estadoDePlanEditado(
      'EN_MORA',
      [{ ...vencida, montoPagado: vencida.monto }],
      '2026-12-10',
    ),
  ).toBe('ACTIVO');
});

it('conserva cuotas pagadas, vencidas y prorrogadas; solo reparte la diferencia futura', () => {
  const cuotas = [
    cuota(1, '2026-10-21', { montoPagado: 110, estado: 'PAGADA', detalles: 1 }),
    cuota(2, '2026-11-21', {
      montoPagado: 25,
      estado: 'PARCIAL',
      montoInteresMora: 5,
    }),
    cuota(3, '2026-12-16', {
      extensionId: 'prorroga',
      fechaVencimientoProrroga: dia('2026-12-21'),
    }),
    cuota(4, '2027-01-21'),
  ];
  const base = { capital: 400, interes: 40, saldo: 305, condonado: 0 };
  const propuesta = {
    capital: 400,
    interes: 25 + 10,
    cantidad: 5,
    frecuencia: 'QUINCENAL' as const,
    cambiaFrecuencia: true,
    primeraFutura: dia('2027-01-04'),
  };
  const plan = proyectarCuotasRestantes(cuotas, base, propuesta, '2026-12-10');
  expect(plan.conservadas).toEqual(cuotas.slice(0, 3));
  expect(
    plan.futuras.map((c) => [c.numeroCuota, c.montoCapital, c.montoInteres]),
  ).toEqual([
    [4, 50, 2],
    [5, 50, 3],
  ]);
  expect(
    plan.futuras.map((c) => c.fechaVencimiento.toISOString().slice(0, 10)),
  ).toEqual(['2027-01-04', '2027-01-18']);
  expect(plan.saldo).toBe(300);
});

it('no acepta un plan que borre una cuota con historial ni aumente deuda retroactiva', () => {
  const cuotas = [
    cuota(1, '2026-11-21', { estado: 'VENCIDA' }),
    cuota(2, '2026-12-21'),
  ];
  const base = { capital: 200, interes: 20, saldo: 220, condonado: 0 };
  const propuesta = {
    capital: 200,
    interes: 20,
    cantidad: 1,
    frecuencia: 'MENSUAL' as const,
    cambiaFrecuencia: false,
  };
  expect(() =>
    proyectarCuotasRestantes(cuotas, base, propuesta, '2026-12-10'),
  ).toThrow(/reduce el importe/);
  expect(() =>
    proyectarCuotasRestantes(
      cuotas,
      base,
      { ...propuesta, cantidad: 2, primeraFutura: dia('2026-12-08') },
      '2026-12-10',
    ),
  ).toThrow(/posterior/);
});

it('permite un plan que termina en la última cuota protegida si no queda importe huérfano', () => {
  const cuotas = [
    cuota(1, '2026-11-21', { estado: 'VENCIDA' }),
    cuota(2, '2026-12-21'),
  ];
  const base = { capital: 200, interes: 20, saldo: 220, condonado: 0 };
  const plan = proyectarCuotasRestantes(
    cuotas,
    base,
    {
      capital: 100,
      interes: 10,
      cantidad: 1,
      frecuencia: 'MENSUAL',
      cambiaFrecuencia: false,
    },
    '2026-12-10',
  );
  expect(plan.conservadas).toEqual([cuotas[0]]);
  expect(plan.futuras).toEqual([]);
});

it('no presume que un plan descuadrado refleja las obligaciones existentes', () => {
  expect(() =>
    proyectarCuotasRestantes(
      [cuota(1, '2026-12-21')],
      { capital: 99, interes: 10, saldo: 110, condonado: 0 },
      {
        capital: 100,
        interes: 10,
        cantidad: 1,
        frecuencia: 'MENSUAL',
        cambiaFrecuencia: false,
      },
      '2026-12-10',
    ),
  ).toThrow(/no concilia/);
});

it('permite corregir cuotas de artículo sin cuotas futuras aunque su suma difiera de la deuda del bien', () => {
  const cuotas = [1, 2, 3, 4].map((n) =>
    cuota(n, `2026-11-0${n}`, {
      monto: 170_000,
      montoCapital: 170_000,
      montoInteres: 0,
    }),
  );
  const plan = proyectarCuotasRestantes(
    cuotas,
    { capital: 680_000, interes: 0, saldo: 680_000, condonado: 0 },
    {
      capital: 680_000,
      interes: 0,
      cantidad: 4,
      frecuencia: 'MENSUAL',
      cambiaFrecuencia: false,
    },
    '2026-12-10',
    {
      idsProtegidos: new Set(cuotas.map((c) => c.id)),
      permitirLiquidar: true,
      articuloCalendario: true,
      articuloDeuda: { restante: 850_000, capital: 850_000, interes: 0 },
    },
  );
  expect(plan.conservadas).toHaveLength(4);
  expect(plan.futuras).toEqual([]);
});

it('en historia asumida permite vencimientos pasados si son crecientes y posteriores a lo protegido', () => {
  const cuotas = [
    cuota(1, '2026-11-21', {
      montoPagado: 110,
      estado: 'PAGADA',
      detalles: 1,
    }),
    cuota(2, '2026-11-25'),
  ];
  const base = { capital: 200, interes: 20, saldo: 110, condonado: 0 };
  const propuesta = {
    capital: 300,
    interes: 30,
    cantidad: 3,
    frecuencia: 'QUINCENAL' as const,
    cambiaFrecuencia: false,
    primeraFutura: dia('2026-11-28'),
  };
  // Sin la opción, la cuota futura en el pasado se rechaza.
  expect(() =>
    proyectarCuotasRestantes(cuotas, base, propuesta, '2026-12-10'),
  ).toThrow(/posterior/);
  // Con historia asumida (plan importado ficticio) se permite.
  const plan = proyectarCuotasRestantes(cuotas, base, propuesta, '2026-12-10', {
    historiaAsumida: true,
  });
  expect(plan.conservadas).toHaveLength(2);
  expect(plan.futuras).toHaveLength(1);
  expect(plan.futuras[0].fechaVencimiento.toISOString().slice(0, 10)).toBe(
    '2026-11-28',
  );
});

it('en historia asumida el abonado supuesto de cuotas liberadas se reparte en cascada sobre las futuras', () => {
  const cuotas = [
    cuota(1, '2026-11-21', {
      montoPagado: 110,
      estado: 'PAGADA',
      detalles: 1,
    }),
    // Abonado supuesto de la importación: sin DetallePago ni rastro real.
    cuota(2, '2026-11-25', { montoPagado: 50, estado: 'PARCIAL' }),
    cuota(3, '2027-01-05'),
  ];
  const base = { capital: 300, interes: 30, saldo: 220, condonado: 0 };
  const propuesta = {
    capital: 300,
    interes: 30,
    cantidad: 3,
    frecuencia: 'QUINCENAL' as const,
    cambiaFrecuencia: false,
    primeraFutura: dia('2026-11-28'),
  };
  const plan = proyectarCuotasRestantes(cuotas, base, propuesta, '2026-12-10', {
    historiaAsumida: true,
  });
  // Solo la cuota con pago real queda protegida; las otras dos se
  // regeneran y los $50 supuestos caen en la primera futura.
  expect(plan.conservadas).toHaveLength(1);
  expect(plan.futuras).toHaveLength(2);
  expect(plan.futuras[0].montoPagado).toBe(50);
  expect(plan.futuras[0].estado).toBe('PARCIAL');
  expect(plan.futuras[1].montoPagado).toBe(0);
  expect(plan.futuras[1].estado).toBe('PENDIENTE');
});

it('tolera bajar el interés aunque las cuotas protegidas ya hayan absorbido más interés que el nuevo total', () => {
  const cuotas = [
    cuota(1, '2026-10-21', {
      monto: 300_000,
      montoCapital: 200_000,
      montoInteres: 100_000,
      montoPagado: 300_000,
      estado: 'PAGADA',
      detalles: 1,
    }),
    cuota(2, '2026-11-21', {
      monto: 300_000,
      montoCapital: 200_000,
      montoInteres: 100_000,
      montoPagado: 300_000,
      estado: 'PAGADA',
      detalles: 1,
    }),
    cuota(3, '2026-12-21', {
      monto: 300_000,
      montoCapital: 200_000,
      montoInteres: 100_000,
    }),
    cuota(4, '2027-01-21', {
      monto: 300_000,
      montoCapital: 200_000,
      montoInteres: 100_000,
    }),
  ];
  const plan = proyectarCuotasRestantes(
    cuotas,
    { capital: 800_000, interes: 400_000, saldo: 600_000, condonado: 0 },
    {
      capital: 800_000,
      interes: 160_000,
      cantidad: 4,
      frecuencia: 'QUINCENAL',
      cambiaFrecuencia: true,
      primeraFutura: dia('2026-12-25'),
    },
    '2026-12-10',
  );
  expect(plan.conservadas).toHaveLength(2);
  expect(plan.futuras).toHaveLength(2);
  expect(plan.futuras.every((c) => c.montoInteres === 0)).toBe(true);
  expect(plan.futuras.reduce((s, c) => s + c.monto, 0)).toBe(360_000);
  expect(plan.saldo).toBe(360_000);
});
