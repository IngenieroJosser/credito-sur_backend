import { RolUsuario } from '@prisma/client';
import type { UsuarioAutenticado } from '../common/types';
import { editarPlanAdministrativo } from './editar-plan-administrativo';
import type { PrismaService } from '../prisma/prisma.service';

const dia = (d: string) => new Date(d + 'T12:00:00-05:00');

const cuota = (numeroCuota: number, fecha: string) => ({
  id: `cuota-${numeroCuota}`,
  numeroCuota,
  fechaVencimiento: dia(fecha),
  fechaVencimientoProrroga: null,
  extensionId: null,
  monto: 275_000,
  montoCapital: 250_000,
  montoInteres: 25_000,
  montoPagado: 0,
  montoInteresMora: 0,
  estado: 'PENDIENTE' as const,
  fechaPago: null,
  _count: { detallesPago: 0 },
  detallesPago: [],
});

const creditoContabilizado = {
  id: 'prestamo-1',
  version: 3,
  eliminadoEn: null,
  tipoPrestamo: 'EFECTIVO',
  estado: 'ACTIVO',
  estadoAprobacion: 'APROBADO',
  cargaHistoricaEn: null,
  monto: 1_000_000,
  cuotaInicial: 0,
  precioVentaArticulo: null,
  costoArticulo: null,
  interesTotal: 100_000,
  saldoPendiente: 1_100_000,
  interesCondonado: 0,
  frecuenciaPago: 'MENSUAL' as const,
  tipoAmortizacion: 'INTERES_SIMPLE' as const,
  tasaInteres: 5,
  plazoMeses: 4,
  cantidadCuotas: 4,
  fechaInicio: dia('2026-01-10'),
  fechaPrimerCobro: dia('2026-02-10'),
  notas: null,
  totalPagado: 0,
  capitalPagado: 0,
  interesPagado: 0,
  interesMoraPagado: 0,
  cuotas: [
    cuota(1, '2028-01-10'),
    cuota(2, '2028-02-10'),
    cuota(3, '2028-03-10'),
    cuota(4, '2028-04-10'),
  ],
};

const calcular = () => ({
  monto: 1_000_000,
  interesTotal: 100_000,
  cantidad: 4,
  plazoInteresMeses: 4,
  cuotas: [
    { fechaVencimiento: dia('2028-05-10') },
    { fechaVencimiento: dia('2028-06-10') },
    { fechaVencimiento: dia('2028-07-10') },
    { fechaVencimiento: dia('2028-08-10') },
  ],
});

const admin: UsuarioAutenticado = { id: 'admin-1', rol: RolUsuario.ADMIN };
const ledger = {
  registrarAjusteCartera: jest.fn().mockResolvedValue({ id: 'ajuste-1' }),
  registrarAjusteVentaArticulo: jest
    .fn()
    .mockResolvedValue({ id: 'ajuste-venta-1' }),
  registrarAjusteCostoArticulo: jest
    .fn()
    .mockResolvedValue({ id: 'ajuste-costo-1' }),
  registrarExcedenteCuota: jest
    .fn()
    .mockResolvedValue({ id: 'asiento-excedente-1' }),
};

function prismaDePrueba(opciones: { conAsiento?: boolean } = {}) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
    prestamo: {
      findFirst: jest.fn().mockResolvedValue(creditoContabilizado),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'prestamo-1' }),
    },
    journalEntry: {
      findFirst: jest
        .fn()
        .mockResolvedValueOnce({ id: 'asiento-cualquiera' })
        .mockResolvedValue(
          opciones.conAsiento === false ? null : { id: 'asiento-desembolso' },
        ),
    },
    transaccion: {
      findFirst: jest.fn().mockResolvedValue({ id: 'trx-1' }),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'trx-dev-1' }),
    },
    detallePago: { findMany: jest.fn().mockResolvedValue([]) },
    caja: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'caja',
        nombre: 'Banco',
        codigo: 'CAJA-BANCO',
      }),
    },
    ajusteCuota: {
      create: jest.fn().mockResolvedValue({ id: 'ajuste-cuota-1' }),
    },
    aprobacion: { findFirst: jest.fn().mockResolvedValue(null) },
    cuota: {
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'cuota-nueva' }),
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

