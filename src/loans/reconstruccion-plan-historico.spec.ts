import { RolUsuario } from '@prisma/client';
import type { UsuarioAutenticado } from '../common/types';
import { editarPlanAdministrativo } from './editar-plan-administrativo';
import type { PrismaService } from '../prisma/prisma.service';

const dia = (d: string) => new Date(d + 'T12:00:00-05:00');

const cuotaHistorica = (
  numeroCuota: number,
  fecha: string,
  estado: 'PAGADA' | 'PARCIAL' | 'PENDIENTE',
  montoPagado: number,
  fechaPago: string | null = null,
) => ({
  id: `cuota-vieja-${numeroCuota}`,
  numeroCuota,
  fechaVencimiento: dia(fecha),
  fechaVencimientoProrroga: null,
  extensionId: null,
  monto: 320_000,
  montoCapital: 320_000,
  montoInteres: 0,
  montoPagado,
  montoInteresMora: 0,
  estado,
  fechaPago: fechaPago ? dia(fechaPago) : null,
  _count: { detallesPago: 0 },
  detallesPago: [],
  ajustesDestino: [],
});

// Plan ficticio de 4 cuotas: 2 pagadas, 1 parcial con $100.000 y 1 pendiente.
// Abonado total $740.000, saldo $540.000 — igual que el caso Yeison.
const creditoHistorico = {
  id: 'prestamo-hist-1',
  version: 5,
  eliminadoEn: null,
  tipoPrestamo: 'ARTICULO',
  estado: 'ACTIVO',
  estadoAprobacion: 'APROBADO',
  cargaHistoricaEn: dia('2026-01-01'),
  clienteId: 'cliente-1',
  numeroPrestamo: 'HIST-1',
  productoId: null,
  cantidadProducto: null,
  monto: 1_280_000,
  cuotaInicial: 210_000,
  precioVentaArticulo: 1_490_000,
  costoArticulo: 1_000_000,
  interesTotal: 0,
  saldoPendiente: 540_000,
  interesCondonado: 0,
  frecuenciaPago: 'SEMANAL' as const,
  tipoAmortizacion: 'INTERES_SIMPLE' as const,
  tasaInteres: 0,
  plazoMeses: 4,
  cantidadCuotas: 4,
  fechaInicio: dia('2026-01-05'),
  fechaPrimerCobro: dia('2026-01-12'),
  fechaFin: dia('2026-02-02'),
  notas: null,
  totalPagado: 740_000,
  capitalPagado: 740_000,
  interesPagado: 0,
  interesMoraPagado: 0,
  cuotas: [
    cuotaHistorica(1, '2026-01-12', 'PAGADA', 320_000, '2026-01-10'),
    cuotaHistorica(2, '2026-01-19', 'PAGADA', 320_000, '2026-01-17'),
    cuotaHistorica(3, '2026-01-26', 'PARCIAL', 100_000, '2026-01-24'),
    cuotaHistorica(4, '2026-02-02', 'PENDIENTE', 0),
  ],
};

// Plan nuevo de 2 cuotas de $640.000: el abonado cubre la primera y deja
// $100.000 en la segunda — el saldo sigue siendo $540.000.
const calcularDosCuotas = () => ({
  monto: 1_280_000,
  interesTotal: 0,
  cantidad: 2,
  plazoInteresMeses: null,
  cuotas: [
    {
      numeroCuota: 1,
      fechaVencimiento: dia('2026-01-12'),
      monto: 640_000,
      montoCapital: 640_000,
      montoInteres: 0,
      estado: 'PENDIENTE' as const,
      montoPagado: 0,
    },
    {
      numeroCuota: 2,
      fechaVencimiento: dia('2026-01-19'),
      monto: 640_000,
      montoCapital: 640_000,
      montoInteres: 0,
      estado: 'PENDIENTE' as const,
      montoPagado: 0,
    },
  ],
});

const admin: UsuarioAutenticado = { id: 'admin-1', rol: RolUsuario.ADMIN };

