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

async function construirLibroIntegral(conErrorEnDinero = false) {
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
});
