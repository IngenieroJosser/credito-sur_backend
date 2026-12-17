import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RolUsuario, TipoTransaccion } from '@prisma/client';
import { SalesService } from './sales.service';
import {
  comoDependencia,
  comoPrisma,
  type Doble,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { LedgerService } from '../accounting/ledger.service';

const makeService = (
  prisma: DobleDePrisma,
  ledger: Doble<LedgerService> = {},
) =>
  new SalesService(
    comoPrisma(prisma),
    comoDependencia<LedgerService>({
      registrarVentaArticulo: jest
        .fn()
        .mockResolvedValue({ id: 'journal-venta-1' }),
      ...ledger,
    }),
  );

describe('SalesService listado de contado', () => {
  it('pagina sobre las ventas del vendedor autenticado y conserva el cliente', async () => {
    const prisma = {
      transaccion: {
        count: jest.fn().mockResolvedValue(51),
        findMany: jest.fn().mockResolvedValue([{
          id: 'trx-1',
          monto: 750000,
          caja: { codigo: 'CAJA-BANCO', nombre: 'Caja Banco' },
          clienteId: 'cliente-1',
          cliente: { nombres: 'Ana', apellidos: 'Prueba', dni: '1000' },
          creadoPorId: 'pdv-propio',
        }]),
      },
    };
    const resultado = await makeService(prisma).listarVentasContado({
      actor: { id: 'pdv-propio', rol: RolUsuario.PUNTO_DE_VENTA },
      vendedorId: 'pdv-ajeno',
      pagina: 3,
      limite: 25,
    });
    const where = { creadoPorId: 'pdv-propio', tipoReferencia: 'VENTA_CONTADO', tipo: 'INGRESO' };
    expect(prisma.transaccion.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 50, take: 25 }));
    expect(prisma.transaccion.count).toHaveBeenCalledWith({ where });
    expect(resultado).toMatchObject({
      ventas: [{ cliente: 'Ana Prueba', vendedorId: 'pdv-propio', metodoPago: 'TRANSFERENCIA', monto: 750000 }],
      paginacion: { pagina: 3, limite: 25, total: 51, totalPaginas: 3 },
    });
  });

  it('permite que un administrador filtre el listado por vendedor de Punto de Venta', async () => {
    const prisma = { transaccion: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) } };
    await makeService(prisma).listarVentasContado({
      actor: { id: 'admin', rol: RolUsuario.ADMIN },
      soloPuntoVenta: true,
      vendedorId: 'pdv-1',
      pagina: 1,
    });
    expect(prisma.transaccion.count).toHaveBeenCalledWith({
      where: {
        tipoReferencia: 'VENTA_CONTADO',
        tipo: 'INGRESO',
        creadoPorId: 'pdv-1',
        creadoPor: { rol: RolUsuario.PUNTO_DE_VENTA },
      },
    });
  });
});

