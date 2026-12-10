import * as ExcelJS from 'exceljs';
import * as JSZip from 'jszip';
import {
  generarPlantillaClientesCreditos,
  type DatosReferenciaPlantilla,
} from './plantilla-clientes-creditos';
import { generarPlantillaInventario } from './plantilla-inventario';
import { bufferDeExcel } from '../../common/testing/dobles';

/**
 * Pruebas de ESTRUCTURA de las plantillas, con varias combinaciones de datos.
 *
 * Por qué combinaciones: la generación arma encabezados, grupos fusionados,
 * fórmulas y validaciones usando índices de columna. Si un rango se desincroniza
 * (p. ej. un grupo que termina en una columna que se movió), ExcelJS lanza
 * "Cannot merge already merged cells" o quedan fórmulas apuntando a la columna
 * equivocada. Generar con distintos datos destapa esos casos.
 */

const base: DatosReferenciaPlantilla = {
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
  numerosPrestamo: [],
  rutas: ['R1'],
};

const COMBINACIONES: Array<{
  nombre: string;
  datos: DatosReferenciaPlantilla;
}> = [
  {
    nombre: 'base (1 cliente, 1 artículo, 1 ruta)',
    datos: base,
  },
  {
    nombre: 'todo vacío (instalación nueva)',
    datos: {
      clientes: [],
      articulos: [],
      codigosArticulo: [],
      numerosPrestamo: [],
      rutas: [],
    },
  },
  {
    nombre: 'artículo con varios plazos',
    datos: {
      ...base,
      articulos: [
        {
          codigo: 'ART1',
          nombre: 'Nevera',
          meses: 3,
          precio: 400,
          costo: 300,
          stock: 2,
        },
        {
          codigo: 'ART1',
          nombre: 'Nevera',
          meses: 6,
          precio: 700,
          costo: 300,
          stock: 2,
        },
        {
          codigo: 'ART1',
          nombre: 'Nevera',
          meses: 12,
          precio: 1200,
          costo: 300,
          stock: 2,
        },
      ],
    },
  },
  {
    nombre: 'con créditos existentes y varias rutas',
    datos: {
      ...base,
      numerosPrestamo: ['IMP-123-1', 'IMP-123-2', 'PR-0001'],
      rutas: ['R1', 'R2', 'RUTA-CENTRO'],
    },
  },
  {
    nombre: 'texto con acentos, comillas y apóstrofes',
    datos: {
      ...base,
      clientes: [
        { dni: '999', nombre: 'Ñandú O\'Brien "El Grande"' },
        { dni: '998', nombre: 'María José Gutiérrez' },
      ],
      articulos: [
        {
          codigo: 'A-Ñ1',
          nombre: 'Televisor 50" Ultra',
          meses: 6,
          precio: 900,
          costo: 600,
          stock: 1,
        },
      ],
      codigosArticulo: ['A-Ñ1'],
    },
  },
  {
    nombre: 'volumen alto (300 clientes)',
    datos: {
      ...base,
      clientes: Array.from({ length: 300 }, (_, i) => ({
        dni: String(100000 + i),
        nombre: `Cliente ${i}`,
      })),
    },
  },
];

it('separa la captura histórica de las fórmulas protegidas del crédito de artículo', async () => {
  const { data } = await generarPlantillaClientesCreditos(base, { integral: true });
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(bufferDeExcel(data));
  const hoja = libro.getWorksheet('Créditos de artículo')!;
  const encabezados = new Map<string, number>();
  hoja.getRow(6).eachCell((celda, col) => encabezados.set(String(celda.value), col));
  const precio = encabezados.get('Precio total de venta pactado*')!;
  const legado = encabezados.get('Total financiado')!;
  expect(hoja.getColumn(precio).hidden).toBeFalsy();
  expect(hoja.getCell(7, precio).protection.locked).toBe(false);
  expect(hoja.getColumn(legado).hidden).toBe(true);
  expect(hoja.getCell('C7').numFmt).toBe('@');
  expect(hoja.getCell('I6').value).toBe('Abonos posteriores a la inicial');
  for (const titulo of ['Última cuota (automático)', 'Total recibido con inicial (automático)']) {
    const celda = hoja.getCell(7, encabezados.get(titulo)!);
    expect(celda.formula).toBeTruthy();
    expect(celda.protection).toMatchObject({ locked: true, hidden: true });
  }
});

