import { EstadoCuota, Prisma } from '@prisma/client';
import { aplicarCobro } from './aplicacion-de-cobro';

const dia = (d: string) => new Date(d + 'T12:00:00-05:00');
const dinero = (n: number) => new Prisma.Decimal(n);
const cuota = (numeroCuota: number, vence: string, modificaciones = {}) => ({
  id: 'cuota-' + numeroCuota,
  numeroCuota,
  estado: EstadoCuota.PENDIENTE,
  monto: dinero(50_000),
  montoCapital: dinero(45_000),
  montoInteres: dinero(5_000),
  montoInteresMora: dinero(0),
  montoPagado: dinero(0),
  fechaVencimiento: dia(vence),
  fechaVencimientoProrroga: null,
  ...modificaciones,
});

it('conserva la imputación de un excedente aplicado a capital en el cobro siguiente', () => {
  const ajustada = {
    ...cuota(1, '2026-12-10'), monto: dinero(95000), montoCapital: dinero(90000),
    montoPagado: dinero(45000), estado: EstadoCuota.PARCIAL,
    ajustesDestino: [{ montoCapital: dinero(45000), montoInteres: dinero(0), montoInteresMora: dinero(0) }],
  };
  const resultado = aplicarCobro({ cuotas: [ajustada] }, 50000, dia('2026-12-11'), { tipo: 'PAGO' });
  expect(resultado.detallesPago[0]).toMatchObject({ montoCapital: 45000, montoInteres: 5000 });
});

it('solo acepta como pago ordinario el importe pendiente registrado, no el importe que indique la pantalla', () => {
  const credito = {
    cuotas: [cuota(1, '2026-12-10', { montoPagado: dinero(20_000) })],
  };
  for (const monto of [20_000, 50_000, 30_001]) {
    expect(() =>
      aplicarCobro(credito, monto, dia('2026-12-11'), {
        tipo: 'PAGO',
        cuotaId: 'cuota-1',
      }),
    ).toThrow(/exactamente/);
  }
  const plan = aplicarCobro(credito, 30_000, dia('2026-12-11'), {
    tipo: 'PAGO',
  });
  expect(plan.cuotasActualizar).toEqual([
    { id: 'cuota-1', montoPagado: 50_000, estado: 'PAGADA' },
  ]);
});

it('aplica un abono igual en ruta y en oficina: todo el dinero a la cuota origen', () => {
  const credito = {
    cuotas: [
      cuota(1, '2026-12-10'),
      cuota(2, '2026-12-17'),
      cuota(3, '2026-12-24'),
    ],
  };
  const fecha = dia('2026-12-11');
  const oficina = aplicarCobro(credito, 95_000, fecha, { tipo: 'ABONO' });
  const ruta = aplicarCobro(credito, 95_000, fecha, {
    tipo: 'ABONO',
    cuotaId: 'cuota-1',
  });
  expect(ruta).toEqual(oficina);
  // Solo la cuota origen recibe el dinero; el excedente queda anotado en ella
  // y las cuotas siguientes siguen con su valor pactado.
  expect(ruta.cuotasActualizar.map((c) => c.id)).toEqual(['cuota-1']);
  expect(ruta.detallesPago[0]).toMatchObject({
    cuotaId: 'cuota-1',
    monto: 50_000,
    montoExcedente: 45_000,
  });
  expect(ruta.interesCondonado).toBe(0);
});

it('deja el excedente en la cuota origen, sin condonar interés', () => {
  const credito = {
    cuotas: [
      cuota(1, '2026-12-10'),
      cuota(2, '2026-12-17'),
      cuota(3, '2026-12-24'),
    ],
  };
  const plan = aplicarCobro(credito, 72_500, dia('2026-12-11'), {
    tipo: 'ABONO',
  });
  expect(plan.detallesPago).toMatchObject([
    {
      cuotaId: 'cuota-1',
      monto: 50_000,
      montoCapital: 45_000,
      montoInteres: 5_000,
      montoExcedente: 22_500,
      interesCondonado: 0,
    },
  ]);
  expect(plan.interesCondonado).toBe(0);
});

it('al abonar sobre una cuota parcial aplica interés y capital sin condonar nada', () => {
  const credito = {
    cuotas: [
      cuota(1, '2026-12-17', {
        montoPagado: dinero(26_000),
        detallesPago: [
          {
            montoCapital: dinero(22_500),
            montoInteres: dinero(3_500),
            montoInteresMora: dinero(0),
          },
        ],
      }),
    ],
  };
  const plan = aplicarCobro(credito, 22_500, dia('2026-12-11'), {
    tipo: 'ABONO',
  });
  expect(plan.interesCondonado).toBe(0);
  expect(plan.detallesPago[0]).toMatchObject({
    cuotaId: 'cuota-1',
    monto: 22_500,
    montoCapital: 21_000,
    montoInteres: 1_500,
  });
  expect(plan.cuotasActualizar).toMatchObject([
    { estado: 'PARCIAL', montoPagado: 48_500 },
  ]);
});

it('cobra el cargo autorizado sin reasignar un abono que se hizo antes del cargo', () => {
  const credito = {
    cuotas: [
      cuota(1, '2026-12-01', {
        monto: dinero(65_000),
        montoInteresMora: dinero(15_000),
        montoPagado: dinero(20_000),
        fechaVencimientoProrroga: dia('2026-12-11'),
        estado: EstadoCuota.PRORROGADA,
        detallesPago: [
          {
            montoCapital: dinero(15_000),
            montoInteres: dinero(5_000),
            montoInteresMora: dinero(0),
          },
        ],
      }),
    ],
  };
  const aplicado = aplicarCobro(credito, 45_000, dia('2026-12-11'), {
    tipo: 'PAGO',
  });
  expect(aplicado.detallesPago).toEqual([
    {
      cuotaId: 'cuota-1',
      monto: 45_000,
      montoCapital: 30_000,
      montoInteres: 0,
      montoInteresMora: 15_000,
    },
  ]);
});