function prismaDePrueba(credito: object = creditoHistorico) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-hist-1' }]),
    prestamo: {
      findFirst: jest.fn().mockResolvedValue(credito),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'prestamo-hist-1' }),
    },
    aprobacion: { findFirst: jest.fn().mockResolvedValue(null) },
    ajusteCuota: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    detallePago: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    transaccion: {
      count: jest.fn().mockResolvedValue(0),
    },
    cuota: {
      update: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
      createMany: jest.fn().mockResolvedValue({ count: 2 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    $transaction: jest
      .fn()
      .mockImplementation((cb: (t: typeof tx) => unknown) => cb(tx)),
  } as unknown as PrismaService;
  return { prisma, tx };
}

const cambios = { version: 5, cantidadCuotas: 2, reconstruirPlan: true };

describe('reconstruirPlanHistorico', () => {
  it('simula el plan nuevo redistribuyendo el abonado sin tocar la base', async () => {
    const { prisma, tx } = prismaDePrueba();
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim.cuotas).toHaveLength(2);
    expect(sim.cuotas[0]).toEqual(
      expect.objectContaining({
        numeroCuota: 1,
        monto: 640_000,
        montoPagado: 640_000,
      }),
    );
    expect(sim.cuotas[1]).toEqual(
      expect.objectContaining({
        numeroCuota: 2,
        monto: 640_000,
        montoPagado: 100_000,
      }),
    );
    expect(sim.saldoPendiente).toBe(540_000);
    expect(sim.cuotasConservadas).toBe(0);
    expect(sim.huella).toMatch(/^[a-f0-9]{64}$/);
    expect(tx.cuota.deleteMany).not.toHaveBeenCalled();
    expect(tx.prestamo.update).not.toHaveBeenCalled();
  });

  it('confirma: reemplaza las cuotas y conserva los totales del crédito', async () => {
    const { prisma, tx } = prismaDePrueba();
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
      {
        confirmar: {
          ...cambios,
          huella: sim.huella,
          motivo: 'El plan importado tenía cuotas ficticias.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );

    expect(tx.cuota.deleteMany).toHaveBeenCalledWith({
      where: { prestamoId: 'prestamo-hist-1' },
    });
    expect(tx.cuota.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({
          numeroCuota: 1,
          estado: 'PAGADA',
          montoPagado: 640_000,
        }),
        expect.objectContaining({
          numeroCuota: 2,
          estado: 'PARCIAL',
          montoPagado: 100_000,
        }),
      ]),
    });
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cantidadCuotas: 2,
          saldoPendiente: 540_000,
          totalPagado: 740_000,
          capitalPagado: 740_000,
          // La cuota 2 quedó PARCIAL con vencimiento enero-2026: vencida.
          estado: 'EN_MORA',
        }),
      }),
    );
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ accion: 'RECONSTRUIR_PLAN_HISTORICO' }),
      }),
    );
  });

  it('persiste el plazo enviado y lo deriva de cuotas y frecuencia si no viene', async () => {
    const { prisma: prismaExplicito, tx: txExplicito } = prismaDePrueba();
    const simExplicito = await editarPlanAdministrativo(
      prismaExplicito,
      'prestamo-hist-1',
      { ...cambios, plazoMeses: 3 },
      admin,
      calcularDosCuotas,
    );
    await editarPlanAdministrativo(
      prismaExplicito,
      'prestamo-hist-1',
      { ...cambios, plazoMeses: 3 },
      admin,
      calcularDosCuotas,
      {
        confirmar: {
          ...cambios,
          plazoMeses: 3,
          huella: simExplicito.huella,
          motivo: 'Corregir plazo junto con la reconstrucción.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );
    expect(txExplicito.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ plazoMeses: 3 }),
      }),
    );

    const { prisma: prismaDerivado, tx: txDerivado } = prismaDePrueba();
    const simDerivado = await editarPlanAdministrativo(
      prismaDerivado,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    await editarPlanAdministrativo(
      prismaDerivado,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
      {
        confirmar: {
          ...cambios,
          huella: simDerivado.huella,
          motivo: 'Corregir plazo junto con la reconstrucción.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );
    // 2 cuotas semanales = 0,5 meses → se persiste redondeado como en el alta.
    expect(txDerivado.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ plazoMeses: 1 }),
      }),
    );
  });

  it('también permite reconstruir el plan en créditos creados en el sistema sin carga histórica', async () => {
    const { prisma } = prismaDePrueba({
      ...creditoHistorico,
      cargaHistoricaEn: null,
    });
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim.huella).toBeTruthy();
  });

  it('rechaza cuando una cuota tiene pagos reales de caja detrás', async () => {
    const credito = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 0 ? { ...c, _count: { detallesPago: 1 } } : c,
      ),
    };
    const { prisma, tx } = prismaDePrueba(credito);
    tx.detallePago.findMany.mockResolvedValue([
      { pago: { numeroPago: 'PAG-001' } },
    ]);
    tx.transaccion.count.mockResolvedValue(1);
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/pagos reales de caja/);
  });

  it('tolera detalles de pago sin transacción de caja (correcciones administrativas)', async () => {
    const credito = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 0 ? { ...c, _count: { detallesPago: 1 } } : c,
      ),
    };
    const { prisma, tx } = prismaDePrueba(credito);
    // Los DetallePago existen pero ninguno tiene Transaccion 'PAGO' detrás:
    // son ajustes administrativos, no dinero que entró por caja.
    tx.detallePago.findMany.mockResolvedValue([
      { pago: { numeroPago: 'AJUSTE-001' } },
    ]);
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim.huella).toBeTruthy();
    expect(tx.transaccion.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tipoReferencia: 'PAGO' }),
      }),
    );
  });

  it('rechaza cuando una cuota tiene prórroga o ajustes', async () => {
    const conProrroga = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 1 ? { ...c, fechaVencimientoProrroga: dia('2026-01-26') } : c,
      ),
    };
    await expect(
      editarPlanAdministrativo(
        prismaDePrueba(conProrroga).prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/prórroga/);

    const { prisma, tx } = prismaDePrueba();
    tx.ajusteCuota.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const simAjuste = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(simAjuste.huella).toBeTruthy();
  });

  it('rechaza cambios financieros en artículos y exige el número de cuotas', async () => {
    const { prisma } = prismaDePrueba();
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        { ...cambios, monto: 999_999 },
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/edición normal/);
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        { version: 5, reconstruirPlan: true },
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/número de cuotas/);
  });

  it('tolera reconstruir aunque el plan registrado no concilie con los totales del crédito', async () => {
    const { prisma } = prismaDePrueba({
      ...creditoHistorico,
      saldoPendiente: 999_999,
    });
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim.huella).toBeTruthy();
    expect(sim.saldoPendiente).toBe(540_000);
  });

  it('exige autorización explícita al confirmar', async () => {
    const { prisma } = prismaDePrueba();
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
        {
          confirmar: {
            ...cambios,
            huella: sim.huella,
            motivo: 'Plan ficticio importado.',
            tipoCambio: 'CORRECCION',
          },
          ledger: undefined,
          generarNumero: undefined,
        },
      ),
    ).rejects.toThrow(/autorícela/);
  });

  it('rechaza una huella vencida', async () => {
    const { prisma } = prismaDePrueba();
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
        {
          confirmar: {
            ...cambios,
            huella: 'a'.repeat(64),
            motivo: 'Plan ficticio importado.',
            tipoCambio: 'CORRECCION',
            autorizaAjusteCartera: true,
          },
          ledger: undefined,
          generarNumero: undefined,
        },
      ),
    ).rejects.toThrow(/cambió después de la simulación/);
  });
});