it('usa el catálogo cargado para resolver referencias en ambas variantes', async () => {
  for (const integral of [false, true]) {
    const { data } = await generarPlantillaClientesCreditos({
      ...base, codigosArticulo: ['0042', '42', 'ABC'],
    }, { integral });
    const libro = new ExcelJS.Workbook();
    await libro.xlsx.load(bufferDeExcel(data));
    expect(libro.getWorksheet('Créditos de artículo')?.getCell('AI7').formula)
      .toContain('MATCH("X:"');
    expect(libro.getWorksheet('Valores')?.getCell('H2').value).toBe('0042');
  }
});

const cargar = async (data: Buffer) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bufferDeExcel(data));
  return wb;
};

const encabezados = (wb: ExcelJS.Workbook, hoja: string): string[] => {
  const ws = wb.getWorksheet(hoja);
  expect(ws).toBeDefined();
  const out: string[] = [];
  ws!.getRow(6).eachCell({ includeEmpty: true }, (celda, col) => {
    out[col] = typeof celda.value === 'string' ? celda.value.trim() : '';
  });
  return out;
};

describe('Plantilla de clientes y créditos: estructura con varias combinaciones', () => {
  it.each(COMBINACIONES)(
    'se genera sin errores: $nombre',
    async ({ datos }) => {
      const { data, filename } = await generarPlantillaClientesCreditos(datos);
      expect(data.length).toBeGreaterThan(0);
      expect(filename).toMatch(/\.xlsx$/);

      const wb = await cargar(data);
      for (const hoja of [
        'Clientes',
        'Créditos de dinero',
        'Créditos de artículo',
      ]) {
        expect(wb.getWorksheet(hoja)).toBeDefined();
      }
    },
    60000,
  );

  it('la plantilla integral combina captura y referencias de artículos sin romper las listas existentes', async () => {
    const { data, filename } = await generarPlantillaClientesCreditos(base, { integral: true });
    expect(filename).toBe('plantilla-integral-credisur.xlsx');
    const wb = await cargar(data);
    const articulos = wb.getWorksheet('Artículos')!;
    const creditos = wb.getWorksheet('Créditos de artículo')!;
    const valores = wb.getWorksheet('Valores')!;
    expect(valores.getCell('H2').value).toBe('ART1');
    expect(valores.getCell('H3').formula).toContain("'Artículos'!$B7");
    expect(valores.getCell('B1').value).toBe('Nivel Riesgo');
    expect(valores.getCell('J2').value).toBe('SI');
    expect(creditos.getCell('C7').dataValidation.formulae?.[0]).toBe('Valores!$H$2:$H$1002');
    expect(creditos.getCell('O7').formula).toContain("'Artículos'!");
    expect(creditos.getCell('Q7').formula).toContain("'BD Artículos'!");
    expect(articulos.getCell('B7').protection.locked).toBe(false);
    expect(articulos.getCell('G7').protection).toMatchObject({ locked: false, hidden: true });
    expect(articulos.getCell('AC7').protection.locked).toBe(false);
    expect(creditos.getCell('B7').dataValidation.formulae[0]).toContain('Valores!$K$2');
    expect(articulos.getCell('T7').formula).toBeTruthy();
    // Excel no serializa el bloqueo explícito cuando es el valor predeterminado.
    expect(articulos.getCell('T7').protection?.locked).not.toBe(false);
    const zip = await JSZip.loadAsync(data);
    expect(await zip.file(`xl/worksheets/sheet${articulos.id}.xml`)?.async('string')).toContain('<sheetProtection');
    expect(await zip.file('xl/styles.xml')?.async('string')).toMatch(/<protection[^>]*hidden="1"/);
    expect(wb.getWorksheet('Rutas')?.getCell('A2').value).toBe('R1');
  }, 60000);

  it('el número de crédito queda al final en AMBAS hojas de crédito', async () => {
    const { data } = await generarPlantillaClientesCreditos(base);
    const wb = await cargar(data);

    const dinero = encabezados(wb, 'Créditos de dinero');
    expect(dinero[10]).toBe('Total abonado');
    expect(dinero[11]).toBe('Fecha último pago');
    expect(dinero[14]).toContain('Cliente encontrado');
    expect(dinero[23]).toContain('Debe de la cuota');
    expect(dinero[24]).toBe('Número de crédito');

    const articulo = encabezados(wb, 'Créditos de artículo');
    expect(articulo[9]).toBe('Abonos posteriores a la inicial');
    expect(articulo[10]).toBe('Fecha último pago');
    expect(articulo[14]).toContain('Cliente encontrado');
    expect(articulo[24]).toContain('Debe de la cuota');
    expect(articulo[25]).toBe('Número de crédito');
  }, 60000);

  it('no quedan huecos: ningún encabezado vacío dentro del rango usado', async () => {
    const { data } = await generarPlantillaClientesCreditos(base);
    const wb = await cargar(data);
    for (const hoja of [
      'Clientes',
      'Créditos de dinero',
      'Créditos de artículo',
    ]) {
      const h = encabezados(wb, hoja);
      const ultima = h.length - 1;
      for (let col = 1; col <= ultima; col++) {
        expect({ hoja, col, valor: h[col] }).toEqual({
          hoja,
          col,
          valor: expect.any(String),
        });
        expect(h[col]).not.toBe('');
      }
    }
  }, 60000);

  it('la hoja de clientes conserva su automática al final', async () => {
    const { data } = await generarPlantillaClientesCreditos(base);
    const wb = await cargar(data);
    const h = encabezados(wb, 'Clientes');
    expect(h[2]).toBe('CC cliente');
    expect(h[16]).toBe('Referencia de importación');
    expect(h[14]).toContain('Revisión de cédula');
  }, 60000);
});