describe('SalesService venta contado', () => {
  it('registra venta de contado sin crear préstamo, cuotas ni pago operativo', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: 'ADMIN' }),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({}),
      },
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina-1',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          saldoActual: 50_000,
        }),
      },
      transaccion: {
        create: jest.fn().mockResolvedValue({
          id: 'trx-venta-1',
          numeroTransaccion: 'VC-001',
        }),
      },
      prestamo: {
        create: jest.fn(),
      },
      cuota: {
        create: jest.fn(),
        createMany: jest.fn(),
      },
      pago: {
        create: jest.fn(),
      },
    };
    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
          stock: 3,
        }),
      },
      prestamo: {
        create: jest.fn(),
      },
      cuota: {
        create: jest.fn(),
        createMany: jest.fn(),
      },
      pago: {
        create: jest.fn(),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };
    const ledger = {
      registrarVentaArticulo: jest.fn().mockResolvedValue({
        id: 'journal-venta-1',
      }),
    };

    const resultado = await makeService(prisma, ledger).registrarVentaContado({
      clienteId: 'cliente-1',
      productoId: 'producto-1',
      precioVenta: 1_000_000,
      cajaId: 'caja-pv-1',
      creadoPorId: 'vendedor-1',
      metodoPago: 'EFECTIVO',
      notas: 'Venta mostrador',
    });

    expect(tx.producto.updateMany).toHaveBeenCalledWith({
      where: { id: 'producto-1', stock: { gt: 0 } },
      data: { stock: { decrement: 1 } },
    });
    expect(tx.caja.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          codigo: 'CAJA-OFICINA',
          activa: true,
        },
      }),
    );
    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clienteId: 'cliente-1',
          cajaId: 'caja-oficina-1',
          tipo: TipoTransaccion.INGRESO,
          monto: 1_000_000,
          tipoReferencia: 'VENTA_CONTADO',
          referenciaId: expect.stringMatching(/^VENTA:/),
        }),
      }),
    );
    expect(ledger.registrarVentaArticulo).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: expect.stringMatching(/^VENTA:/),
        precioVenta: 1_000_000,
        costoArticulo: 650_000,
        montoFinanciado: 0,
        cuotaInicial: 1_000_000,
        cajaId: 'caja-oficina-1',
        accountCodeCaja: '1.1.1',
        createdBy: 'vendedor-1',
      }),
      tx,
    );
    expect(prisma.prestamo.create).not.toHaveBeenCalled();
    expect(tx.prestamo.create).not.toHaveBeenCalled();
    expect(tx.cuota.create).not.toHaveBeenCalled();
    expect(tx.cuota.createMany).not.toHaveBeenCalled();
    expect(tx.pago.create).not.toHaveBeenCalled();
    // La venta queda en Auditorías dentro de la misma transacción, con el
    // vendedor real (creadoPorId del DTO) y su rol.
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        usuarioId: 'vendedor-1',
        rolUsuario: 'ADMIN',
        accion: 'VENTA_CONTADO_REGISTRADA',
        entidad: 'Transaccion',
        entidadId: 'trx-venta-1',
        valoresNuevos: expect.objectContaining({
          productoId: 'producto-1',
          precioVenta: 1_000_000,
          metodoPago: 'EFECTIVO',
        }),
      }),
    });
    expect(resultado).toMatchObject({
      success: true,
      productoId: 'producto-1',
      precioVenta: 1_000_000,
      transaccionId: 'trx-venta-1',
      journalEntryId: 'journal-venta-1',
    });
  });

  it('rechaza venta de contado sin stock disponible', async () => {
    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
          stock: 0,
        }),
      },
    };

    await expect(
      makeService(prisma).registrarVentaContado({
        clienteId: 'cliente-1',
        productoId: 'producto-1',
        precioVenta: 1_000_000,
        cajaId: 'caja-pv-1',
        creadoPorId: 'vendedor-1',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rechaza venta de contado para producto inexistente', async () => {
    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };

    await expect(
      makeService(prisma).registrarVentaContado({
        clienteId: 'cliente-1',
        productoId: 'producto-inexistente',
        precioVenta: 1_000_000,
        cajaId: 'caja-pv-1',
        creadoPorId: 'vendedor-1',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('registra venta de contado por transferencia en Caja Banco', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: 'ADMIN' }),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({}),
      },
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-banco-1',
          codigo: 'CAJA-BANCO',
          tipo: 'PRINCIPAL',
          saldoActual: 0,
        }),
      },
      transaccion: {
        create: jest.fn().mockResolvedValue({
          id: 'trx-venta-transferencia-1',
          numeroTransaccion: 'VC-TRANSFER-001',
        }),
      },
      prestamo: {
        create: jest.fn(),
      },
      cuota: {
        create: jest.fn(),
        createMany: jest.fn(),
      },
      pago: {
        create: jest.fn(),
      },
    };

    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
          stock: 3,
        }),
      },
      prestamo: {
        create: jest.fn(),
      },
      cuota: {
        create: jest.fn(),
        createMany: jest.fn(),
      },
      pago: {
        create: jest.fn(),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };

    const ledger = {
      registrarVentaArticulo: jest.fn().mockResolvedValue({
        id: 'journal-venta-transferencia-1',
      }),
    };

    const resultado = await makeService(prisma, ledger).registrarVentaContado({
      clienteId: 'cliente-1',
      productoId: 'producto-1',
      precioVenta: 1_000_000,
      cajaId: 'caja-pv-1',
      creadoPorId: 'vendedor-1',
      metodoPago: 'TRANSFERENCIA',
      notas: 'Transferencia Bancolombia',
      fechaEfectiva: '2025-09-04',
    });

    expect(tx.caja.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          codigo: 'CAJA-BANCO',
          activa: true,
        },
      }),
    );

    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clienteId: 'cliente-1',
          cajaId: 'caja-banco-1',
          fechaTransaccion: new Date('2025-09-04T05:00:00Z'),
          tipo: TipoTransaccion.INGRESO,
          monto: 1_000_000,
          tipoReferencia: 'VENTA_CONTADO',
          referenciaId: expect.stringMatching(/^VENTA:/),
        }),
      }),
    );

    expect(ledger.registrarVentaArticulo).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: expect.stringMatching(/^VENTA:/),
        precioVenta: 1_000_000,
        costoArticulo: 650_000,
        montoFinanciado: 0,
        cuotaInicial: 1_000_000,
        cajaId: 'caja-banco-1',
        accountCodeCaja: '1.1.2',
        fechaEfectiva: new Date('2025-09-04T05:00:00Z'),
        createdBy: 'vendedor-1',
      }),
      tx,
    );

    expect(tx.prestamo.create).not.toHaveBeenCalled();
    expect(tx.cuota.create).not.toHaveBeenCalled();
    expect(tx.cuota.createMany).not.toHaveBeenCalled();
    expect(tx.pago.create).not.toHaveBeenCalled();

    expect(resultado).toMatchObject({
      success: true,
      productoId: 'producto-1',
      precioVenta: 1_000_000,
      metodoPago: 'TRANSFERENCIA',
      transaccionId: 'trx-venta-transferencia-1',
      journalEntryId: 'journal-venta-transferencia-1',
    });
  });

  it('rechaza venta de contado por transferencia si no existe Caja Banco activa', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: 'ADMIN' }),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({}),
      },
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
          stock: 3,
        }),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };

    await expect(
      makeService(prisma).registrarVentaContado({
        clienteId: 'cliente-1',
        productoId: 'producto-1',
        precioVenta: 1_000_000,
        cajaId: 'caja-pv-1',
        creadoPorId: 'vendedor-1',
        metodoPago: 'TRANSFERENCIA',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([3, 0])('un reintento no duplica la venta con stock %i', async (stock) => {
    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
          stock,
        }),
      },
      transaccion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'trx-existente-1',
          numeroTransaccion: 'VC-EXIST-1',
          referenciaId: 'VENTA:PREV',
          monto: 1_000_000,
        }),
      },
      $transaction: jest.fn(),
    };

    const resultado = await makeService(prisma).registrarVentaContado({
      clienteId: 'cliente-1',
      productoId: 'producto-1',
      precioVenta: 1_000_000,
      cajaId: 'caja-pv-1',
      creadoPorId: 'vendedor-1',
      metodoPago: 'EFECTIVO',
      idempotencyKey: 'venta-abc-123',
    });

    // No se ejecuta la transacción (no se descuenta stock ni se duplica dinero)
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.transaccion.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          idempotencyKey: 'venta-abc-123',
          creadoPorId: 'vendedor-1',
          tipo: TipoTransaccion.INGRESO,
          tipoReferencia: 'VENTA_CONTADO',
        },
      }),
    );
    expect(resultado).toMatchObject({
      success: true,
      transaccionId: 'trx-existente-1',
      ventaId: 'VENTA:PREV',
      duplicada: true,
    });
  });

  it.each([true, false])('la última unidad se vendió en paralelo, misma clave: %s', async (mismaClave) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'producto-1', nombre: 'Nevera', costo: 650_000,
        }),
      },
      transaccion: { create: jest.fn() },
    };
    const buscar = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(
      mismaClave ? {
        id: 'trx-previa', numeroTransaccion: 'VC-1', referenciaId: 'VENTA:1', monto: 100000,
      } : null,
    );
    const prisma = {
      producto: { findUnique: jest.fn().mockResolvedValue({ stock: 1 }) },
      transaccion: { findUnique: buscar },
      $transaction: jest.fn((ejecutar) => ejecutar(tx)),
    };
    const venta = makeService(prisma).registrarVentaContado({
      clienteId: 'cliente-1', productoId: 'producto-1', precioVenta: 100000,
      creadoPorId: 'vendedor-1', idempotencyKey: 'venta-1',
    });
    if (mismaClave) {
      await expect(venta).resolves.toMatchObject({
        duplicada: true, transaccionId: 'trx-previa', ventaId: 'VENTA:1',
      });
    } else {
      await expect(venta).rejects.toThrow('Producto sin stock disponible');
    }
    expect(buscar).toHaveBeenCalledTimes(2);
    expect(buscar.mock.calls[1]).toEqual(buscar.mock.calls[0]);
    expect(tx.transaccion.create).not.toHaveBeenCalled();
  });

  it('rechaza venta de contado en efectivo si no existe Caja Oficina activa', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: 'ADMIN' }),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({}),
      },
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    const prisma = {
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'producto-1',
          nombre: 'Nevera',
          costo: 650_000,
          stock: 3,
        }),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };

    await expect(
      makeService(prisma).registrarVentaContado({
        clienteId: 'cliente-1',
        productoId: 'producto-1',
        precioVenta: 1_000_000,
        cajaId: '',
        creadoPorId: 'vendedor-1',
        metodoPago: 'EFECTIVO',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