// Crédito EFECTIVO histórico con interés: 5 cuotas de $220.000
// ($200.000 capital + $20.000 interés), abonado $600.000, saldo $500.000.
const cuotaEfectivo = (
  numeroCuota: number,
  estado: 'PAGADA' | 'PARCIAL' | 'PENDIENTE',
  montoPagado: number,
) => ({
  ...cuotaHistorica(
    numeroCuota,
    `2026-0${numeroCuota}-0${numeroCuota}`,
    estado,
    montoPagado,
  ),
  monto: 220_000,
  montoCapital: 200_000,
  montoInteres: 20_000,
});

const creditoEfectivo = {
  ...creditoHistorico,
  id: 'prestamo-hist-ef',
  tipoPrestamo: 'EFECTIVO',
  monto: 1_000_000,
  interesTotal: 100_000,
  saldoPendiente: 500_000,
  cantidadCuotas: 5,
  tasaInteres: 10,
  totalPagado: 600_000,
  capitalPagado: 550_000,
  interesPagado: 50_000,
  precioVentaArticulo: null,
  cuotaInicial: 0,
  frecuenciaPago: 'MENSUAL' as const,
  cuotas: [
    cuotaEfectivo(1, 'PAGADA', 220_000),
    cuotaEfectivo(2, 'PAGADA', 220_000),
    cuotaEfectivo(3, 'PARCIAL', 160_000),
    cuotaEfectivo(4, 'PENDIENTE', 0),
    cuotaEfectivo(5, 'PENDIENTE', 0),
  ],
};

// Plan nuevo de 2 cuotas de $550.000 ($500.000 capital + $50.000 interés).
const calcularEfectivo = () => ({
  monto: 1_000_000,
  interesTotal: 100_000,
  cantidad: 2,
  plazoInteresMeses: 10,
  cuotas: [1, 2].map((numeroCuota) => ({
    numeroCuota,
    fechaVencimiento: dia(`2026-0${numeroCuota + 1}-15`),
    monto: 550_000,
    montoCapital: 500_000,
    montoInteres: 50_000,
    estado: 'PENDIENTE' as const,
    montoPagado: 0,
  })),
});

