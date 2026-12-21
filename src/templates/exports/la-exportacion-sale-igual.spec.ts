import * as crypto from 'crypto';
import * as ExcelJS from 'exceljs';
import {
  generarExcelGastos,
  generarPDFGastos,
  type GastoRow,
  type GastosTotales,
} from './gastos-export.template';
import {
  generarExcelInventario,
  generarPDFInventario,
  type InventarioRow,
  type InventarioTotales,
} from './inventario.template';
import {
  generarExcelPagos,
  generarPDFPagos,
  type PagoRow,
  type PagosTotales,
} from './historial-pagos.template';

/**
 * Prueba de caracterización de las plantillas de exportación.
 *
 * No describe lo que las plantillas DEBERÍAN hacer: describe, con una huella,
 * lo que hacen hoy. Está aquí para que sacar la maquinaria compartida —paleta,
 * formateadores, marca de agua, pie de página, encabezado de tabla, que están
 * copiados en trece plantillas— no cambie ni un color ni un byte del archivo
 * que recibe quien pide el reporte.
 *
 * Cómo se hace determinista:
 *
 * - **Excel**: se vuelve a leer el libro con ExcelJS y se recorre celda a
 *   celda, anotando valor, relleno, color y tamaño de letra, negrita y formato
 *   de número. Eso no depende del reloj. Comparar los bytes del .xlsx no
 *   serviría: el ZIP lleva la hora de cada entrada.
 * - **PDF**: los bytes sí valen, después de borrar `/CreationDate`, `/ModDate`
 *   y `/ID`, que es lo único que cambia entre dos corridas. Comprobado que
 *   dos generaciones seguidas dan la misma huella.
 *
 * Si una huella cambia, la pregunta NO es cuál es el número nuevo. Es qué se
 * movió: o el cambio era intencionado y se anota aquí el motivo, o es una
 * regresión. Poner el número nuevo sin mirar deja la prueba sin función.
 *
 * Cambio intencionado registrado: la paleta corporativa pasó a tonos suaves
 * (sección B.2 del plan de pendientes). Se movieron las huellas de Excel y
 * PDF de gastos, pagos e inventario —solo cambian colores, ni una fila, ni
 * un importe— y las longitudes de los PDF por los nuevos literales.
 */

jest.setTimeout(120000);

/*
 * Las plantillas imprimen «Generado: <fecha y hora>» leyendo el reloj, asi que
 * sin congelarlo la huella cambia entre dos corridas y la prueba no valdria
 * para nada. Se congela solo `Date`: los temporizadores siguen siendo reales
 * porque PDFKit escribe su flujo con ellos.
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

// ─── Datos fijos. No sale ninguna fecha del reloj ni ningún aleatorio. ───

const GASTOS: GastoRow[] = [
  {
    numero: 'G-001',
    fecha: new Date('2026-03-04T15:00:00Z'),
    cobrador: 'Ana Perez',
    ruta: 'Ruta Centro',
    tipo: 'OPERATIVO',
    categoria: 'COMBUSTIBLE',
    descripcion: 'Gasolina de la moto',
    monto: 45000,
    estado: 'APROBADO',
  },
  {
    numero: 'G-002',
    fecha: '2026-03-05',
    cobrador: 'Luis Gomez',
    ruta: 'Ruta Sur',
    tipo: 'PERSONAL',
    categoria: null,
    descripcion: 'Almuerzo',
    monto: 18000,
    estado: 'PENDIENTE',
  },
];

const TOTALES_GASTOS: GastosTotales = {
  totalGastos: 63000,
  cantidadGastos: 2,
  totalOperativos: 45000,
  totalPersonales: 18000,
};

const PAGOS: PagoRow[] = [
  {
    fecha: new Date('2026-03-04T15:00:00Z'),
    numeroPago: 'P-001',
    cliente: 'Carmen Rojas',
    documento: '1098765432',
    numeroPrestamo: 'CR-0001',
    montoTotal: 150000,
    metodoPago: 'EFECTIVO',
    cobrador: 'Ana Perez',
    capitalPagado: 120000,
    interesPagado: 25000,
    moraPagada: 5000,
    esAbono: false,
    comentario: 'Cuota 3 de 12',
    origenCaja: 'RUTA',
    estadoVisita: 'PAGO_TOTAL',
    notasVisita: null,
  },
  {
    fecha: '2026-03-05',
    numeroPago: 'P-002',
    cliente: 'Jorge Nieto',
    documento: '71234567',
    numeroPrestamo: 'CR-0002',
    montoTotal: 40000,
    metodoPago: 'TRANSFERENCIA',
    cobrador: 'Luis Gomez',
    capitalPagado: 40000,
    interesPagado: 0,
    moraPagada: 0,
    esAbono: true,
    comentario: undefined,
    origenCaja: 'OFICINA',
    estadoVisita: null,
    notasVisita: 'Abonó lo que tenía',
  },
];

const TOTALES_PAGOS: PagosTotales = {
  totalRecaudado: 190000,
  totalPagos: 2,
  totalCapital: 160000,
  totalIntereses: 25000,
  totalMora: 5000,
  totalAbonos: 40000,
  cantidadAbonos: 1,
  cantidadCuotasCompletas: 1,
};

const INVENTARIO: InventarioRow[] = [
  {
    codigo: 'ART-001',
    nombre: 'Nevera 300 litros',
    categoria: 'ELECTRODOMESTICOS',
    marca: 'Haceb',
    modelo: 'HN-300',
    costo: 1200000,
    stock: 4,
    stockMinimo: 2,
    activo: true,
    creadoEn: new Date('2026-01-15T10:00:00Z'),
  },
  {
    codigo: 'ART-002',
    nombre: 'Ventilador de pie',
    categoria: 'ELECTRODOMESTICOS',
    marca: null,
    modelo: null,
    costo: 150000,
    stock: 1,
    stockMinimo: 5,
    activo: false,
    creadoEn: '2026-02-01',
  },
];

const TOTALES_INVENTARIO: InventarioTotales = {
  totalProductos: 2,
  totalValorInventario: 4950000,
  productosBajoStock: 1,
};

const FECHA = '2026-03-05';

// ─── Huellas ───

/** Huella del PDF, sin lo único que cambia entre dos corridas. */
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