describe('editarPlanAdministrativo', () => {
  function liquidado() {
    const base = prismaDePrueba();
    base.tx.prestamo.findFirst.mockResolvedValue({
      ...creditoContabilizado,
      estado: 'PAGADO',
      saldoPendiente: 0,
      cuotas: creditoContabilizado.cuotas.map((c) => ({
        ...c,
        estado: 'PAGADA',
        montoPagado: c.monto,
        fechaPago: c.fechaVencimiento,
      })),
    });
    return base;
  }

  it('la simulación no reabre; al confirmar solo se reabre la cuota con saldo', async () => {
    const { prisma, tx } = liquidado();
    const datos = {
      version: 3,
      correccionesCuotas: [
        { cuotaId: 'cuota-1', montoCapital: 250000, montoInteres: 35000 },
      ],
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      { confirmar: undefined, ledger: ledger, generarNumero: undefined },
    );
    expect(sim.saldoPendiente).toBe(10000);
    expect(tx.prestamo.update).not.toHaveBeenCalled();
    await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      {
        confirmar: {
          ...datos,
          motivo: 'Corregir obligación pactada',
          huella: sim.huella,
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: ledger,
        generarNumero: undefined,
      },
    );
    expect(tx.cuota.update).toHaveBeenCalledTimes(1);
    expect(tx.cuota.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          estado: 'PARCIAL',
          fechaPago: null,
          montoPagado: 275000,
        }),
      }),
    );
  });

  it('en un artículo la corrección de capital no mueve la deuda ni el precio', async () => {
    const creditoArticulo = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      monto: 1_440_000,
      cuotaInicial: 240_000,
      precioVentaArticulo: 1_680_000,
      costoArticulo: 1_200_000,
      interesTotal: 0,
      saldoPendiente: 1_440_000,
      numeroPrestamo: 'ART-1',
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2028-0${n}-10`),
        monto: 360_000,
        montoCapital: 360_000,
        montoInteres: 0,
      })),
    };
    const { prisma, tx } = prismaDePrueba();
    tx.prestamo.findFirst.mockResolvedValue(creditoArticulo);
    const datos = {
      version: 3,
      correccionesCuotas: [1, 2, 3, 4].map((n) => ({
        cuotaId: `cuota-${n}`,
        montoCapital: 400_000,
        montoInteres: 0,
      })),
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      {
        confirmar: undefined,
        ledger,
        generarNumero: undefined,
      },
    );
    // Las cuotas quedan con capital 400k (calendario de pago), pero la deuda
    // la manda el artículo: precio 1.68M − inicial 240k = 1.44M, sin cambios.
    expect(sim.totalFinal).toBe(1_440_000);
    expect(sim.saldoPendiente).toBe(1_440_000);
    expect(sim.ajusteVenta).toBeNull();
    expect(sim.ajusteCorreccion).toBeNull();
  });

  it('en un artículo divergente (monto ≠ precio − inicial) la corrección conserva la deuda registrada', async () => {
    // Cartera histórica donde lo financiado no cuadra con precio − inicial:
    // la deuda real es `monto` y las cuotas solo son calendario de cobro.
    const creditoDivergente = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      monto: 1_000_000,
      cuotaInicial: 240_000,
      precioVentaArticulo: 1_680_000, // precio − inicial = 1.44M ≠ monto
      costoArticulo: 1_200_000,
      interesTotal: 0,
      saldoPendiente: 600_000,
      capitalPagado: 400_000,
      numeroPrestamo: 'ART-DIV',
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2028-0${n}-10`),
        monto: 250_000,
        montoCapital: 250_000,
        montoInteres: 0,
      })),
    };
    const { prisma, tx } = prismaDePrueba();
    tx.prestamo.findFirst.mockResolvedValue(creditoDivergente);
    const datos = {
      version: 3,
      correccionesCuotas: [1, 2, 3, 4].map((n) => ({
        cuotaId: `cuota-${n}`,
        montoCapital: 300_000,
        montoInteres: 0,
      })),
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      {
        confirmar: undefined,
        ledger,
        generarNumero: undefined,
      },
    );
    // 4×300k = 1.2M de capital en cuotas, pero la deuda sigue siendo monto=1M:
    // saldo = 1M − 400k pagados = 600k, sin ajustes contables.
    expect(sim.totalFinal).toBe(1_000_000);
    expect(sim.saldoPendiente).toBe(600_000);
    expect(sim.ajusteVenta).toBeNull();
    expect(sim.ajusteCorreccion).toBeNull();
  });

  it('en un artículo con calendario divergente de la deuda una edición posterior no se bloquea', async () => {
    // Caso Judith: monto $1M pero las cuotas suman $1.36M de capital. Antes la
    // validación "Σ cuotas == monto" bloqueaba CUALQUIER edición siguiente.
    const creditoDivergente = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      monto: 1_000_000,
      cuotaInicial: 240_000,
      precioVentaArticulo: 1_240_000, // precio − inicial = 1M = monto
      costoArticulo: 900_000,
      interesTotal: 0,
      saldoPendiente: 660_000,
      capitalPagado: 340_000,
      interesPagado: 0,
      numeroPrestamo: 'ART-JUD',
      cuotas: [
        {
          ...cuota(1, '2028-01-10'),
          monto: 340_000,
          montoCapital: 340_000,
          montoInteres: 0,
          estado: 'PAGADA' as const,
          montoPagado: 340_000,
          fechaPago: dia('2028-01-10'),
        },
        ...[2, 3, 4].map((n) => ({
          ...cuota(n, `2028-0${n}-10`),
          monto: 340_000,
          montoCapital: 340_000,
          montoInteres: 0,
        })),
      ],
    };
    const { prisma, tx } = prismaDePrueba();
    tx.prestamo.findFirst.mockResolvedValue(creditoDivergente);
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      { version: 3, fechaSiguienteCuota: '2029-01-10' },
      admin,
      calcular,
      { confirmar: undefined, ledger, generarNumero: undefined },
    );
    // La cuota 1 está protegida (pagada); las 3 futuras reparten la deuda
    // restante ($660k), no el remanente del calendario ($1.02M).
    expect(sim.saldoPendiente).toBe(660_000);
    const capitalPlan = (sim.cuotas ?? []).reduce(
      (s: number, c: { montoCapital?: number }) =>
        s + Number(c.montoCapital ?? 0),
      0,
    );
    expect(capitalPlan).toBe(1_000_000);
  });

  it('una edición de calendario en artículo no reescribe monto ni saldo', async () => {
    const creditoDivergente = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      monto: 1_000_000,
      cuotaInicial: 240_000,
      precioVentaArticulo: 1_680_000,
      interesTotal: 0,
      saldoPendiente: 600_000,
      capitalPagado: 400_000,
      numeroPrestamo: 'ART-DIV',
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2028-0${n}-10`),
        monto: 250_000,
        montoCapital: 250_000,
        montoInteres: 0,
      })),
    };
    const { prisma, tx } = prismaDePrueba();
    tx.prestamo.findFirst.mockResolvedValue(creditoDivergente);
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      { version: 3, fechaSiguienteCuota: '2029-01-10' },
      admin,
      calcular,
      { confirmar: undefined, ledger, generarNumero: undefined },
    );
    expect(sim.totalFinal).toBe(1_000_000);
    expect(sim.saldoPendiente).toBe(600_000);
  });

  it('al cambiar el capital de un EFECTIVO las cuotas futuras se reparten el nuevo monto', async () => {
    const { prisma } = prismaDePrueba();
    const cambios = { version: 3, monto: 1_200_000 };
    const calcularCapital = () => ({
      ...calcular(),
      monto: 1_200_000,
      interesTotal: 120_000,
      cuotas: calcular().cuotas,
    });
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcularCapital,
      {
        confirmar: undefined,
        ledger,
        generarNumero: undefined,
      },
    );
    const capitalPlan = (sim.cuotas ?? []).reduce(
      (s: number, c: { montoCapital?: number }) =>
        s + Number(c.montoCapital ?? 0),
      0,
    );
    // Sin historial protegido las 4 cuotas se regeneran: el capital repartido
    // debe ser el NUEVO monto (1.2M), no el registrado (1M).
    expect(capitalPlan).toBe(1_200_000);
  });

  it('corrige la fecha de origen de un crédito ya desembolsado sin exigir ajuste de cartera', async () => {
    const { prisma, tx } = prismaDePrueba();
    const cambios = { version: 3, fechaInicio: '2026-06-01' };

    const simulacion = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcular,
    );
    expect(simulacion.ajusteCartera).toBeNull();
    expect(simulacion.estadoPropuesto).toBe('ACTIVO');

    const confirmacion = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcular,
      {
        confirmar: {
          ...cambios,
          huella: simulacion.huella,
          motivo: 'La fecha de origen estaba mal digitada.',
          tipoCambio: 'CORRECCION',
        },
        ledger: undefined,
        generarNumero: undefined,
      },
    );
    expect(confirmacion.huella).toBe(simulacion.huella);
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          fechaInicio: new Date('2026-06-01T00:00:00-05:00'),
        }),
      }),
    );
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ accion: 'EDITAR_PLAN_ADMINISTRATIVO' }),
      }),
    );
  });

  it('sigue exigiendo ajuste autorizado cuando cambia el capital de un crédito desembolsado', async () => {
    const { prisma } = prismaDePrueba();
    const cambios = { version: 3, monto: 1_200_000 };
    const calcularCapital = () => ({
      ...calcular(),
      monto: 1_200_000,
      interesTotal: 120_000,
      cuotas: calcular().cuotas,
    });

    const simulacion = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcularCapital,
      { confirmar: undefined, ledger: ledger, generarNumero: undefined },
    );
    expect(simulacion.ajusteCartera).toEqual({
      desembolsoId: 'asiento-desembolso',
      diferenciaCapital: 200_000,
    });

    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-1',
        cambios,
        admin,
        calcularCapital as never,
        {
          confirmar: {
            ...cambios,
            huella: simulacion.huella,
            motivo: 'Corrección de capital.',
            tipoCambio: 'CORRECCION',
          },
          ledger: ledger,
          generarNumero: undefined,
        },
      ),
    ).rejects.toThrow(/ajuste de cartera/);
  });

  it('corrige la inicial de un artículo contabilizado con ajuste de venta y movimiento de caja', async () => {
    const creditoArticulo = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      monto: 1_440_000,
      cuotaInicial: 240_000,
      precioVentaArticulo: 1_680_000,
      costoArticulo: 1_200_000,
      interesTotal: 0,
      saldoPendiente: 1_440_000,
      frecuenciaPago: 'MENSUAL' as const,
      numeroPrestamo: 'ART-1',
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2028-0${n}-10`),
        monto: 360_000,
        montoCapital: 360_000,
        montoInteres: 0,
      })),
    };
    const venta = {
      id: 'venta-1',
      lines: [
        {
          accountCode: '1.1.1',
          cajaId: 'caja-oficina',
          debitAmount: 240_000,
          creditAmount: 0,
        },
        {
          accountCode: '1.3.1',
          cajaId: null,
          debitAmount: 1_440_000,
          creditAmount: 0,
        },
        {
          accountCode: '3.4',
          cajaId: null,
          debitAmount: 0,
          creditAmount: 1_680_000,
        },
      ],
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
      prestamo: {
        findFirst: jest.fn().mockResolvedValue(creditoArticulo),
        update: jest.fn().mockResolvedValue({ id: 'prestamo-1' }),
      },
      journalEntry: {
        findFirst: jest
          .fn()
          .mockImplementation(
            ({ where }: { where: { referenceType?: string } }) =>
              Promise.resolve(
                where.referenceType === 'VENTA_ARTICULO'
                  ? venta
                  : { id: 'venta-1' },
              ),
          ),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue({ id: 'trx-inicial' }),
        create: jest.fn().mockResolvedValue({ id: 'trx-ajuste' }),
      },
      aprobacion: { findFirst: jest.fn().mockResolvedValue(null) },
      cuota: {
        update: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const calcularArticulo = () => ({
      monto: 1_480_000,
      interesTotal: 0,
      cantidad: 4,
      plazoInteresMeses: null,
      cuotas: creditoArticulo.cuotas.map((c) => ({
        fechaVencimiento: c.fechaVencimiento,
      })),
    });
    const generarNumero = jest.fn((p: string) => `${p}-test`);
    const cambios = { version: 3, cuotaInicial: 200_000 };

    const simulacion = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcularArticulo,
      { confirmar: undefined, ledger: ledger, generarNumero: generarNumero },
    );
    expect(simulacion.ajusteVenta).toEqual(
      expect.objectContaining({
        precioAnterior: 1_680_000,
        precioNuevo: 1_680_000,
        inicialAnterior: 240_000,
        inicialNueva: 200_000,
        cajaId: 'caja-oficina',
        cuentaCaja: '1.1.1',
      }),
    );

    await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcularArticulo,
      {
        confirmar: {
          ...cambios,
          huella: simulacion.huella,
          motivo: 'La inicial real fue $200.000.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: ledger,
        generarNumero: generarNumero,
      },
    );

    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cajaId: 'caja-oficina',
          tipo: 'EGRESO',
          monto: 40_000,
          tipoReferencia: 'AJUSTE_CUOTA_INICIAL',
          referenciaId: 'prestamo-1',
        }),
      }),
    );
    expect(ledger.registrarAjusteVentaArticulo).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: 'prestamo-1',
        precioAnterior: 1_680_000,
        precioNuevo: 1_680_000,
        inicialAnterior: 240_000,
        inicialNueva: 200_000,
        cajaId: 'caja-oficina',
        cuentaCaja: '1.1.1',
      }),
      tx,
    );
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          monto: 1_480_000,
          cuotaInicial: 200_000,
          saldoPendiente: 1_480_000,
        }),
      }),
    );
  });

  it('cambia el artículo asociado moviendo stock y ajustando el costo reconocido', async () => {
    const creditoArticulo = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      productoId: 'prod-viejo',
      cantidadProducto: 2,
      monto: 1_440_000,
      cuotaInicial: 240_000,
      precioVentaArticulo: 1_680_000,
      costoArticulo: 1_200_000,
      interesTotal: 0,
      saldoPendiente: 1_440_000,
      numeroPrestamo: 'ART-2',
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2028-0${n}-10`),
        monto: 360_000,
        montoCapital: 360_000,
        montoInteres: 0,
      })),
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
      prestamo: {
        findFirst: jest.fn().mockResolvedValue(creditoArticulo),
        update: jest.fn().mockResolvedValue({ id: 'prestamo-1' }),
      },
      producto: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'prod-nuevo',
          nombre: 'Nevera nueva',
          costo: 700_000,
          stock: 5,
        }),
        findUnique: jest.fn().mockResolvedValue({ nombre: 'Nevera vieja' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      journalEntry: {
        findFirst: jest.fn().mockResolvedValue({ id: 'venta-1' }),
      },
      aprobacion: { findFirst: jest.fn().mockResolvedValue(null) },
      cuota: {
        update: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const calcularArticulo = () => ({
      monto: 1_440_000,
      interesTotal: 0,
      cantidad: 4,
      plazoInteresMeses: null,
      cuotas: creditoArticulo.cuotas.map((c) => ({
        fechaVencimiento: c.fechaVencimiento,
      })),
    });
    const cambios = { version: 3, productoId: 'prod-nuevo' };

    const simulacion = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcularArticulo,
      { confirmar: undefined, ledger: ledger, generarNumero: undefined },
    );
    expect(simulacion.cambioArticulo).toEqual(
      expect.objectContaining({
        productoAnteriorId: 'prod-viejo',
        productoNuevoId: 'prod-nuevo',
        unidades: 2,
        costoAnterior: 1_200_000,
        costoNuevo: 1_400_000,
      }),
    );

    await expect(
      editarPlanAdministrativo(
        prisma,
        'prestamo-1',
        cambios,
        admin,
        calcularArticulo as never,
        {
          confirmar: {
            ...cambios,
            huella: simulacion.huella,
            motivo: 'Se entregó otra nevera.',
            tipoCambio: 'CORRECCION',
          },
          ledger: ledger,
          generarNumero: undefined,
        },
      ),
    ).rejects.toThrow(/ajuste de cartera/);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcularArticulo,
      {
        confirmar: {
          ...cambios,
          huella: simulacion.huella,
          motivo: 'Se entregó otra nevera.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger: ledger,
        generarNumero: undefined,
      },
    );

    expect(tx.producto.updateMany).toHaveBeenCalledWith({
      where: { id: 'prod-nuevo', stock: { gte: 2 } },
      data: { stock: { decrement: 2 } },
    });
    expect(tx.producto.update).toHaveBeenCalledWith({
      where: { id: 'prod-viejo' },
      data: { stock: { increment: 2 } },
    });
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          productoId: 'prod-nuevo',
          precioProductoId: null,
          costoArticulo: 1_400_000,
          margenArticulo: 280_000,
        }),
      }),
    );
    expect(ledger.registrarAjusteCostoArticulo).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: 'prestamo-1',
        costoAnterior: 1_200_000,
        costoNuevo: 1_400_000,
      }),
      tx,
    );
  });

  it('tolera corregir cuotas de artículo de 212.500 a 170.000 cuando no quedan cuotas futuras', async () => {
    const creditoArticulo = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      productoId: 'prod-1',
      cantidadProducto: 1,
      monto: 850_000,
      cuotaInicial: 0,
      precioVentaArticulo: 850_000,
      interesTotal: 0,
      saldoPendiente: 850_000,
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2025-0${n}-10`),
        monto: 212_500,
        montoCapital: 212_500,
        montoInteres: 0,
      })),
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: unknown) => unknown) =>
          cb({
            $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
            prestamo: {
              findFirst: jest.fn().mockResolvedValue(creditoArticulo),
            },
            aprobacion: { findFirst: jest.fn().mockResolvedValue(null) },
            journalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
            transaccion: { findFirst: jest.fn().mockResolvedValue(null) },
          }),
        ),
    } as unknown as PrismaService;
    const calcular = () => ({
      monto: 850_000,
      interesTotal: 0,
      cantidad: 4,
      plazoInteresMeses: null,
      cuotas: creditoArticulo.cuotas,
    });
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      {
        version: 3,
        correccionesCuotas: creditoArticulo.cuotas.map((c) => ({
          cuotaId: c.id,
          montoCapital: 170_000,
          montoInteres: 0,
        })),
      },
      admin,
      calcular,
      { confirmar: undefined, ledger, generarNumero: undefined },
    );

    expect(sim.cuotas?.every((c) => Number(c.monto) === 170_000)).toBe(true);
    // La deuda del artículo sigue gobernada por precio − inicial ($850.000).
    expect(sim.totalFinal).toBe(850_000);
  });

  it('al corregir varias cuotas con excedente lo reconoce como saldo a favor y actualiza los totales del crédito', async () => {
    const creditoArticulo = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      monto: 680_000,
      cuotaInicial: 0,
      precioVentaArticulo: 680_000,
      costoArticulo: 500_000,
      interesTotal: 0,
      saldoPendiente: 680_000,
      totalPagado: 0,
      capitalPagado: 0,
      interesPagado: 0,
      frecuenciaPago: 'QUINCENAL' as const,
      numeroPrestamo: 'ART-EXC',
      cuotas: [1, 2, 3, 4].map((n) => ({
        ...cuota(n, `2028-0${n}-10`),
        monto: 170_000,
        montoCapital: 170_000,
        montoInteres: 0,
      })),
    };
    const updatePrestamo = jest.fn().mockResolvedValue({ id: 'prestamo-1' });
    const updateCuota = jest.fn().mockResolvedValue({});
    const createAjuste = jest.fn().mockResolvedValue({ id: 'ajuste-1' });
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
      prestamo: {
        findFirst: jest.fn().mockResolvedValue(creditoArticulo),
        update: updatePrestamo,
      },
      aprobacion: { findFirst: jest.fn().mockResolvedValue(null) },
      journalEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      transaccion: { findFirst: jest.fn().mockResolvedValue(null) },
      cuota: {
        findMany: jest.fn().mockResolvedValue(creditoArticulo.cuotas),
        update: updateCuota,
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      ajusteCuota: { create: createAjuste },
      registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const calcular = () => ({
      monto: 680_000,
      interesTotal: 0,
      cantidad: 4,
      plazoInteresMeses: null,
      cuotas: creditoArticulo.cuotas,
    });
    const cambios = {
      version: 3,
      correccionesCuotas: [
        { cuotaId: 'cuota-1', montoCapital: 170_000, montoInteres: 0, montoPagado: 200_000 },
        { cuotaId: 'cuota-2', montoCapital: 170_000, montoInteres: 0, montoPagado: 250_000 },
      ],
    };

    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcular,
      { confirmar: undefined, ledger, generarNumero: undefined },
    );

    expect(sim.excedente?.total).toBe(110_000);
    expect(sim.saldoPendiente).toBe(340_000);
    expect(Number(sim.cuotas?.[0]?.montoPagado)).toBe(170_000);
    expect(Number(sim.cuotas?.[1]?.montoPagado)).toBe(170_000);
    expect(Number(sim.cuotas?.[2]?.montoPagado)).toBe(0);

    await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      cambios,
      admin,
      calcular,
      {
        confirmar: {
          ...cambios,
          motivo: 'Corregir abonos reales con excedente a capital',
          huella: sim.huella,
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger,
        generarNumero: undefined,
      },
    );

    expect(updatePrestamo).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          // El excedente queda como saldo a favor (pasivo 2.4), no como
          // capital pagado: solo los $340.000 aplicados a cuotas son capital.
          totalPagado: 450_000,
          capitalPagado: 340_000,
          saldoPendiente: 340_000,
        }),
      }),
    );
    expect(createAjuste).toHaveBeenCalledTimes(2);
  });

  it('un artículo cuyas cuotas quedan todas PAGADA con saldo real pendiente no queda PAGADO', async () => {
    // Caso real del backup (HIST-632e5b...): edición administrativa corrige
    // 3 cuotas de $833.333 a $250.000 con abonado de $250.000 cada una. El
    // calendario queda agotado (plan.saldo = 0) pero la deuda del artículo
    // (precio 3M - inicial 500k - abonado 750k) sigue en $1.750.000.
    const creditoHistorico = {
      ...creditoContabilizado,
      tipoPrestamo: 'ARTICULO',
      estado: 'EN_MORA' as const,
      monto: 2_500_000,
      cuotaInicial: 500_000,
      precioVentaArticulo: 3_000_000,
      costoArticulo: 0,
      interesTotal: 0,
      saldoPendiente: 2_500_000,
      totalPagado: 0,
      capitalPagado: 0,
      interesPagado: 0,
      interesMoraPagado: 0,
      interesCondonado: 0,
      frecuenciaPago: 'QUINCENAL' as const,
      plazoMeses: 5,
      cantidadCuotas: 3,
      fechaInicio: dia('2026-09-14'),
      fechaPrimerCobro: dia('2026-09-30'),
      fechaFin: dia('2026-10-30'),
      cuotas: [
        { monto: 833_333, fecha: '2026-09-30' },
        { monto: 833_333, fecha: '2026-10-15' },
        { monto: 833_334, fecha: '2026-10-30' },
      ].map(({ monto, fecha }, i) => ({
        ...cuota(i + 1, fecha),
        monto,
        montoCapital: monto,
        montoInteres: 0,
        montoPagado: 0,
        montoInteresMora: 0,
        estado: 'PENDIENTE' as const,
        fechaPago: null,
      })),
    };
    const { prisma, tx } = prismaDePrueba();
    tx.prestamo.findFirst.mockResolvedValue(creditoHistorico);
    const datos = {
      version: 3,
      correccionesCuotas: creditoHistorico.cuotas.map((c) => ({
        cuotaId: c.id,
        montoCapital: 250_000,
        montoInteres: 0,
        montoPagado: 250_000,
      })),
    };

    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      { confirmar: undefined, ledger, generarNumero: undefined },
    );

    expect(sim.saldoPendiente).toBe(1_750_000);
    expect(sim.estadoPropuesto).not.toBe('PAGADO');
    expect(['ACTIVO', 'EN_MORA']).toContain(sim.estadoPropuesto);
  });

  it('al confirmar esa edición materializa cuotas nuevas y devuelve el artículo a EN_MORA en la misma transacción', async () => {
    // Mismo caso con fechas de calendario ya vencidas: las cuotas nuevas
    // también quedan vencidas y el crédito vuelve a EN_MORA de inmediato.
    const creditoHistorico = {
      ...creditoContabilizado,
      numeroPrestamo: 'HIST-632e5b',
      tipoPrestamo: 'ARTICULO',
      estado: 'EN_MORA' as const,
      monto: 2_500_000,
      cuotaInicial: 500_000,
      precioVentaArticulo: 3_000_000,
      costoArticulo: 0,
      interesTotal: 0,
      saldoPendiente: 1_750_000,
      totalPagado: 0,
      capitalPagado: 0,
      interesPagado: 0,
      interesMoraPagado: 0,
      interesCondonado: 0,
      frecuenciaPago: 'QUINCENAL' as const,
      plazoMeses: 5,
      cantidadCuotas: 3,
      fechaInicio: dia('2020-09-14'),
      fechaPrimerCobro: dia('2020-09-30'),
      fechaFin: dia('2020-10-30'),
      cuotas: [
        { monto: 833_333, fecha: '2020-09-30' },
        { monto: 833_333, fecha: '2020-10-15' },
        { monto: 833_334, fecha: '2020-10-30' },
      ].map(({ monto, fecha }, i) => ({
        ...cuota(i + 1, fecha),
        monto,
        montoCapital: monto,
        montoInteres: 0,
        montoPagado: 0,
        montoInteresMora: 0,
        estado: 'PENDIENTE' as const,
        fechaPago: null,
      })),
    };
    const { prisma, tx } = prismaDePrueba();
    tx.prestamo.findFirst.mockResolvedValue(creditoHistorico);
    const datos = {
      version: 3,
      correccionesCuotas: creditoHistorico.cuotas.map((c) => ({
        cuotaId: c.id,
        montoCapital: 250_000,
        montoInteres: 0,
        montoPagado: 250_000,
      })),
    };
    const sim = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      { confirmar: undefined, ledger, generarNumero: undefined },
    );
    // La simulación ya refleja que las cuotas nuevas vencerán en el pasado.
    expect(sim.estadoPropuesto).toBe('EN_MORA');
    // Así queda el crédito en la base tras persistir el plan corregido.
    tx.cuota.createMany.mockResolvedValueOnce({ count: 7 });
    tx.prestamo.findUnique.mockResolvedValue({
      id: 'prestamo-1',
      numeroPrestamo: 'HIST-632e5b',
      estadoAprobacion: 'APROBADO',
      tipoPrestamo: 'ARTICULO',
      estado: 'EN_MORA',
      frecuenciaPago: 'QUINCENAL',
      saldoPendiente: 1_750_000,
      interesTotal: 0,
      interesPagado: 0,
      interesCondonado: 0,
      cuotas: creditoHistorico.cuotas.map((c) => ({
        ...c,
        monto: 250_000,
        montoCapital: 250_000,
        montoInteres: 0,
        montoPagado: 250_000,
        estado: 'PAGADA' as const,
        fechaPago: c.fechaVencimiento,
        detallesPago: [],
        ajustesDestino: [],
      })),
    });

    const confirmacion = await editarPlanAdministrativo(
      prisma,
      'prestamo-1',
      datos,
      admin,
      calcular,
      {
        confirmar: {
          ...datos,
          motivo: 'Corregir obligación pactada de las cuotas',
          huella: sim.huella,
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        },
        ledger,
        generarNumero: undefined,
      },
    );

    expect(confirmacion.estadoPropuesto).toBe('EN_MORA');
    expect(confirmacion.saldoPendiente).toBe(1_750_000);
    expect(sim.cuotas).toHaveLength(10);
    expect(confirmacion.cuotas).toEqual(sim.cuotas);
    expect(tx.cuota.createMany).toHaveBeenCalledTimes(1);
    const nuevas = tx.cuota.createMany.mock.calls[0][0].data;
    expect(nuevas).toHaveLength(7);
    expect(nuevas[0]).toMatchObject({
      prestamoId: 'prestamo-1',
      numeroCuota: 4,
      monto: 250_000,
      estado: 'VENCIDA',
    });
    // El plan ya persistió EN_MORA: la materialización solo agrega cuotas,
    // sin cambiar de nuevo el estado, y deja el crédito en la ruta hoy.
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'prestamo-1' }),
        data: expect.objectContaining({ estado: 'EN_MORA' }),
      }),
    );
    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'prestamo-1' }),
        data: expect.objectContaining({
          cantidadCuotas: 10,
        }),
      }),
    );
    expect(tx.prestamo.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cantidadCuotas: 10,
          estado: 'ACTIVO',
        }),
      }),
    );
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          accion: 'MATERIALIZAR_CUOTAS_SALDO_DESCUBIERTO',
          usuarioId: 'admin-1',
          rolUsuario: RolUsuario.ADMIN,
          valoresNuevos: expect.objectContaining({
            origen: 'EDICION_PLAN_ADMINISTRATIVO',
            cuotasCreadas: 7,
          }),
        }),
      }),
    );
    const auditoriaMaterializacion = tx.registroAuditoria.create.mock.calls
      .map((c) => c[0]?.data)
      .find((d) => d?.accion === 'MATERIALIZAR_CUOTAS_SALDO_DESCUBIERTO');
    expect(auditoriaMaterializacion?.valoresNuevos?.estadoAnterior).toBeUndefined();
    expect(auditoriaMaterializacion?.valoresNuevos?.estadoNuevo).toBeUndefined();
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          accion: 'EDITAR_PLAN_ADMINISTRATIVO',
          valoresNuevos: expect.objectContaining({ estado: 'EN_MORA' }),
          cambios: expect.objectContaining({
            materializacion: expect.objectContaining({
              cuotasCreadas: 7,
            }),
          }),
        }),
      }),
    );
  });
});