// Mismo crédito pero con la tasa rebajada a 5%: el interés total baja a
// $50.000 y cada cuota nueva queda en $525.000 ($500.000 capital + $25.000).
const calcularEfectivoTasa5 = () => ({
  monto: 1_000_000,
  interesTotal: 50_000,
  cantidad: 2,
  plazoInteresMeses: 10,
  cuotas: [1, 2].map((numeroCuota) => ({
    numeroCuota,
    fechaVencimiento: dia(`2026-0${numeroCuota + 1}-15`),
    monto: 525_000,
    montoCapital: 500_000,
    montoInteres: 25_000,
    estado: 'PENDIENTE' as const,
    montoPagado: 0,
  })),
});

// Capital corregido a $1.200.000 con la misma tasa (10%): interés $120.000 y
// cada cuota nueva en $660.000 ($600.000 capital + $60.000 interés).
const calcularEfectivoCapital = jest.fn(
  (_credito: unknown, _propuesta: { monto?: number }) => ({
    monto: 1_200_000,
    interesTotal: 120_000,
    cantidad: 2,
    plazoInteresMeses: 10,
    cuotas: [1, 2].map((numeroCuota) => ({
      numeroCuota,
      fechaVencimiento: dia(`2026-0${numeroCuota + 1}-15`),
      monto: 660_000,
      montoCapital: 600_000,
      montoInteres: 60_000,
      estado: 'PENDIENTE' as const,
      montoPagado: 0,
    })),
  }),
);

