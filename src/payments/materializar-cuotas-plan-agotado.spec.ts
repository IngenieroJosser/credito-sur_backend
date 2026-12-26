import { RolUsuario } from '@prisma/client';
import type { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import {
  materializarCuotasDePrestamoEnTx,
  materializarCuotasPlanAgotado,
  planMaterializacion,
} from './materializar-cuotas-plan-agotado';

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

  it('no aumenta el valor de la cuota aunque necesite más de 120', () => {
    expect(planMaterializacion(121_001, 1000)).toEqual({ cantidad: 122, valorCuota: 1000, valorAjustado: false });
  });

  it('rechaza un importe sin referencia o una expansión desproporcionada', () => {
    expect(() => planMaterializacion(500, 0)).toThrow();
    expect(() => planMaterializacion(10_000_000, 1_000)).toThrow();
    expect(() => planMaterializacion(123.45, 1000)).toThrow();
  });
});

describe('materializarCuotasDePrestamoEnTx', () => {
  function cuotaPagada(
    numeroCuota: number,
    monto: number,
    fechaVencimiento: Date,
  ) {
    return {
      id: `cuota-${numeroCuota}`,
      numeroCuota,
      estado: 'PAGADA' as const,
      monto,
      montoCapital: monto,
      montoInteres: 0,
      montoInteresMora: 0,
      montoPagado: monto,
      fechaVencimiento,
      fechaVencimientoProrroga: null,
      detallesPago: [],
      ajustesDestino: [],
    };
  }

  function montarTx(prestamo: {
    estado: 'PAGADO' | 'ACTIVO' | 'EN_MORA';
    saldoPendiente: number;
    cuotas: ReturnType<typeof cuotaPagada>[];
  }) {
    const createCuota = jest.fn().mockResolvedValue({});
    const updatePrestamo = jest.fn().mockResolvedValue({});
    const crearAuditoria = jest.fn().mockResolvedValue({});
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
      prestamo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          numeroPrestamo: 'HIST-632e5b',
          tipoPrestamo: 'ARTICULO',
          estadoAprobacion: 'APROBADO',
          frecuenciaPago: 'QUINCENAL',
          interesTotal: 0,
          interesPagado: 0,
          interesCondonado: 0,
          ...prestamo,
        }),
        update: updatePrestamo,
      },
      cuota: { createMany: jest.fn(async ({ data }) => {
        data.forEach((fila: unknown) => createCuota({data: fila}));
        return { count: data.length };
      }) },
      registroAuditoria: { create: crearAuditoria },
    };
    return {
      tx: tx as unknown as TransaccionPrisma,
      createCuota,
      updatePrestamo,
      crearAuditoria,
    };
  }

  it('recupera un PAGADO con saldo real materializando cuotas y devolviéndolo a EN_MORA si ya vencieron', async () => {
    const cuotas = [1, 2, 3].map((n) =>
      cuotaPagada(
        n,
        250_000,
        new Date(`2020-01-${String(n * 10).padStart(2, '0')}T12:00:00-05:00`),
      ),
    );
    const { tx, createCuota, updatePrestamo, crearAuditoria } = montarTx({
      estado: 'PAGADO',
      saldoPendiente: 1_750_000,
      cuotas,
    });

    const resultado = await materializarCuotasDePrestamoEnTx(
      tx,
      'prestamo-1',
      {
        actor: { id: 'admin-1', rol: RolUsuario.ADMIN },
        origen: 'EDICION_PLAN_ADMINISTRATIVO',
      },
    );

    expect(resultado).toEqual({
      cuotasCreadas: 7,
      estadoAnterior: 'PAGADO',
      estadoNuevo: 'EN_MORA',
    });
    expect(createCuota).toHaveBeenCalledTimes(7);
    expect(createCuota.mock.calls[0][0].data).toMatchObject({
      prestamoId: 'prestamo-1',
      numeroCuota: 4,
      monto: 250_000,
      estado: 'VENCIDA',
      montoPagado: 0,
    });
    expect(updatePrestamo).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'prestamo-1' },
        data: expect.objectContaining({
          cantidadCuotas: 10,
          estado: 'EN_MORA',
        }),
      }),
    );
    expect(crearAuditoria).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          usuarioId: 'admin-1',
          rolUsuario: RolUsuario.ADMIN,
          accion: 'MATERIALIZAR_CUOTAS_SALDO_DESCUBIERTO',
          valoresNuevos: expect.objectContaining({
            origen: 'EDICION_PLAN_ADMINISTRATIVO',
            estadoAnterior: 'PAGADO',
            estadoNuevo: 'EN_MORA',
            cuotasCreadas: 7,
          }),
        }),
      }),
    );
  });

  it('si las cuotas nuevas vencen en el futuro el PAGADO recuperado queda ACTIVO', async () => {
    const cuotas = [1, 2].map((n) =>
      cuotaPagada(
        n,
        170_000,
        new Date(`2099-0${n}-10T12:00:00-05:00`),
      ),
    );
    const { tx, createCuota } = montarTx({
      estado: 'PAGADO',
      saldoPendiente: 340_000,
      cuotas,
    });

    const resultado = await materializarCuotasDePrestamoEnTx(tx, 'prestamo-1');

    expect(resultado).toEqual({
      cuotasCreadas: 2,
      estadoAnterior: 'PAGADO',
      estadoNuevo: 'ACTIVO',
    });
    expect(createCuota).toHaveBeenCalledTimes(2);
  });

  it.each(['ACTIVO', 'EN_MORA'] as const)('recupera el 6/6 sin depender del estado %s', async estado => {
    const cuotas = Array.from({length:6},(_,i)=>cuotaPagada(i+1,170000,new Date('2020-01-02T12:00:00-05:00')));
    const {tx,createCuota,updatePrestamo} = montarTx({estado,saldoPendiente:680001,cuotas});
    await materializarCuotasDePrestamoEnTx(tx,'prestamo-1');
    expect(createCuota.mock.calls.map(([{data}])=>data.monto)).toEqual([170000,170000,170000,170000,1]);
    expect(updatePrestamo.mock.calls[0][0].data).toMatchObject({cantidadCuotas:11,version:{increment:1}});
  });

  it('no descuenta de la deuda una cuota terminal incompleta ni un abono superior a la cuota', async () => {
    const a=cuotaPagada(1,170000,new Date('2020-01-02T12:00:00-05:00'));
    const {tx,createCuota}=montarTx({estado:'ACTIVO',saldoPendiente:340000,cuotas:[{...a,montoPagado:100000},{...a,numeroCuota:2,montoPagado:185000}]});
    await materializarCuotasDePrestamoEnTx(tx,'prestamo-1');
    expect(createCuota.mock.calls.map(([{data}])=>data.monto)).toEqual([170000,170000]);
  });

  it('no toca un PAGADO sin saldo pendiente', async () => {
    const { tx, createCuota, updatePrestamo, crearAuditoria } = montarTx({
      estado: 'PAGADO',
      saldoPendiente: 0,
      cuotas: [
        cuotaPagada(1, 250_000, new Date('2020-01-10T12:00:00-05:00')),
      ],
    });

    const resultado = await materializarCuotasDePrestamoEnTx(tx, 'prestamo-1');

    expect(resultado).toEqual({
      cuotasCreadas: 0,
      estadoAnterior: null,
      estadoNuevo: null,
    });
    expect(createCuota).not.toHaveBeenCalled();
    expect(updatePrestamo).not.toHaveBeenCalled();
    expect(crearAuditoria).not.toHaveBeenCalled();
  });
});

describe('materializarCuotasPlanAgotado', () => {
  it('incluye PAGADO con saldo pendiente en el barrido de arranque/mora', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      prestamo: { findMany },
    } as unknown as PrismaService;

    await materializarCuotasPlanAgotado(prisma);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          estado: { in: ['ACTIVO', 'EN_MORA', 'PAGADO'] },
          saldoPendiente: { gt: 0 },
          eliminadoEn: null,
          estadoAprobacion: 'APROBADO',
        }),
      }),
    );
  });
});
