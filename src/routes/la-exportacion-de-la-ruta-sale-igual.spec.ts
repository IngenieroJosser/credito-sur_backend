import * as crypto from 'crypto';
import * as ExcelJS from 'exceljs';
import { RoutesService } from './routes.service';
import {
  comoPrisma,
  dependenciaSinUsar,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { AuditService } from '../audit/audit.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';

/**
 * Caracterizacion de la exportacion de una ruta, para poder MOVERLA.
 *
 * `exportarRuta` son 330 lineas sin ninguna prueba: hace dos lecturas --la
 * ruta con sus asignaciones y los registros de visita del dia-- y con eso arma
 * las filas y llama a la plantilla. Todo lo demas es calculo.
 *
 * El reloj se congela porque la exportacion estampa la fecha en el nombre del
 * archivo y en el encabezado, y sin congelarlo la huella cambia cada dia. Los
 * temporizadores se dejan REALES: PDFKit escribe su flujo con ellos y sin eso
 * la promesa no resuelve nunca.
 *
 * El XLSX no se puede comparar byte a byte --el ZIP guarda una fecha por
 * entrada-- asi que se vuelve a leer el libro y se recorre celda por celda.
 * El PDF si, quitandole las tres marcas de tiempo.
 */

const INSTANTE = new Date('2026-03-05T18:30:00.000Z');

beforeAll(() => {
  jest.useFakeTimers({
    now: INSTANTE,
    doNotFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'nextTick',
      'queueMicrotask',
      'performance',
      'hrtime',
    ],
  });
});

afterAll(() => {
  jest.useRealTimers();
});

function huellaPdf(bytes: Buffer): string {
  const texto = bytes
    .toString('latin1')
    .replace(/\/CreationDate\s*\([^)]*\)/g, '/CreationDate ()')
    .replace(/\/ModDate\s*\([^)]*\)/g, '/ModDate ()')
    .replace(/\/ID\s*\[[^\]]*\]/g, '/ID []');
  return crypto
    .createHash('sha256')
    .update(texto, 'latin1')
    .digest('hex')
    .slice(0, 24);
}

async function huellaExcel(bytes: Buffer) {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as ArrayBuffer);
  const hojas: Record<
    string,
    { filas: number; columnas: number; celdas: number; huella: string }
  > = {};
  for (const hoja of libro.worksheets) {
    const trozos: string[] = [];
    let celdas = 0;
    hoja.eachRow({ includeEmpty: false }, (fila, nf) => {
      fila.eachCell({ includeEmpty: false }, (celda, nc) => {
        celdas += 1;
        const relleno = celda.fill as { fgColor?: { argb?: string } };
        const fuente = celda.font ?? {};
        trozos.push(
          [
            `${nf}:${nc}`,
            JSON.stringify(celda.value),
            relleno?.fgColor?.argb ?? '',
            fuente.color?.argb ?? '',
            fuente.bold ? 'b' : '',
            fuente.size ?? '',
            celda.numFmt ?? '',
          ].join('|'),
        );
      });
    });
    hojas[hoja.name] = {
      filas: hoja.rowCount,
      columnas: hoja.columnCount,
      celdas,
      huella: crypto
        .createHash('sha256')
        .update(trozos.join('\n'))
        .digest('hex')
        .slice(0, 24),
    };
  }
  return hojas;
}

const cuota = (n: number, vence: string, estado: string, monto: number) => ({
  id: `cu-${n}`,
  numeroCuota: n,
  fechaVencimiento: new Date(`${vence}T05:00:00.000Z`),
  estado,
  monto,
  montoPagado: 0,
});

const dobleDePrisma = (): DobleDePrisma => ({
  ruta: {
    findFirst: jest.fn().mockResolvedValue({
      id: 'r1',
      nombre: 'Ruta Norte',
      codigo: 'RN-01',
      zona: 'Norte',
      activa: true,
      cobrador: {
        nombres: 'Ana',
        apellidos: 'Gomez',
        telefono: '3001112233',
      },
      supervisor: { nombres: 'Luis', apellidos: 'Perez' },
      asignaciones: [
        {
          ordenVisita: 1,
          cliente: {
            id: 'c1',
            nombres: 'Carlos',
            apellidos: 'Ruiz',
            dni: '1234567',
            telefono: '3002223344',
            direccion: 'Calle 1 #2-3',
            prestamos: [
              {
                id: 'l1',
                numeroPrestamo: 'P-001',
                monto: 1_000_000,
                saldoPendiente: 400_000,
                estado: 'ACTIVO',
                frecuenciaPago: 'DIARIO',
                cuotas: [
                  cuota(1, '2026-03-04', 'VENCIDA', 100_000),
                  cuota(2, '2026-03-05', 'PENDIENTE', 100_000),
                ],
              },
            ],
          },
        },
        {
          ordenVisita: 2,
          cliente: {
            id: 'c2',
            nombres: 'Marta',
            apellidos: 'Diaz',
            dni: '7654321',
            telefono: null,
            direccion: null,
            prestamos: [],
          },
        },
      ],
    }),
  },
  registroVisita: {
    findMany: jest.fn().mockResolvedValue([
      {
        clienteId: 'c1',
        fechaVisita: '2026-03-05',
        estadoVisita: 'PAGO_REGISTRADO',
        notas: 'Pago parcial',
      },
    ]),
  },
});

const servicio = (prisma: DobleDePrisma) =>
  new RoutesService(
    comoPrisma(prisma),
    dependenciaSinUsar<AuditService>(),
    dependenciaSinUsar<NotificacionesGateway>(),
    dependenciaSinUsar<NotificacionesService>(),
  );

describe('la exportacion de una ruta sale igual', () => {
  it('el Excel mantiene su huella celda por celda', async () => {
    const bytes = await servicio(dobleDePrisma()).exportarRuta('r1', 'excel');
    expect(await huellaExcel(bytes)).toEqual({
      'Ruta Ruta Norte': {
        filas: 8,
        columnas: 14,
        celdas: 84,
        huella: 'de17fba8e0b55aeb1a036b70',
      },
    });
  });

  it('el PDF mantiene su huella y su tamano', async () => {
    const bytes = await servicio(dobleDePrisma()).exportarRuta('r1', 'pdf');
    expect({ bytes: bytes.length, huella: huellaPdf(bytes) }).toEqual({
      bytes: 2008396,
      huella: 'bb440994604f3718bb52f5fc',
    });
  });

  it('lee la ruta sin borrar y las visitas del dia operativo', async () => {
    const prisma = dobleDePrisma();
    await servicio(prisma).exportarRuta('r1', 'excel');
    expect(
      (prisma.ruta as unknown as { findFirst: jest.Mock }).findFirst.mock
        .calls[0][0].where,
    ).toEqual({ id: 'r1', eliminadoEn: null });
    expect(
      (prisma.registroVisita as unknown as { findMany: jest.Mock }).findMany
        .mock.calls[0][0].where,
    ).toEqual({ rutaId: 'r1', fechaVisita: '2026-03-05' });
  });
});