describe('reconstruirPlanHistorico — lógica financiera', () => {
  it('EFECTIVO: admite cambiar la tasa; el interés y el saldo se recalculan', async () => {
    const { prisma, tx } = prismaDePrueba(creditoEfectivo);
    const cambiosTasa = {
      version: 5,
      cantidadCuotas: 2,
      reconstruirPlan: true,
      tasaInteres: 5,
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-ef',
      cambiosTasa,
      admin,
      calcularEfectivoTasa5,
    );
    // Abonado $600.000: cuota 1 completa ($525.000) + $75.000 de la cuota 2.
    expect(sim.cuotas[0]).toEqual(
      expect.objectContaining({ montoPagado: 525_000 }),
    );
    expect(sim.cuotas[1]).toEqual(
      expect.objectContaining({ montoPagado: 75_000 }),
    );
    // saldoEsperado = 500.000 + (50.000 - 100.000) = 450.000.
    expect(sim.saldoPendiente).toBe(450_000);
    expect(sim.interesTotal).toBe(50_000);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-ef',
      cambiosTasa,
      admin,
      calcularEfectivoTasa5,
      {
        confirmar: {
          ...cambiosTasa,
          huella: sim.huella,
          motivo: 'Tasa pactada corregida en el histórico.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );

    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tasaInteres: 5,
          interesTotal: 50_000,
          saldoPendiente: 450_000,
          totalPagado: 600_000,
        }),
      }),
    );
  });

  it('EFECTIVO histórico: admite fijar el capital importado y concilia el saldo', async () => {
    const { prisma, tx } = prismaDePrueba(creditoEfectivo);
    const cambiosCapital = {
      version: 5,
      cantidadCuotas: 2,
      reconstruirPlan: true,
      monto: 1_200_000,
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-ef',
      cambiosCapital,
      admin,
      calcularEfectivoCapital,
    );
    // El capital real llega al motor de cálculo (no se ignora el `monto`).
    expect(calcularEfectivoCapital).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ monto: 1_200_000 }),
    );
    // saldoEsperado = 500.000 + (1.200.000 − 1.000.000) + (120.000 − 100.000)
    // = 720.000; concilia con el plan reconstruido (1.320.000 − 600.000).
    expect(sim.saldoPendiente).toBe(720_000);
    expect(sim.interesTotal).toBe(120_000);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-ef',
      cambiosCapital,
      admin,
      calcularEfectivoCapital,
      {
        confirmar: {
          ...cambiosCapital,
          huella: sim.huella,
          motivo: 'El capital importado no coincide con la tarjeta física.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );

    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          monto: 1_200_000,
          interesTotal: 120_000,
          saldoPendiente: 720_000,
        }),
      }),
    );
  });

  it('EFECTIVO con interés: la cascada paga interés antes que capital y mueve los acumulados', async () => {
    const { prisma, tx } = prismaDePrueba(creditoEfectivo);
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-ef',
      { version: 5, cantidadCuotas: 2, reconstruirPlan: true },
      admin,
      calcularEfectivo,
    );
    // Abonado $600.000: cuota 1 completa ($550.000) + $50.000 de la cuota 2
    // (interés primero: $50.000 de interés, $0 de capital).
    expect(sim.cuotas[0]).toEqual(
      expect.objectContaining({ montoPagado: 550_000 }),
    );
    expect(sim.cuotas[1]).toEqual(
      expect.objectContaining({ montoPagado: 50_000 }),
    );
    expect(sim.saldoPendiente).toBe(500_000);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-ef',
      { version: 5, cantidadCuotas: 2, reconstruirPlan: true },
      admin,
      calcularEfectivo,
      {
        confirmar: {
          version: 5,
          cantidadCuotas: 2,
          reconstruirPlan: true,
          huella: sim.huella,
          motivo: 'Plan ficticio de importación.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );

    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          // interés 50.000 + 50.000 = 100.000; capital 500.000 + 0
          interesPagado: 100_000,
          capitalPagado: 500_000,
          totalPagado: 600_000,
          saldoPendiente: 500_000,
        }),
      }),
    );
    // La reconstrucción no mueve dinero: ningún asiento contable.
    const { prisma: prisma2 } = prismaDePrueba(creditoEfectivo);
    const ledgerConEspias = {
      registrarAjusteCartera: jest.fn(),
      registrarAjusteVentaArticulo: jest.fn(),
      registrarAjusteCostoArticulo: jest.fn(),
      registrarExcedenteCuota: jest.fn(),
    };
    const sim2 = await editarPlanAdministrativo(
      prisma2,
      'prestamo-hist-ef',
      { version: 5, cantidadCuotas: 2, reconstruirPlan: true },
      admin,
      calcularEfectivo,
    );
    await editarPlanAdministrativo(
      prisma2,
      'prestamo-hist-ef',
      { version: 5, cantidadCuotas: 2, reconstruirPlan: true },
      admin,
      calcularEfectivo,
      {
        confirmar: {
          version: 5,
          cantidadCuotas: 2,
          reconstruirPlan: true,
          huella: sim2.huella,
          motivo: 'Plan ficticio de importación.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: ledgerConEspias,
        generarNumero: undefined,
      },
    );
    for (const espia of Object.values(ledgerConEspias))
      expect(espia).not.toHaveBeenCalled();
  });

  it('abono cero: todas las cuotas quedan pendientes y el estado sale de las fechas', async () => {
    const sinAbono = {
      ...creditoHistorico,
      saldoPendiente: 1_280_000,
      totalPagado: 0,
      capitalPagado: 0,
      interesPagado: 0,
      cuotas: creditoHistorico.cuotas.map((c) => ({
        ...c,
        estado: 'PENDIENTE' as const,
        montoPagado: 0,
        fechaPago: null,
      })),
    };
    const { prisma, tx } = prismaDePrueba(sinAbono);
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim.cuotas.every((c) => c.montoPagado === 0)).toBe(true);
    expect(sim.saldoPendiente).toBe(1_280_000);
    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
      {
        confirmar: {
          ...cambios,
          huella: sim.huella,
          motivo: 'Plan ficticio sin abonos.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );
    expect(tx.cuota.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({
          estado: 'PENDIENTE',
          montoPagado: 0,
          fechaPago: null,
        }),
      ]),
    });
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          capitalPagado: 0,
          totalPagado: 0,
          interesPagado: 0,
        }),
      }),
    );
  });

  it('abono que no alcanza a cubrir la primera cuota nueva: queda PARCIAL', async () => {
    const pocoAbono = {
      ...creditoHistorico,
      saldoPendiente: 1_230_000,
      totalPagado: 50_000,
      capitalPagado: 50_000,
      cuotas: [
        cuotaHistorica(1, '2026-01-12', 'PARCIAL', 50_000, '2026-01-10'),
        cuotaHistorica(2, '2026-01-19', 'PENDIENTE', 0),
        cuotaHistorica(3, '2026-01-26', 'PENDIENTE', 0),
        cuotaHistorica(4, '2026-02-02', 'PENDIENTE', 0),
      ],
    };
    const { prisma } = prismaDePrueba(pocoAbono);
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim.cuotas[0]).toEqual(
      expect.objectContaining({ montoPagado: 50_000 }),
    );
    expect(sim.cuotas[1].montoPagado).toBe(0);
    expect(sim.saldoPendiente).toBe(1_230_000);
  });

  it('rechaza cuota PRORROGADA aunque le falte extensionId', async () => {
    const credito = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 0 ? { ...c, estado: 'PRORROGADA' as const } : c,
      ),
    };
    await expect(
      editarPlanAdministrativo(
        prismaDePrueba(credito).prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/prórroga/);
  });

  it('tolera cuota con ajustes de excedente y rechaza mora, interés condonado o pago real', async () => {
    const conAjuste = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 0 ? { ...c, ajustesDestino: [{ monto: 1000 }] } : c,
      ),
    };
    const simAjuste = await editarPlanAdministrativo(
      prismaDePrueba(conAjuste).prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(simAjuste.huella).toBeTruthy();

    const conMora = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 0 ? { ...c, montoInteresMora: 5000 } : c,
      ),
    };
    await expect(
      editarPlanAdministrativo(
        prismaDePrueba(conMora).prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/mora/);

    await expect(
      editarPlanAdministrativo(
        prismaDePrueba({ ...creditoHistorico, interesCondonado: 10_000 })
          .prisma,
        'prestamo-hist-1',
        cambios,
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/condonado/);
  });

  it('rechaza combinación con correcciones de cuota, soloCalendario y campos de fecha', async () => {
    const { prisma } = prismaDePrueba();
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        {
          ...cambios,
          correccionesCuotas: [
            { cuotaId: 'cuota-vieja-1', montoCapital: 1, montoInteres: 0 },
          ],
        },
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/edición normal/);
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        { ...cambios, soloCalendario: true },
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/una sola corrección/);
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        { ...cambios, fechaSiguienteCuota: '2026-03-01' },
        admin,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/edición normal/);
  });

  it('rechaza rol sin permiso y versión desactualizada al confirmar', async () => {
    const { prisma } = prismaDePrueba();
    const cobrador: UsuarioAutenticado = {
      id: 'cob-1',
      rol: RolUsuario.COBRADOR,
    };
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        cambios,
        cobrador,
        calcularDosCuotas,
      ),
    ).rejects.toThrow(/administración/);

    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        { ...cambios, version: 99 },
        admin,
        calcularDosCuotas,
        {
          confirmar: {
            ...cambios,
            version: 99,
            huella: sim.huella,
            motivo: 'Plan ficticio importado.',
            tipoCambio: 'CORRECCION',
            autorizaAjusteCartera: true,
          },
          ledger: undefined,
          generarNumero: undefined,
        },
      ),
    ).rejects.toThrow(/cambió/);
  });

  it('la confirmación no genera asientos contables y audita el detalle cuota a cuota', async () => {
    const { prisma, tx } = prismaDePrueba();
    const ledgerConEspias = {
      registrarAjusteCartera: jest.fn(),
      registrarAjusteVentaArticulo: jest.fn(),
      registrarAjusteCostoArticulo: jest.fn(),
      registrarExcedenteCuota: jest.fn(),
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
      {
        confirmar: {
          ...cambios,
          huella: sim.huella,
          motivo: 'Plan ficticio importado.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: ledgerConEspias,
        generarNumero: undefined,
      },
    );

    for (const espia of Object.values(ledgerConEspias))
      expect(espia).not.toHaveBeenCalled();
    const auditoria = tx.registroAuditoria.create.mock.calls[0][0].data;
    expect(auditoria.accion).toBe('RECONSTRUIR_PLAN_HISTORICO');
    expect(auditoria.cambios.cuotasAnteriores).toHaveLength(4);
    expect(auditoria.cambios.cuotasAnteriores[2]).toEqual(
      expect.objectContaining({
        numeroCuota: 3,
        estado: 'PARCIAL',
        montoPagado: 100_000,
      }),
    );
    expect(auditoria.cambios.cuotasNuevas).toHaveLength(2);
    // estadoSincronizacion queda pendiente para el sincronizador externo.
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          estadoSincronizacion: 'PENDIENTE',
          version: { increment: 1 },
        }),
      }),
    );
  });

  it('el mismo plan simula siempre la misma huella; otro número de cuotas cambia la huella', async () => {
    const { prisma } = prismaDePrueba();
    const sim1 = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    const sim2 = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambios,
      admin,
      calcularDosCuotas,
    );
    expect(sim1.huella).toBe(sim2.huella);

    const calcularTres = () => ({
      ...calcularDosCuotas(),
      cantidad: 3,
      cuotas: [
        {
          numeroCuota: 1,
          fechaVencimiento: dia('2026-01-11'),
          monto: 426_667,
          montoCapital: 426_667,
          montoInteres: 0,
          estado: 'PENDIENTE' as const,
          montoPagado: 0,
        },
        {
          numeroCuota: 2,
          fechaVencimiento: dia('2026-01-18'),
          monto: 426_667,
          montoCapital: 426_667,
          montoInteres: 0,
          estado: 'PENDIENTE' as const,
          montoPagado: 0,
        },
        {
          numeroCuota: 3,
          fechaVencimiento: dia('2026-01-25'),
          monto: 426_666,
          montoCapital: 426_666,
          montoInteres: 0,
          estado: 'PENDIENTE' as const,
          montoPagado: 0,
        },
      ],
    });
    const sim3 = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      { ...cambios, cantidadCuotas: 3 },
      admin,
      calcularTres,
    );
    expect(sim3.huella).not.toBe(sim1.huella);
  });

  it('permite reconstruir con la misma cantidad de cuotas (solo cambia la distribución)', async () => {
    const calcularMismo = () => ({
      ...calcularDosCuotas(),
      cantidad: 4,
      cuotas: creditoHistorico.cuotas.map((c, i) => ({
        numeroCuota: i + 1,
        fechaVencimiento: c.fechaVencimiento,
        monto: 320_000,
        montoCapital: 320_000,
        montoInteres: 0,
        estado: 'PENDIENTE' as const,
        montoPagado: 0,
      })),
    });
    const { prisma } = prismaDePrueba();
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      { ...cambios, cantidadCuotas: 4 },
      admin,
      calcularMismo,
    );
    expect(sim.cuotas).toHaveLength(4);
    expect(sim.saldoPendiente).toBe(540_000);
  });

  it('rechaza cuando el plan nuevo no puede absorber el abono registrado', async () => {
    // Abono $700.000 sobre un plan nuevo de una sola cuota de $640.000:
    // sobrarían $60.000 sin obligación que los explique.
    const unaSola = () => ({
      monto: 1_280_000,
      interesTotal: 0,
      cantidad: 1,
      plazoInteresMeses: null,
      cuotas: [
        {
          numeroCuota: 1,
          fechaVencimiento: dia('2026-06-01'),
          monto: 640_000,
          montoCapital: 640_000,
          montoInteres: 0,
          estado: 'PENDIENTE' as const,
          montoPagado: 0,
        },
      ],
    });
    const abonado700 = {
      ...creditoHistorico,
      saldoPendiente: 580_000,
      totalPagado: 700_000,
      capitalPagado: 700_000,
      cuotas: [
        cuotaHistorica(1, '2026-01-12', 'PAGADA', 320_000, '2026-01-10'),
        cuotaHistorica(2, '2026-01-19', 'PAGADA', 320_000, '2026-01-17'),
        cuotaHistorica(3, '2026-01-26', 'PARCIAL', 60_000, '2026-01-24'),
        cuotaHistorica(4, '2026-02-02', 'PENDIENTE', 0),
      ],
    };
    const { prisma } = prismaDePrueba(abonado700);
    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-hist-1',
        { ...cambios, cantidadCuotas: 1 },
        admin,
        unaSola,
      ),
    ).rejects.toThrow(/supera el total del plan/);
  });

  it('ARTICULO histórico sin asiento previo: permite reconstruir retirando la inicial a 0 sin mover caja', async () => {
    // Precio $1.490.000, inicial $210.000, monto $1.280.000 -> pasa a inicial 0, monto $1.490.000.
    const calcularSinInicial = () => ({
      monto: 1_490_000,
      interesTotal: 0,
      cantidad: 2,
      plazoInteresMeses: null,
      cuotas: [1, 2].map((numeroCuota) => ({
        numeroCuota,
        fechaVencimiento: dia(`2026-0${numeroCuota + 1}-05`),
        monto: 745_000,
        montoCapital: 745_000,
        montoInteres: 0,
        estado: 'PENDIENTE' as const,
        montoPagado: 0,
      })),
    });
    const { prisma, tx } = prismaDePrueba(creditoHistorico);
    Object.assign(tx, {
      journalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
    });
    const cambiosSinInicial = {
      ...cambios,
      cantidadCuotas: 2,
      cuotaInicial: 0,
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambiosSinInicial,
      admin,
      calcularSinInicial,
    );
    expect(sim.ajusteVenta).toBeNull();
    expect(sim.totalFinal).toBe(1_490_000);
    // Abonado previo $740.000 sobre $1.490.000 -> saldo $750.000.
    expect(sim.saldoPendiente).toBe(750_000);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambiosSinInicial,
      admin,
      calcularSinInicial,
      {
        confirmar: {
          ...cambiosSinInicial,
          huella: sim.huella,
          motivo: 'El cliente no dio cuota inicial; se financia completo.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );

    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          monto: 1_490_000,
          cuotaInicial: 0,
          saldoPendiente: 750_000,
        }),
      }),
    );
  });

  it('ARTICULO contabilizado: al reconstruir retirando la inicial a 0 registra ajuste contable y movimiento de caja', async () => {
    const calcularSinInicial = () => ({
      monto: 1_490_000,
      interesTotal: 0,
      cantidad: 2,
      plazoInteresMeses: null,
      cuotas: [1, 2].map((numeroCuota) => ({
        numeroCuota,
        fechaVencimiento: dia(`2026-0${numeroCuota + 1}-05`),
        monto: 745_000,
        montoCapital: 745_000,
        montoInteres: 0,
        estado: 'PENDIENTE' as const,
        montoPagado: 0,
      })),
    });
    const { prisma, tx } = prismaDePrueba(creditoHistorico);
    const transaccionCreate = jest.fn().mockResolvedValue({ id: 'tx-ajs-1' });
    Object.assign(tx, {
      journalEntry: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'venta-1',
          lines: [{ cajaId: 'caja-oficina', accountCode: '1.1.1' }],
        }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: transaccionCreate,
      },
    });
    const ledger = {
      registrarAjusteCartera: jest.fn(),
      registrarAjusteVentaArticulo: jest
        .fn()
        .mockResolvedValue({ id: 'asiento-venta-1' }),
      registrarAjusteCostoArticulo: jest.fn(),
      registrarExcedenteCuota: jest.fn(),
    };
    const cambiosSinInicial = {
      ...cambios,
      cantidadCuotas: 2,
      cuotaInicial: 0,
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambiosSinInicial,
      admin,
      calcularSinInicial,
      { ledger },
    );
    expect(sim.ajusteVenta).toEqual({
      precioAnterior: 1_490_000,
      precioNuevo: 1_490_000,
      inicialAnterior: 210_000,
      inicialNueva: 0,
      cajaId: 'caja-oficina',
      cuentaCaja: '1.1.1',
    });

    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      cambiosSinInicial,
      admin,
      calcularSinInicial,
      {
        confirmar: {
          ...cambiosSinInicial,
          huella: sim.huella,
          motivo: 'Anulación de inicial por error de captura.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger,
        generarNumero: (p) => `${p}-001`,
      },
    );

    expect(transaccionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          numeroTransaccion: 'AJS-001',
          cajaId: 'caja-oficina',
          tipo: 'EGRESO',
          monto: 210_000,
          tipoReferencia: 'AJUSTE_CUOTA_INICIAL',
        }),
      }),
    );
    expect(ledger.registrarAjusteVentaArticulo).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: 'prestamo-hist-1',
        precioAnterior: 1_490_000,
        precioNuevo: 1_490_000,
        inicialAnterior: 210_000,
        inicialNueva: 0,
        cajaId: 'caja-oficina',
        cuentaCaja: '1.1.1',
      }),
      tx,
    );
  });

  it('tolera que la reconstrucción cambie el interés total al modificar el plazo', async () => {
    const creditoConInteres = {
      ...creditoHistorico,
      tipoPrestamo: 'EFECTIVO',
      monto: 1_000_000,
      interesTotal: 100_000,
      saldoPendiente: 600_000,
      totalPagado: 500_000,
      capitalPagado: 500_000,
      cuotas: creditoHistorico.cuotas.slice(0, 2).map((c, i) => ({
        ...c,
        monto: 550_000,
        montoCapital: 500_000,
        montoInteres: 50_000,
        montoPagado: i === 0 ? 500_000 : 0,
        estado: i === 0 ? 'PARCIAL' : 'PENDIENTE',
      })),
    };
    const { prisma, tx } = prismaDePrueba(creditoConInteres);
    const calcNuevoInteres = () => ({
      monto: 1_000_000,
      interesTotal: 60_000,
      cantidad: 2,
      plazoInteresMeses: 2,
      cuotas: [
        { numeroCuota: 1, fechaVencimiento: dia('2026-02-01'), monto: 530_000, montoCapital: 500_000, montoInteres: 30_000 },
        { numeroCuota: 2, fechaVencimiento: dia('2026-03-01'), monto: 530_000, montoCapital: 500_000, montoInteres: 30_000 },
      ],
    });
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      { version: creditoHistorico.version, cantidadCuotas: 2, plazoMeses: 2, reconstruirPlan: true },
      admin,
      calcNuevoInteres,
    );
    expect(sim.interesTotal).toBe(60_000);
    expect(sim.saldoPendiente).toBe(560_000);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-hist-1',
      { version: creditoHistorico.version, cantidadCuotas: 2, plazoMeses: 2, reconstruirPlan: true },
      admin,
      calcNuevoInteres,
      {
        confirmar: {
          version: creditoHistorico.version,
          cantidadCuotas: 2,
          plazoMeses: 2,
          reconstruirPlan: true,
          huella: sim.huella,
          motivo: 'Ajuste de plazo e interés en reconstrucción.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
      },
    );

    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          interesTotal: 60_000,
          saldoPendiente: 560_000,
          plazoMeses: 2,
        }),
      }),
    );
  });
});