type HuellaHoja = {
  filas: number;
  columnas: number;
  celdas: number;
  huella: string;
};

/**
 * Huella del libro: valor y estilo visible de cada celda con contenido. Lo que
 * se vigila es justo lo que la extracción podría romper —los colores— y no la
 * hora que el ZIP le pone a cada entrada.
 */
async function huellaExcel(bytes: Buffer): Promise<Record<string, HuellaHoja>> {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as ArrayBuffer);
  const salida: Record<string, HuellaHoja> = {};
  libro.eachSheet((hoja) => {
    const celdas: string[] = [];
    hoja.eachRow({ includeEmpty: false }, (fila, nf) => {
      fila.eachCell({ includeEmpty: false }, (celda, nc) => {
        const relleno = celda.fill as
          { fgColor?: { argb?: string } } | undefined;
        const letra = celda.font as
          | { color?: { argb?: string }; bold?: boolean; size?: number }
          | undefined;
        celdas.push(
          [
            `${nf}:${nc}`,
            JSON.stringify(celda.value),
            relleno?.fgColor?.argb ?? '-',
            letra?.color?.argb ?? '-',
            letra?.bold ? 'B' : '-',
            letra?.size ?? '-',
            celda.numFmt ?? '-',
          ].join('|'),
        );
      });
    });
    salida[hoja.name] = {
      filas: hoja.rowCount,
      columnas: hoja.columnCount,
      celdas: celdas.length,
      huella: crypto
        .createHash('sha256')
        .update(celdas.join('\n'))
        .digest('hex')
        .slice(0, 24),
    };
  });
  return salida;
}

