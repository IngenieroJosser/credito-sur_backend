import { Readable } from 'node:stream';
import { Workbook } from 'exceljs';
import type { LedgerService } from '../accounting/ledger.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import {
  comoPrisma,
  dependenciaSinUsar,
  exigir,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { PrismaService } from '../prisma/prisma.service';
import { ImportacionesService } from './importaciones.service';

// Código ART-HIST válido que coincide con el regex esCodigoArticuloHistorico:
// /^ART-HIST-[A-F0-9]{12}-\d{1,5}$/i
const COD_ART_HIST = 'ART-HIST-8FF7F9D50776-41';

function prismaMockIntegral(): PrismaService {
  const doble: DobleDePrisma = {
    ruta: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'ruta-1', codigo: 'RT-01', activa: true }]),
    },
    cliente: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    producto: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    prestamo: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    pago: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    caja: {
      findFirst: jest.fn().mockResolvedValue({
        nombre: 'Caja de Oficina',
        saldoActual: 0,
      }),
    },
  };
  return comoPrisma(doble);
}

function archivoMulter(buffer: Buffer): Express.Multer.File {
  return {
    fieldname: 'integral',
    originalname: 'integral-historica.xlsx',
    encoding: '7bit',
    mimetype:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer,
    size: buffer.length,
    stream: Readable.from(buffer),
    destination: '',
    filename: '',
    path: '',
  };
}

async function construirLibroIntegral(
  conErrorEnDinero = false,
  conArtHistSinCodigo = false,
) {
  const book = new Workbook();

  const articulos = book.addWorksheet('Artículos');
  articulos.getRow(6).values = [
    'Código',
    'Nombre del artículo',
    'Categoría',
    'Costo unitario',
    'Precio contado',
    'Stock actual',
    'Meses opción 1',
    'Precio total opción 1',
  ];
  articulos.getRow(7).values = [
    'ART-001',
    'Televisor 43',
    'Electrodomésticos',
    800000,
    1000000,
    5,
    3,
    1200000,
  ];

  const clientes = book.addWorksheet('Clientes');
  clientes.getRow(6).values = [
    'Tipo de cliente',
    'CC cliente',
    'Nombres',
    'Ruta código',
    'Apellidos',
  ];
  clientes.getRow(7).values = ['HISTORICO', '1', 'Cliente Histórico', 'RT-01'];

  const dinero = book.addWorksheet('Créditos de dinero');
  dinero.getRow(6).values = [
    'Número de crédito manual',
    'CC cliente',
    'Monto',
    'Tipo carga',
    'Tipo de interés',
    'Tasa interés',
    'Cantidad cuotas',
    'Frecuencia pago',
    'Fecha crédito',
    'Fecha primer cobro',
    'Total abonado',
  ];
  dinero.getRow(7).values = [
    'DIN-HIST-1',
    '1',
    conErrorEnDinero ? -100 : 500000,
    'HISTORICA',
    'Interés simple',
    10,
    5,
    'MENSUAL',
    '2026-01-10',
    '2026-02-10',
    100000,
  ];

  const creditoArt = book.addWorksheet('Créditos de artículo');
  creditoArt.getRow(6).values = [
    'Número de crédito manual',
    'CC cliente',
    'Código del artículo',
    'Fecha crédito',
    'Fecha primer cobro',
    'Tipo carga',
    'Plazo meses',
    'Frecuencia pago',
    'Precio total pactado',
    'Cuota inicial',
    'Total abonado',
    'Saldo informado por cartera',
    'Cuotas pactadas',
    'Valor de cuota pactado',
  ];
  // Fila 7: artículo con código comercial del libro (ART-001)
  creditoArt.getRow(7).values = [
    'ART-HIST-1',
    '1',
    'ART-001',
    '2026-01-10',
    '2026-01-17',
    'HISTORICA',
    3,
    'MENSUAL',
    1200000,
    200000,
    250000,
    750000,
    4,
    250000,
  ];
  // Fila 8: artículo histórico sin código comercial (ART-HIST-* real)
  if (conArtHistSinCodigo) {
    creditoArt.getRow(8).values = [
      'ART-HIST-2',
      '1',
      COD_ART_HIST, // código ART-HIST-* sin producto en BD
      '2026-02-01',
      '2026-02-08',
      'HISTORICA',
      6,
      'MENSUAL',
      700000,
      100000,
      0,
      600000,
      6,
      100000,
    ];
  }

  return Buffer.from(await book.xlsx.writeBuffer());
}

