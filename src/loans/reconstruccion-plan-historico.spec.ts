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
      numeroCuota: 1, fechaVencimiento: dia('2026-01-12'), monto: 640_000,
      montoCapital: 640_000, montoInteres: 0, estado: 'PENDIENTE' as const, montoPagado: 0,
    },
    {
      numeroCuota: 2, fechaVencimiento: dia('2026-01-19'), monto: 640_000,
      montoCapital: 640_000, montoInteres: 0, estado: 'PENDIENTE' as const, montoPagado: 0,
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
    ajusteCuota: { count: jest.fn().mockResolvedValue(0), create: jest.fn() },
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
      prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas,
    );
    expect(sim.cuotas).toHaveLength(2);
    expect(sim.cuotas[0]).toEqual(expect.objectContaining({
      numeroCuota: 1, monto: 640_000, montoPagado: 640_000,
    }));
    expect(sim.cuotas[1]).toEqual(expect.objectContaining({
      numeroCuota: 2, monto: 640_000, montoPagado: 100_000,
    }));
    expect(sim.saldoPendiente).toBe(540_000);
    expect(sim.cuotasConservadas).toBe(0);
    expect(sim.huella).toMatch(/^[a-f0-9]{64}$/);
    expect(tx.cuota.deleteMany).not.toHaveBeenCalled();
    expect(tx.prestamo.update).not.toHaveBeenCalled();
  });

  it('confirma: reemplaza las cuotas y conserva los totales del crédito', async () => {
    const { prisma, tx } = prismaDePrueba();
    const sim = await editarPlanAdministrativo(
      prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas,
    );
    await editarPlanAdministrativo(
      prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas,{ confirmar: {
        ...cambios,
        huella: sim.huella,
        motivo: 'El plan importado tenía cuotas ficticias.',
        tipoCambio: 'CORRECCION',
        autorizaAjusteCartera: true,
      }, ledger: undefined, generarNumero: undefined });

    expect(tx.cuota.deleteMany).toHaveBeenCalledWith({ where: { prestamoId: 'prestamo-hist-1' } });
    expect(tx.cuota.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ numeroCuota: 1, estado: 'PAGADA', montoPagado: 640_000 }),
        expect.objectContaining({ numeroCuota: 2, estado: 'PARCIAL', montoPagado: 100_000 }),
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

  it('rechaza créditos que no son de carga histórica', async () => {
    const { prisma } = prismaDePrueba({ ...creditoHistorico, cargaHistoricaEn: null });
    await expect(
      editarPlanAdministrativo(prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas),
    ).rejects.toThrow(/cartera histórica/);
  });

  it('rechaza cuando una cuota tiene pagos reales detrás', async () => {
    const credito = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 0 ? { ...c, _count: { detallesPago: 1 } } : c),
    };
    const { prisma } = prismaDePrueba(credito);
    await expect(
      editarPlanAdministrativo(prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas),
    ).rejects.toThrow(/pagos reales/);
  });

  it('rechaza cuando una cuota tiene prórroga o ajustes', async () => {
    const conProrroga = {
      ...creditoHistorico,
      cuotas: creditoHistorico.cuotas.map((c, i) =>
        i === 1 ? { ...c, fechaVencimientoProrroga: dia('2026-01-26') } : c),
    };
    await expect(
      editarPlanAdministrativo(
        prismaDePrueba(conProrroga).prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas),
    ).rejects.toThrow(/prórroga/);

    const { prisma, tx } = prismaDePrueba();
    tx.ajusteCuota.count.mockResolvedValue(1);
    await expect(
      editarPlanAdministrativo(prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas),
    ).rejects.toThrow(/ajustes de excedente/);
  });

  it('rechaza cambios financieros y exige el número de cuotas', async () => {
    const { prisma } = prismaDePrueba();
    await expect(
      editarPlanAdministrativo(
        prisma, 'prestamo-hist-1', { ...cambios, monto: 999_999 }, admin, calcularDosCuotas),
    ).rejects.toThrow(/edición normal/);
    await expect(
      editarPlanAdministrativo(
        prisma, 'prestamo-hist-1', { version: 5, reconstruirPlan: true }, admin, calcularDosCuotas),
    ).rejects.toThrow(/número de cuotas/);
  });

  it('rechaza si el plan registrado no concilia con los totales', async () => {
    const { prisma } = prismaDePrueba({ ...creditoHistorico, saldoPendiente: 999_999 });
    await expect(
      editarPlanAdministrativo(prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas),
    ).rejects.toThrow(/no concilia/);
  });

  it('exige autorización explícita al confirmar', async () => {
    const { prisma } = prismaDePrueba();
    const sim = await editarPlanAdministrativo(
      prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas,
    );
    await expect(
      editarPlanAdministrativo(
        prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas,{ confirmar: {
          ...cambios,
          huella: sim.huella,
          motivo: 'Plan ficticio importado.',
          tipoCambio: 'CORRECCION',
        }, ledger: undefined, generarNumero: undefined }),
    ).rejects.toThrow(/autorícela/);
  });

  it('rechaza una huella vencida', async () => {
    const { prisma } = prismaDePrueba();
    await expect(
      editarPlanAdministrativo(
        prisma, 'prestamo-hist-1', cambios, admin, calcularDosCuotas,{ confirmar: {
          ...cambios,
          huella: 'a'.repeat(64),
          motivo: 'Plan ficticio importado.',
          tipoCambio: 'CORRECCION',
          autorizaAjusteCartera: true,
        }, ledger: undefined, generarNumero: undefined }),
    ).rejects.toThrow(/cambió después de la simulación/);
  });
});
