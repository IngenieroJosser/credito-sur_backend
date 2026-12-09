/**
 * Lo que la exportacion escribe cuando la eficiencia no es aplicable.
 *
 * No se comprueba el texto del generador: se GENERA el Excel y se lee la celda
 * del libro resultante, y el PDF se genera para comprobar que no revienta con
 * un `null` donde antes habia un numero.
 *
 * El defecto que vigila: `Number(r.eficiencia || 0)` convertia el `null` en 0,
 * asi que la pantalla decia «Sin meta» y el Excel del mismo reporte decia
 * «0 %». Dos respuestas distintas a la misma pregunta en el mismo informe.
 */
import * as ExcelJS from 'exceljs';

import { EFICIENCIA_SIN_META } from '../../reports/meta-recaudo';
import {
  generarExcelOperativo,
  generarPDFOperativo,
  type OperativoResumen,
  type OperativoRow,
} from './reporte-operativo.template';

const SIN_NADA_QUE_COBRAR: OperativoRow[] = [
  {
    ruta: 'Ruta sin cartera',
    cobrador: 'Ana Perez',
    meta: 0,
    recaudado: 0,
    eficiencia: null,
    nuevosPrestamos: 0,
    nuevosClientes: 0,
  },
  {
    ruta: 'Ruta que cobro de mas',
    cobrador: 'Luis Gomez',
    meta: 200_000,
    recaudado: 300_000,
    eficiencia: 150,
    nuevosPrestamos: 0,
    nuevosClientes: 0,
  },
];

const RESUMEN: OperativoResumen = {
  totalRecaudo: 300_000,
  totalMeta: 200_000,
  porcentajeGlobal: 150,
  totalPrestamosNuevos: 0,
  totalAfiliaciones: 0,
  efectividadPromedio: null,
  periodo: 'month',
};

const FECHA = '2026-03-31';

/**
 * La columna de eficiencia, buscada por su ENCABEZADO.
 *
 * Por `key` no vale: ExcelJS no conserva las claves de columna al guardar y
 * volver a cargar el libro, asi que `findIndex` daba -1 y la prueba pasaba sin
 * mirar nada. Medido.
 */
async function columnaDeEficiencia(bytes: Buffer) {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bytes as unknown as ArrayBuffer);
  const hoja = libro.worksheets[0];
  let columna = 0;
  let encabezado = 0;
  hoja.eachRow({ includeEmpty: false }, (fila, numero) => {
    if (columna) return;
    fila.eachCell({ includeEmpty: false }, (celda, nc) => {
      const texto = typeof celda.value === 'string' ? celda.value : '';
      if (texto.trim() === 'Eficiencia %') {
        columna = nc;
        encabezado = numero;
      }
    });
  });
  expect(columna).toBeGreaterThan(0);
  return { hoja, columna, encabezado };
}

async function celdasDeEficiencia(bytes: Buffer): Promise<unknown[]> {
  const { hoja, columna, encabezado } = await columnaDeEficiencia(bytes);
  const valores: unknown[] = [];
  hoja.eachRow({ includeEmpty: false }, (fila, numero) => {
    if (numero <= encabezado) return;
    valores.push(fila.getCell(columna).value);
  });
  return valores;
}

describe('la exportacion del reporte operativo y la eficiencia que no aplica', () => {
  it('el Excel escribe «Sin meta», no un cero', async () => {
    const { data: bytes } = await generarExcelOperativo(
      SIN_NADA_QUE_COBRAR,
      RESUMEN,
      FECHA,
    );
    const valores = await celdasDeEficiencia(bytes);
    expect(valores).toContain(EFICIENCIA_SIN_META);
    expect(valores).not.toContain(0);
  });

  it('el Excel no recorta al 100 %: escribe el 150 que se recaudo', async () => {
    const { data: bytes } = await generarExcelOperativo(
      SIN_NADA_QUE_COBRAR,
      RESUMEN,
      FECHA,
    );
    const valores = await celdasDeEficiencia(bytes);
    expect(valores).toContain(150);
  });

  it('el PDF se genera con la eficiencia en null y no revienta', async () => {
    const { data: bytes } = await generarPDFOperativo(
      SIN_NADA_QUE_COBRAR,
      RESUMEN,
      FECHA,
    );
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.length).toBeGreaterThan(1000);
  });

  it('una ruta sin meta no se pinta de roja como si hubiera cobrado poco', async () => {
    const { data: bytes } = await generarExcelOperativo(
      SIN_NADA_QUE_COBRAR,
      RESUMEN,
      FECHA,
    );
    const { hoja, columna, encabezado } = await columnaDeEficiencia(bytes);
    const conColorDeLetra: string[] = [];
    hoja.eachRow({ includeEmpty: false }, (fila, numero) => {
      if (numero <= encabezado) return;
      const celda = fila.getCell(columna);
      const letra = celda.font as { color?: { argb?: string } } | undefined;
      if (letra?.color?.argb) {
        conColorDeLetra.push(
          typeof celda.value === 'string'
            ? celda.value
            : JSON.stringify(celda.value),
        );
      }
    });
    expect(conColorDeLetra).not.toContain(EFICIENCIA_SIN_META);
  });
});