describe('Importación integral histórica en producción', () => {
  it('valida inventario inicial, clientes históricos con amarre y créditos históricos sin errores bloqueantes', async () => {
    const servicio = new ImportacionesService(
      prismaMockIntegral(),
      dependenciaSinUsar<LedgerService>(),
      dependenciaSinUsar<NotificacionesGateway>(),
    );
    const file = archivoMulter(await construirLibroIntegral(false));
    const wb = await servicio.leerLibroIntegral(file);
    const res = await servicio.validarIntegralOperativa(wb, file);

    expect(res.errores).toEqual([]);
    expect(res.confirmable).toBe(true);
    expect(res.conteos).toEqual({
      inventario: 1,
      clientes: 1,
      dinero: 1,
      articulos: 1,
    });
    const impacto = exigir(res.impactoCaja, 'impactoCaja');
    expect(impacto.hayMovimientos).toBe(false);
    expect(impacto.creditosHistoricos).toBe(2);
    expect(impacto.unidadesInventario).toBe(0);
    expect(res.advertencias.some((a) => a.campo === 'tipo_amortizacion')).toBe(
      false,
    );
  });

  it('cuenta todos los créditos históricos leídos en impactoCaja aunque una fila tenga error', async () => {
    const servicio = new ImportacionesService(
      prismaMockIntegral(),
      dependenciaSinUsar<LedgerService>(),
      dependenciaSinUsar<NotificacionesGateway>(),
    );
    const file = archivoMulter(await construirLibroIntegral(true));
    const wb = await servicio.leerLibroIntegral(file);
    const res = await servicio.validarIntegralOperativa(wb, file);

    expect(res.errores.length).toBeGreaterThan(0);
    expect(res.confirmable).toBe(false);
    expect(res.impactoCaja?.creditosHistoricos).toBe(2);
  });

  it('valida crédito de artículo histórico con código ART-HIST-* sin producto comercial en la BD', async () => {
    const servicio = new ImportacionesService(
      prismaMockIntegral(),
      dependenciaSinUsar<LedgerService>(),
      dependenciaSinUsar<NotificacionesGateway>(),
    );
    const file = archivoMulter(
      await construirLibroIntegral(false, true /* conArtHistSinCodigo */),
    );
    const wb = await servicio.leerLibroIntegral(file);
    const res = await servicio.validarIntegralOperativa(wb, file);

    // No debe haber error bloqueante por el código ART-HIST-* sin producto en BD
    const erroresPorArtHist = res.errores.filter(
      (e) => e.valor === COD_ART_HIST,
    );
    expect(erroresPorArtHist).toEqual([]);
    expect(res.confirmable).toBe(true);
    expect(res.conteos.articulos).toBe(2);
    // Ambos créditos de artículo son históricos
    const impacto = exigir(res.impactoCaja, 'impactoCaja');
    expect(impacto.hayMovimientos).toBe(false);
    expect(impacto.creditosHistoricos).toBe(3); // 1 dinero + 2 artículo
  });

  it('mantiene la validación estricta para créditos operativos aunque usen prefijo ART-HIST', async () => {
    const book = new Workbook();
    const articulos = book.addWorksheet('Artículos');
    articulos.getRow(6).values = [
      'Código',
      'Nombre del artículo',
      'Categoría',
      'Costo unitario',
      'Precio contado',
      'Stock actual',
      'Meses opción 1',
      'Precio total opción 1',
    ];
    articulos.getRow(7).values = [
      'ART-001',
      'Televisor 43',
      'Electrodomésticos',
      800000,
      1000000,
      5,
      3,
      1200000,
    ];
    const clientes = book.addWorksheet('Clientes');
    clientes.getRow(6).values = [
      'Tipo de cliente',
      'CC cliente',
      'Nombres',
      'Ruta código',
      'Apellidos',
      'Teléfono',
    ];
    clientes.getRow(7).values = [
      'OPERATIVO',
      '100200300',
      'Cliente Operativo',
      'RT-01',
      'Prueba',
      '3001234567',
    ];
    book.addWorksheet('Créditos de dinero').getRow(6).values = [
      'Número de crédito manual',
      'CC cliente',
      'Monto',
      'Tipo carga',
      'Tipo de interés',
      'Tasa interés',
      'Cantidad cuotas',
      'Frecuencia pago',
      'Fecha crédito',
      'Fecha primer cobro',
    ];
    const creditoArt = book.addWorksheet('Créditos de artículo');
    creditoArt.getRow(6).values = [
      'Número de crédito manual',
      'CC cliente',
      'Código del artículo',
      'Fecha crédito',
      'Fecha primer cobro',
      'Tipo carga',
      'Plazo meses',
      'Frecuencia pago',
      'Precio total pactado',
      'Cuota inicial',
    ];
    creditoArt.getRow(7).values = [
      'ART-OP-1',
      '100200300',
      COD_ART_HIST,
      '2026-02-01',
      '2026-02-08',
      'OPERATIVA',
      3,
      'MENSUAL',
      1200000,
      0,
    ];

    const servicio = new ImportacionesService(
      prismaMockIntegral(),
      dependenciaSinUsar<LedgerService>(),
      dependenciaSinUsar<NotificacionesGateway>(),
    );
    const file = archivoMulter(Buffer.from(await book.xlsx.writeBuffer()));
    const wb = await servicio.leerLibroIntegral(file);
    const res = await servicio.validarIntegralOperativa(wb, file);

    expect(res.confirmable).toBe(false);
    expect(
      res.errores.some(
        (e) => e.campo === 'producto_codigo' && e.valor === COD_ART_HIST,
      ),
    ).toBe(true);
  });

  it('persiste articuloHistoricoId en confirmación integral sin crear producto ni mover caja/stock', async () => {
    const prestamosCreados: Array<Record<string, unknown>> = [];
    const articulosHistCreados: Array<Record<string, unknown>> = [];
    const tx: DobleDePrisma = {
      ruta: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'ruta-1', codigo: 'RT-01', activa: true }]),
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ id: 'cli-1' }),
        create: jest.fn().mockResolvedValue({ id: 'cli-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      producto: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest
          .fn()
          .mockImplementation(({ where }: { where: { codigo?: string } }) =>
            Promise.resolve(
              where.codigo === 'ART-001'
                ? { id: 'prod-1', costo: 800000, precios: [] }
                : null,
            ),
          ),
        create: jest.fn().mockResolvedValue({ id: 'prod-1' }),
        update: jest.fn().mockResolvedValue({ id: 'prod-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      categoria: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'cat-1', nombre: 'Electrodomésticos' },
          ]),
        create: jest.fn().mockResolvedValue({ id: 'cat-1' }),
      },
      precioProducto: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'pp-1' }),
        update: jest.fn().mockResolvedValue({ id: 'pp-1' }),
      },
      prestamo: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 3 }),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
          prestamosCreados.push(data);
          return Promise.resolve({ id: `prest-${prestamosCreados.length}` });
        }),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ nombre: 'Caja de Oficina', saldoActual: 0 }),
      },
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'asig-1' }),
        update: jest.fn(),
        deleteMany: jest.fn(),
      },
      cuota: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      transaccion: {
        create: jest.fn(),
      },
      importacionLote: {
        create: jest.fn().mockResolvedValue({ id: 'lote-1' }),
      },
      expedienteHistorico: {
        upsert: jest.fn().mockResolvedValue({ id: 'exp-integral-1' }),
      },
      articuloHistorico: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
          articulosHistCreados.push(data);
          return Promise.resolve({ id: `ah-${articulosHistCreados.length}` });
        }),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaConTx: DobleDePrisma = {
      ...tx,
      $transaction: jest.fn((fn: (t: PrismaService) => Promise<unknown>) =>
        fn(comoPrisma(tx)),
      ),
    };
    const prismaFinal = Object.assign(comoPrisma(prismaConTx), {
      conEventosTrasConfirmar: jest.fn((fn: () => Promise<unknown>) => fn()),
    });
    const servicio = new ImportacionesService(
      prismaFinal,
      dependenciaSinUsar<LedgerService>(),
      dependenciaSinUsar<NotificacionesGateway>(),
    );
    const file = archivoMulter(await construirLibroIntegral(false, true));
    const res = await servicio.confirmarIntegralOperativa(file, 'admin-1');

    expect(res.creditos?.creditosHistoricosCreados).toBe(3);
    expect(res.creditos?.articulosDescontados).toBe(0);
    expect(res.creditos?.transaccionesCreadas).toBe(0);
    expect(res.creditos?.asientosCreados).toBe(0);
    expect(articulosHistCreados).toHaveLength(1);
    expect(articulosHistCreados[0]).toMatchObject({
      expedienteId: 'exp-integral-1',
      referencia: COD_ART_HIST,
      codigoOrigen: null,
      descripcion: null,
    });
    const prestamoArtHist = prestamosCreados.find(
      (p) => p.numeroPrestamo === 'ART-HIST-2',
    );
    expect(prestamoArtHist).toBeDefined();
    expect(prestamoArtHist?.articuloHistoricoId).toBe('ah-1');
    expect(prestamoArtHist?.productoId).toBeUndefined();
    expect(prestamoArtHist?.interesTotal).toBe(0);
  });
});
