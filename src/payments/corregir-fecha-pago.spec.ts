import { RolUsuario } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { corregirFechaPago } from './corregir-fecha-pago';

const admin = { id: 'admin-1', rol: RolUsuario.ADMIN };

const pagoBase = {
  id: 'pago-1',
  numeroPago: 'PAG-TEST-1',
  fechaPago: new Date('2026-03-10T12:00:00-05:00'),
  reversion: null,
  prestamo: {
    fechaInicio: new Date('2026-01-01T00:00:00-05:00'),
    eliminadoEn: null,
  },
  detalles: [
    {
      cuota: {
        id: 'cuota-1',
        detallesPago: [],
        numeroCuota: 1,
        estado: 'PAGADA',
        fechaPago: new Date('2026-03-10T12:00:00-05:00'),
      },
    },
    {
      cuota: {
        id: 'cuota-2',
        numeroCuota: 2,
        estado: 'PARCIAL',
        fechaPago: null,
      },
    },
    {
      cuota: {
        id: 'cuota-3',
        numeroCuota: 3,
        // Pagada por OTRO pago en otra fecha: no se re-fecha.
        estado: 'PAGADA',
        fechaPago: new Date('2026-04-01T12:00:00-05:00'),
      },
    },
  ],
};

function prismaDePrueba(pago: unknown = pagoBase) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'pago-1' }]),
    pago: {
      findUnique: jest.fn().mockResolvedValue(pago),
      update: jest.fn().mockResolvedValue({ id: 'pago-1' }),
    },
    cuota: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    journalEntry: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    arqueoCaja: { findFirst: jest.fn().mockResolvedValue(null) },
    transaccion: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    $transaction: jest
      .fn()
      .mockImplementation((cb: (t: typeof tx) => unknown) => cb(tx)),
  } as unknown as PrismaService;
  return { prisma, tx };
}

describe('corregirFechaPago', () => {
  it('mueve la fecha del pago y solo la de las cuotas que ese pago terminó de pagar', async () => {
    const { prisma, tx } = prismaDePrueba();

    const resultado = await corregirFechaPago(
      prisma,
      'pago-1',
      admin,
      '2026-03-12',
      'El abono histórico quedó registrado con la fecha equivocada.',
    );

    expect(resultado.cuotasActualizadas).toBe(1);
    expect(tx.pago.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ estadoSincronizacion: 'PENDIENTE' }),
      }),
    );
    expect(tx.cuota.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['cuota-1'] } },
      data: { fechaPago: new Date('2026-03-12T00:00:00-05:00') },
    });
    expect(tx.journalEntry.updateMany).toHaveBeenCalledWith({
      where: { referenceType: 'PAGO', referenceId: pagoBase.id },
      data: { fechaContable: new Date('2026-03-12T00:00:00-05:00') },
    });
    // El movimiento de caja sigue la misma fecha efectiva del cobro.
    expect(tx.transaccion.updateMany).toHaveBeenCalledWith({
      where: {
        tipoReferencia: 'PAGO',
        referenciaId: 'PAG-TEST-1',
        tipo: 'INGRESO',
      },
      data: { fechaTransaccion: new Date('2026-03-12T00:00:00-05:00') },
    });
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          accion: 'CORREGIR_FECHA_PAGO',
          entidad: 'Pago',
        }),
      }),
    );
  });

  it('no mueve la liquidación realizada por un abono posterior en el mismo instante', async () => {
    const { prisma, tx } = prismaDePrueba({
      ...pagoBase, versionAplicacion: 1,
      detalles: [{ cuota: { ...pagoBase.detalles[0].cuota, detallesPago: [
        { pago: { id: 'otro', versionAplicacion: 2, fechaPago: pagoBase.fechaPago } },
      ] } }],
    });
    await corregirFechaPago(prisma, pagoBase.id, admin, '2026-03-09', 'Corrección del primer abono');
    expect(tx.cuota.updateMany).not.toHaveBeenCalled();
  });

  it('no altera un arqueo confirmado', async () => {
    const { prisma, tx } = prismaDePrueba();
    tx.arqueoCaja.findFirst.mockResolvedValue({ id: 'cerrado' });
    await expect(corregirFechaPago(prisma, pagoBase.id, admin, '2026-03-09', 'Corregir recaudo anterior')).rejects.toThrow(/cerrado/);
    expect(tx.pago.update).not.toHaveBeenCalled();
  });

  it('rechaza pagos revertidos, fechas futuras y actores sin rol administrativo', async () => {
    const { prisma } = prismaDePrueba({
      ...pagoBase,
      reversion: { pagoId: 'pago-1' },
    });
    await expect(
      corregirFechaPago(
        prisma,
        'pago-1',
        admin,
        '2026-03-12',
        'Motivo válido de prueba aquí.',
      ),
    ).rejects.toThrow(/revertido/);

    const { prisma: prisma2 } = prismaDePrueba();
    await expect(
      corregirFechaPago(
        prisma2,
        'pago-1',
        admin,
        '2999-01-01',
        'Motivo válido de prueba aquí.',
      ),
    ).rejects.toThrow(/futura/);

    const { prisma: prisma3 } = prismaDePrueba();
    await expect(
      corregirFechaPago(
        prisma3,
        'pago-1',
        { id: 'cob-1', rol: RolUsuario.COBRADOR },
        '2026-03-12',
        'Motivo válido de prueba aquí.',
      ),
    ).rejects.toThrow(/administración/);
  });
});