describe('reporte de gastos', () => {
  it('el Excel sale celda por celda igual que antes de sacar la maquinaria', async () => {
    const { data, contentType, filename } = await generarExcelGastos(
      GASTOS,
      TOTALES_GASTOS,
      FECHA,
    );

    expect(filename).toBe('gastos_2026-03-05.xlsx');
    expect(contentType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(await huellaExcel(data)).toEqual({
      Gastos: {
        filas: 7,
        columnas: 9,
        celdas: 45,
        huella: 'c445ac689934c9ab26619074',
      },
    });
  });

  it('el PDF sale byte por byte igual', async () => {
    const { data, contentType, filename } = await generarPDFGastos(
      GASTOS,
      TOTALES_GASTOS,
      FECHA,
    );

    expect(filename).toBe('gastos_2026-03-05.pdf');
    expect(contentType).toBe('application/pdf');
    /*
     * CAMBIO INTENCIONADO, y es el motivo de que esta prueba exista.
     *
     * Antes: 3.657 bytes. Ahora: 2.008.166, que son los 2 MB del logo
     * incrustado. Este reporte era el UNICO que salia sin logo ni marca de
     * agua, porque su copia de `getLogoPath` buscaba en `public/`, carpeta
     * que no existe en el repositorio. Al pasar a `rutaDelLogoCorporativo`
     * imprime la marca igual que los otros doce reportes.
     *
     * Las otras tres huellas -el Excel de gastos y el Excel y el PDF de
     * pagos- NO se movieron, que es la prueba de que la extraccion no
     * cambio nada mas.
     */
    expect(data).toHaveLength(2008174);
    expect(huellaPdf(data)).toBe('9ca80023f10b53e25007f4d6');
  });

  it('dos corridas dan la misma huella, que es lo que hace valida la prueba', async () => {
    const uno = await generarPDFGastos(GASTOS, TOTALES_GASTOS, FECHA);
    const dos = await generarPDFGastos(GASTOS, TOTALES_GASTOS, FECHA);
    expect(huellaPdf(dos.data)).toBe(huellaPdf(uno.data));
  });
});

describe('historial de pagos', () => {
  it('el Excel sale celda por celda igual que antes de sacar la maquinaria', async () => {
    const { data, filename } = await generarExcelPagos(
      PAGOS,
      TOTALES_PAGOS,
      FECHA,
    );
    expect(filename).toBe(HUELLA_PAGOS.nombreExcel);
    expect(await huellaExcel(data)).toEqual(HUELLA_PAGOS.excel);
  });

  it('el PDF sale byte por byte igual', async () => {
    const { data, filename } = await generarPDFPagos(
      PAGOS,
      TOTALES_PAGOS,
      FECHA,
    );
    expect(filename).toBe(HUELLA_PAGOS.nombrePdf);
    expect(data).toHaveLength(HUELLA_PAGOS.pdfBytes);
    expect(huellaPdf(data)).toBe(HUELLA_PAGOS.pdf);
  });
});

/*
 * Las huellas del historial de pagos salen de la misma sonda que las de
 * gastos, con los datos fijos de arriba. Están juntas para que se vea de un
 * golpe qué se está congelando.
 */
const HUELLA_PAGOS = {
  nombreExcel: 'historial-pagos-2026-03-05.xlsx',
  nombrePdf: 'historial-pagos-2026-03-05.pdf',
  excel: {
    'Historial de Pagos': {
      filas: 13,
      columnas: 15,
      celdas: 119,
      huella: '5e70880d0b4123a2fc8c8eb0',
    },
    'Por Cobrador': {
      filas: 8,
      columnas: 3,
      celdas: 15,
      huella: '3dfbdaf889dd97ce06ee37c8',
    },
  } as Record<string, HuellaHoja>,
  // Dos megas porque el PDF incrusta el logo sin comprimir en cada pagina.
  pdfBytes: 2008278,
  pdf: 'ee11f6c3becea96167d2d57e',
};

describe('inventario', () => {
  it('el Excel sale celda por celda igual', async () => {
    const { data, filename } = await generarExcelInventario(
      INVENTARIO,
      TOTALES_INVENTARIO,
      FECHA,
    );
    expect(filename).toBe(HUELLA_INVENTARIO.nombreExcel);
    expect(await huellaExcel(data)).toEqual(HUELLA_INVENTARIO.excel);
  });

  it('el PDF sale byte por byte igual', async () => {
    const { data, filename } = await generarPDFInventario(
      INVENTARIO,
      TOTALES_INVENTARIO,
      FECHA,
    );
    expect(filename).toBe(HUELLA_INVENTARIO.nombrePdf);
    expect(data).toHaveLength(HUELLA_INVENTARIO.pdfBytes);
    expect(huellaPdf(data)).toBe(HUELLA_INVENTARIO.pdf);
  });
});

const HUELLA_INVENTARIO = {
  nombreExcel: 'inventario_2026-03-05.xlsx',
  nombrePdf: 'inventario_2026-03-05.pdf',
  excel: {
    Inventario: {
      filas: 8,
      columnas: 10,
      celdas: 60,
      huella: 'daa9005fa6894b4d711af031',
    },
  } as Record<string, HuellaHoja>,
  pdfBytes: 2008214,
  pdf: '2990c1832292093a9b9dc7c0',
};