describe('Plantilla de inventario', () => {
  it('se genera sin errores y trae su hoja', async () => {
    const { data, filename } = await generarPlantillaInventario();
    expect(data.length).toBeGreaterThan(0);
    expect(filename).toMatch(/\.xlsx$/);
    const wb = await cargar(data);
    expect(wb.worksheets.length).toBeGreaterThan(0);
  }, 60000);

  it('ofrece tres plazos y no un cuarto', async () => {
    const h = encabezados(
      await cargar((await generarPlantillaInventario()).data),
      'Artículos',
    );

    expect(h).toContain('Meses opción 3');
    expect(h).toContain('Precio total opción 3');
    expect(h).not.toContain('Meses opción 4');
  }, 60000);

  it('el precio de contado LO TRAE la fórmula, no una columna gris aparte', async () => {
    // Antes había una columna gris "Precio sugerido" al final: quien llenaba la
    // hoja tenía que mirarla y copiar el número a mano en "Precio contado".
    // Ahora la fórmula vive dentro de la columna que de verdad se importa.
    const { data } = await generarPlantillaInventario();
    const wb = await cargar(data);
    const ws = wb.getWorksheet('Artículos')!;
    const h = encabezados(wb, 'Artículos');

    expect(h).not.toContain('Precio sugerido (automático)');
    expect(h[5]).toBe('Costo unitario*');
    expect(h[6]).toBe('Rentabilidad deseada');
    expect(h[7]).toBe('Precio contado*');

    expect(ws.getCell('F7').dataValidation).toEqual(
      expect.objectContaining({ type: 'decimal', formulae: [0, 0.9999] }),
    );
    expect(ws.getColumn('F').numFmt).toBe('0%');
    expect(ws.getColumn('AG').hidden).toBe(true);
    expect(ws.getCell('AG7').formula).toContain('1-$F7');
  }, 60000);

  it('cada opción de plazo tiene sus dos casillas en orden', async () => {
    // Meses y precio, juntos y en ese orden. No hay columna de recargo: el
    // recargo de cada plazo vive en la hoja oculta "Valores" y la fórmula del
    // precio lo busca ahí, porque es el mismo en todos los artículos. Las
    // cuentas contra los precios reales están en precios-empresa.spec.ts.
    const h = encabezados(
      await cargar((await generarPlantillaInventario()).data),
      'Artículos',
    );

    expect(h).not.toContain('Tasa mensual crédito');
    expect(h.filter((c) => c && c.startsWith('Recargo'))).toEqual([]);
    for (const [numero, base] of [
      [1, 8],
      [2, 10],
      [3, 12],
    ] as Array<[number, number]>) {
      expect({
        numero,
        columnas: [h[base], h[base + 1]],
      }).toEqual({
        numero,
        columnas: [`Meses opción ${numero}`, `Precio total opción ${numero}`],
      });
    }
  }, 60000);

  it('deja un solo precio visible por precio y protege los cálculos', async () => {
    const { data } = await generarPlantillaInventario();
    const wb = await cargar(data);
    const ws = wb.getWorksheet('Artículos')!;
    const h = encabezados(wb, 'Artículos');
    // `encabezados` indexa por número de columna, así que el índice es la columna.
    const columna = (nombre: string) => {
      const col = h.indexOf(nombre);
      expect(col).toBeGreaterThan(0);
      return col;
    };

    // Un único campo VISIBLE por precio. Trae la fórmula de sugerencia pero
    // queda abierto: si hay un precio pactado, se escribe encima.
    for (const nombre of [
      'Precio contado*',
      'Precio total opción 1',
      'Precio total opción 2',
      'Precio total opción 3',
    ]) {
      expect(ws.getCell(7, columna(nombre)).protection?.locked).toBe(false);
    }

    // El precio pactado conservado vive en columnas ocultas y sigue vivo: no se
    // borra (ocultar no es borrar) y queda abierto para poder ajustarlo.
    for (const nombre of [
      'Precio contado manual',
      'Precio manual opción 1',
      'Precio manual opción 2',
      'Precio manual opción 3',
    ]) {
      const col = columna(nombre);
      expect(ws.getColumn(col).hidden).toBe(true);
      expect(ws.getCell(7, col).protection?.locked).toBe(false);
    }

    // Los cálculos llevan la fórmula protegida y oculta, incluida una fila más
    // allá de las mil preparadas (el permiso va sobre la columna completa).
    for (const nombre of [
      'Revisión de la fila (automático)',
      'Utilidad contado $ (automático)',
      'Utilidad contado % sobre costo (automático)',
    ]) {
      const col = columna(nombre);
      expect(ws.getCell(7, col).protection).toEqual({ locked: true, hidden: true });
      expect(ws.getCell(1006, col).protection).toEqual({
        locked: true,
        hidden: true,
      });
    }
  }, 60000);

  it('la revisión distingue qué falta cuando una celda queda vacía', async () => {
    // Con las fórmulas puestas, una celda vacía ya no significa una sola cosa.
    // Sin costo o sin rentabilidad el precio de contado devuelve "", y decir
    // solo "falta el precio" manda a escribirlo a mano cuando lo que falta es
    // la rentabilidad deseada. Y sin rentabilidad los precios a plazo también quedan en
    // "" aunque los meses estén elegidos, y la revisión decía "sin opciones de
    // crédito", lo contrario de lo que quiso hacer quien eligió el plazo.
    const { data } = await generarPlantillaInventario();
    const wb = await cargar(data);
    const ws = wb.getWorksheet('Artículos')!;
    const h = encabezados(wb, 'Artículos');

    expect(h[20]).toContain('Revisión de la fila');
    const revision = (ws.getCell('T7').value as ExcelJS.CellFormulaValue)
      .formula;

    expect(revision).toContain('Indique la rentabilidad en porcentaje');
    expect(revision).toContain('Hay plazos con meses pero sin precio');
    expect(revision).toContain('Hay plazos que dan pérdida');
  }, 60000);
});
