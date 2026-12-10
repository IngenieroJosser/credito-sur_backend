import * as ExcelJS from 'exceljs';
import { generarPlantillaClientesCreditos } from './plantilla-clientes-creditos';
import { bufferDeExcel } from '../../common/testing/dobles';

/*
 * Medido sobre `Credisur datos originales plantilla unificada.xlsx`
 * (sha256 465f684d...a6666): 22 creditos con el total abonado escrito
 * explicitamente en CERO se quedaron con el saldo, las cuotas pagadas y el
 * debe de la cuota EN BLANCO. Siete de articulo (filas 8, 10, 11, 12, 43, 53,
 * 54) y quince de dinero (7, 8, 12, 14, 22, 24, 25, 26, 31, 32, 45, 47, 48,
 * 51, 52).
 *
 * La causa: la formula preguntaba `abonado=""`. En Excel `0=""` es falso, pero
 * en LibreOffice es verdadero, y es LibreOffice el que recalculo ese libro. El
 * cero quedo leido como «no informado».
 */
describe('la plantilla distingue un cero de una casilla vacia', () => {
  const datos = {
    clientes: [{ dni: '123', nombre: 'Prueba' }],
    articulos: [
      {
        codigo: 'ART1',
        nombre: 'Nevera',
        meses: 12,
        precio: 1000,
        costo: 700,
        stock: 5,
      },
    ],
    codigosArticulo: ['ART1'],
    rutas: ['R1'],
    numerosPrestamo: [],
  };

  let wb: ExcelJS.Workbook;

  beforeAll(async () => {
    const { data } = await generarPlantillaClientesCreditos(datos);
    wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bufferDeExcel(data));
  }, 60000);

  const formula = (hoja: string, celda: string): string => {
    const valor = wb.getWorksheet(hoja)!.getCell(celda).value as {
      formula?: string;
    } | null;
    return String(valor?.formula ?? '');
  };

  /*
   * Celdas: en «Creditos de articulo» el abonado es I, el saldo V, las cuotas
   * pagadas U y el debe de la cuota X. En «Creditos de dinero» el abonado es J,
   * el saldo U, las cuotas pagadas T y el debe W.
   */
  const casos: Array<[string, string, string]> = [
    ['Créditos de artículo', 'V7', '$I7'],
    ['Créditos de artículo', 'U7', '$I7'],
    ['Créditos de artículo', 'X7', '$I7'],
    ['Créditos de dinero', 'U7', '$J7'],
    ['Créditos de dinero', 'T7', '$J7'],
    ['Créditos de dinero', 'W7', '$J7'],
  ];

  it.each(casos)(
    'en %s la formula de %s no pregunta si el abonado %s esta vacio con ="" ',
    (hoja, celda, refAbonado) => {
      const f = formula(hoja, celda);

      expect(f).not.toBe('');
      // El aviso de «abono desconocido» tiene que mirar si es un numero.
      expect(f).toContain(`NOT(ISNUMBER(${refAbonado}))`);
      // Y no puede decidirlo comparando contra cadena vacia, que en
      // LibreOffice da verdadero con un cero.
      expect(f).not.toContain(`"HISTORICA",${refAbonado}=""`);
    },
  );

  it('el aviso de la columna Revision sigue saltando con la casilla vacia', () => {
    const revisionArticulo = formula('Créditos de artículo', 'P7');
    const revisionDinero = formula('Créditos de dinero', 'O7');

    expect(revisionArticulo).toContain('Indique el total abonado');
    expect(revisionDinero).toContain('Indique el total abonado');
    expect(revisionArticulo).toContain('NOT(ISNUMBER($I7))');
    expect(revisionDinero).toContain('NOT(ISNUMBER($J7))');
  });
});
