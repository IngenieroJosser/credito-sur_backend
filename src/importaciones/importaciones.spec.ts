import * as ExcelJS from 'exceljs';
import type { CellValue } from 'exceljs';
import * as JSZip from 'jszip';
import { FrecuenciaPago, TipoAmortizacion } from '@prisma/client';
import { LoansService } from '../loans/loans.service';
import { generarPlantillaInventario } from './plantillas/plantilla-inventario';
import { generarPlantillaClientesCreditos } from './plantillas/plantilla-clientes-creditos';
import { leerValorCelda } from './parsers/cell-value.util';
import { InventarioParser } from './parsers/inventario.parser';
import { ClientesCreditosParser } from './parsers/clientes-creditos.parser';
import {
  aplicarAvanceHistorico,
  construirPlanCuotas,
  resolverEstadoPrestamoImportado,
} from './avance-historico';
import {
  calcularInteresTotal,
  construirTablaCuotas,
  derivarCantidadCuotas,
  derivarPlazoMeses,
} from './interes-credito';
import {
  comoPrisma,
  exigir,
  type DobleDePrisma,
} from '../common/testing/dobles';

const FILA_DATOS = 7;

/**
 * Generar una plantilla cuesta cerca de medio segundo, y casi todas las pruebas
 * necesitan la misma. Se genera una vez y se reutiliza: `editarLibro` parte del
 * buffer sin modificarlo.
 */
const cachePlantillas = new Map<
  string,
  Promise<{ data: Buffer; filename: string }>
>();

function plantillaCacheada(
  clave: string,
  generar: () => Promise<{
    data: Buffer;
    contentType: string;
    filename: string;
  }>,
) {
  if (!cachePlantillas.has(clave)) cachePlantillas.set(clave, generar());
  return cachePlantillas.get(clave)!;
}

const plantillaInventarioCacheada = () =>
  plantillaCacheada('inventario', generarPlantillaInventario);

const plantillaClientesCacheada = () =>
  plantillaCacheada('clientes', () =>
    generarPlantillaClientesCreditos(datosPlantillaVacios),
  );

/**
 * Las filas que el doble devuelve en cada consulta.
 *
 * `Record<string, unknown>[]` y no `any[]`: los parsers leen de estas filas campos
 * concretos (`dni`, `codigo`, `numeroPrestamo`...), pero cada prueba pone solo los que su
 * caso necesita, asi que una fila completa seria mentira. Lo que se gana sobre `any` es que
 * la clave de PRIMER nivel si se comprueba: `clientez: [...]` deja de pasar en silencio.
 */
const prismaMock = (datos?: {
  clientes?: Record<string, unknown>[];
  productos?: Record<string, unknown>[];
  prestamos?: Record<string, unknown>[];
  rutas?: Record<string, unknown>[];
  // Quién tiene pagos: antes se marcaba con `_count: { pagos: N }` en el propio
  // mock del préstamo; ahora el parser lo resuelve con una consulta aparte a
  // `pago` (ver clientes-creditos.parser.ts), así que aquí se simula esa tabla.
  pagos?: Array<{ prestamoId: string }>;
  cajaOficina?: { nombre: string; saldoActual: number } | null;
}) =>
  comoPrisma({
    cliente: { findMany: jest.fn().mockResolvedValue(datos?.clientes ?? []) },
    producto: { findMany: jest.fn().mockResolvedValue(datos?.productos ?? []) },
    prestamo: { findMany: jest.fn().mockResolvedValue(datos?.prestamos ?? []) },
    pago: { findMany: jest.fn().mockResolvedValue(datos?.pagos ?? []) },
    ruta: {
      findMany: jest
        .fn()
        .mockResolvedValue(datos?.rutas ?? [{ codigo: 'RT-01' }]),
    },
    // La vista previa consulta el saldo real para decir si alcanza.
    caja: {
      findFirst: jest.fn().mockResolvedValue(
        datos?.cajaOficina ?? {
          nombre: 'Caja de Oficina',
          saldoActual: 50_000_000,
        },
      ),
    },
  } satisfies DobleDePrisma);

const datosPlantillaVacios = {
  clientes: [],
  articulos: [],
  codigosArticulo: [],
  numerosPrestamo: [],
  rutas: [],
};

const clienteEnBd = {
  dni: '12345678',
  codigo: 'C-0001',
  idempotencyKey: null,
  nombres: 'Juan',
  apellidos: 'Pérez',
  // La ruta es obligatoria: un cliente de la base sin ruta hace fallar sus créditos.
  asignacionesRuta: [{ rutaId: 'ruta-1' }],
};

/**
 * El buffer de Node, como el `Buffer` que pide exceljs.
 *
 * `xlsx.load` no pide el Buffer de Node: exceljs declara su propio
 * `interface Buffer extends ArrayBuffer` (su index.d.ts, linea 1) y los dos tipos no se
 * hablan, de ahi los siete `as any` que habia repartidos por las llamadas. Se pasa el
 * `ArrayBuffer` real que envuelve al buffer, que satisface esa interfaz sin castear y es
 * el mismo dato en ejecucion.
 */
const comoLibroDeExcel = (data: Buffer): ArrayBuffer => {
  // Se copia en vez de reusar `data.buffer` porque ese es `ArrayBufferLike`, o sea
  // `ArrayBuffer | SharedArrayBuffer`, y la interfaz de exceljs solo acepta el primero.
  const destino = new ArrayBuffer(data.byteLength);
  new Uint8Array(destino).set(data);
  return destino;
};

/**
 * Un `LoansService` con dependencias vacias, para probar solo sus calculos puros.
 *
 * Antes eran siete `dependenciaSinUsar()` escritos a mano en dos sitios. La tupla se DERIVA del
 * propio constructor: si manana entra una dependencia mas, esto deja de compilar y hay
 * que venir a mirarlo, que es justo lo que los `as any` evitaban.
 */
const dependenciasVacias = () =>
  Array.from({ length: 7 }, () => ({})) as unknown as ConstructorParameters<
    typeof LoansService
  >;

/**
 * `calculateInterestAndCuotas` es `private`: se llega a el por una vista con la firma
 * DECLARADA, no por `as any`. La diferencia es que los nueve argumentos y el resultado
 * se siguen comprobando en las tres llamadas; con `as any` se podian intercambiar el
 * monto y la tasa sin que nadie dijera nada.
 */
type CalculosInternosDePrestamos = {
  calculateInterestAndCuotas: (
    tipoAmortizacion: TipoAmortizacion,
    monto: number,
    tasaInteres: number,
    cantidadCuotas: number,
    plazoMeses: number,
    frecuenciaPago: FrecuenciaPago,
    fechaInicio: Date,
    fechaPrimerCobro?: Date,
    esContado?: boolean,
  ) => {
    interesTotal: number;
    cuotas: Array<{
      numeroCuota: number;
      fechaVencimiento: Date;
      monto: number;
      montoCapital: number;
      montoInteres: number;
      montoPagado: number;
    }>;
  };
};

const calculosInternos = (servicio: LoansService) =>
  servicio as unknown as CalculosInternosDePrestamos;

/**
 * La formula de una celda, o cadena vacia si no tiene.
 *
 * `cell.value` es la union `CellValue` de exceljs y solo dos de sus diez miembros
 * llevan `formula`. Habia cuatro `as any` repartidos para saltarse esa comprobacion;
 * aqui se comprueba de verdad, y si la celda trae un numero o un error en vez de una
 * formula la prueba lo ve como cadena vacia en vez de reventar.
 */
const formulaDeCelda = (celda: ExcelJS.Cell): string => {
  const valor = celda.value;
  return valor && typeof valor === 'object' && 'formula' in valor
    ? String(valor.formula ?? '')
    : '';
};

/**
 * Los valores de una fila, como arreglo.
 *
 * `row.values` es `CellValue[] | { [key: string]: CellValue }` en exceljs, y de ahi
 * salian tres `as any[]`. Se devuelve el arreglo tal cual, CON el hueco del indice 0 que
 * exceljs deja para que la columna 1 sea el indice 1: una de las pruebas busca la columna
 * con `indexOf` y depende de esa numeracion.
 */
const valoresDeFila = (fila: ExcelJS.Row): ExcelJS.CellValue[] =>
  Array.isArray(fila.values) ? fila.values : [];

/** Abre un libro generado, deja escribir en él y lo devuelve como buffer. */
async function editarLibro(
  data: Buffer,
  editar: (workbook: ExcelJS.Workbook) => void,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(comoLibroDeExcel(data));
  editar(workbook);
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// Solo texto y numeros se convierten: una celda de ExcelJS puede traer un objeto (texto
// enriquecido, formula), y `String(objeto)` daria "[object Object]", que no coincide con
// ningun encabezado y lo hacia pasar por un nombre cualquiera. Lo dijo el linter al quitar
// el `any`.
const normalizarEncabezado = (texto: unknown) =>
  (typeof texto === 'string' || typeof texto === 'number' ? String(texto) : '')
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\*/g, '')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Escribe una fila localizando cada columna por su encabezado, igual que hace
 * el parser. Así las pruebas no se rompen al reordenar o insertar columnas.
 */
function escribirFila(
  hoja: ExcelJS.Worksheet,
  fila: number,
  valores: Record<string, CellValue>,
) {
  const columnas = new Map<string, number>();
  hoja.getRow(6).eachCell({ includeEmpty: false }, (celda, numero) => {
    const clave = normalizarEncabezado(celda.value);
    if (clave && !columnas.has(clave)) columnas.set(clave, numero);
  });

  Object.entries(valores).forEach(([encabezado, valor]) => {
    const clave = normalizarEncabezado(encabezado);
    const columna =
      columnas.get(clave) ??
      (clave === normalizarEncabezado('CC cliente')
        ? columnas.get(normalizarEncabezado('Cliente / Referencia'))
        : clave === normalizarEncabezado('Total abonado')
          ? columnas.get(
              normalizarEncabezado('Abonos posteriores a la inicial'),
            )
          : undefined);
    if (!columna) {
      throw new Error(
        `La hoja "${hoja.name}" no tiene la columna "${encabezado}"`,
      );
    }
    hoja.getCell(fila, columna).value = valor;
  });
}

/**
 * Agrega un encabezado al final de la fila 6. Sirve para simular un libro
 * descargado de una versión anterior que sí traía la columna (por ejemplo
 * «Saldo informado por cartera», retirada de la plantilla nueva pero que el
 * parser debe seguir leyendo).
 */
function agregarColumnaAlFinal(hoja: ExcelJS.Worksheet, encabezado: string) {
  let ultima = 0;
  hoja
    .getRow(6)
    .eachCell({ includeEmpty: false }, (_celda, numero) => {
      ultima = Math.max(ultima, numero);
    });
  hoja.getCell(6, ultima + 1).value = encabezado;
}

/** Datos mínimos de un crédito válido; cada prueba sobreescribe lo que necesita. */
const creditoMinimo = {
  'Número de crédito manual': 'IMP-001',
  'CC cliente': '12345678',
  Monto: 500000,
  'Tasa interés': 10,
  'Frecuencia pago': 'DIARIO',
  'Cantidad cuotas': 30,
  'Tipo de interés': 'Interés simple',
  'Fecha crédito': '2026-05-01',
  'Tipo carga': 'HISTORICA',
  'Total abonado': 0,
};

async function validarCredito(
  valores: Record<string, CellValue>,
  datosBd: Parameters<typeof prismaMock>[0] = { clientes: [clienteEnBd] },
  hojaCredito = 'Créditos de dinero',
) {
  const plantilla = await plantillaClientesCacheada();
  const archivo = await editarLibro(plantilla.data, (workbook) => {
    escribirFila(workbook.getWorksheet(hojaCredito)!, FILA_DATOS, valores);
  });
  return new ClientesCreditosParser(prismaMock(datosBd)).parseAndValidate(
    archivo,
    'clientes.xlsx',
  );
}

/** Datos mínimos de un crédito de artículo; la hoja ya fija el tipo. */
/*
 * Una fila historica con inicial positiva necesita su «Precio total pactado»:
 * sin el, «Total financiado» a secas no dice si la cifra ya trae la inicial
 * descontada, y el parser ya no lo adivina. 690.000 - 190.000 = 500.000, asi
 * que el total financiado sigue siendo el mismo de antes y las pruebas que
 * cuelgan de esta fila siguen midiendo lo suyo.
 */
const creditoArticuloMinimo = {
  'Número de crédito manual': 'IMP-ART-1',
  'CC cliente': '12345678',
  'Código del artículo': 'CEL-A15',
  'Plazo meses': 3,
  'Frecuencia pago': 'DIARIO',
  'Fecha crédito': '2026-05-01',
  'Tipo carga': 'HISTORICA',
  'Cuota inicial': 190000,
  'Precio total de venta pactado': 690000,
  'Total financiado': 500000,
  'Total abonado': 0,
};

const validarCreditoArticulo = (
  valores: Record<string, CellValue>,
  datosBd: Parameters<typeof prismaMock>[0] = {
    clientes: [clienteEnBd],
    productos: [
      {
        codigo: 'CEL-A15',
        nombre: 'Samsung Galaxy A15',
        precios: [
          { meses: 0, precio: 540000 },
          { meses: 3, precio: 690000 },
        ],
      },
    ],
  },
) => validarCredito(valores, datosBd, 'Créditos de artículo');

async function validarArticulo(
  valores: Record<string, CellValue>,
  datosBd?: Parameters<typeof prismaMock>[0],
) {
  const plantilla = await plantillaInventarioCacheada();
  const archivo = await editarLibro(plantilla.data, (workbook) => {
    escribirFila(workbook.getWorksheet('Artículos')!, FILA_DATOS, valores);
  });
  return new InventarioParser(prismaMock(datosBd)).parseAndValidate(
    archivo,
    'inventario.xlsx',
  );
}

describe('Plantilla de inventario', () => {
  it('recién descargada no reporta filas ni errores', async () => {
    const plantilla = await generarPlantillaInventario();
    const resultado = await new InventarioParser(prismaMock()).parseAndValidate(
      plantilla.data,
      plantilla.filename,
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.resumen.totalFilas).toBe(0);
  });

  it('lee en una sola hoja el precio de contado y varias opciones de plazo', async () => {
    const resultado = await validarArticulo({
      Código: 'NEV-200',
      'Nombre del artículo': 'Nevera 200L',
      Categoría: 'Electrodomésticos',
      'Costo unitario': 900000,
      'Precio contado manual': 1050000,
      'Stock actual': 5,
      'Stock mínimo': 1,
      Activo: 'SI',
      'Meses opción 1': 1,
      'Precio manual opción 1': 1150000,
      'Meses opción 2': 3,
      'Precio manual opción 2': 1290000,
      'Meses opción 3': 6,
      'Precio manual opción 3': 1450000,
    });

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.articulos?.[0]).toEqual(
      expect.objectContaining({ codigo: 'NEV-200', precioContado: 1050000 }),
    );
    expect(resultado.precios?.map((p) => p.meses)).toEqual([0, 1, 3, 6]);
    expect(resultado.precios?.map((p) => p.utilidad)).toEqual([
      150000, 250000, 390000, 550000,
    ]);
  });

  it('solo exige código, nombre, categoría y costo', async () => {
    const resultado = await validarArticulo({
      Código: 'NEV-200',
      'Nombre del artículo': 'Nevera 200L',
      Categoría: 'Electrodomésticos',
      'Costo unitario': 900000,
      'Precio contado manual': 1050000,
      'Meses opción 1': 1,
      'Precio manual opción 1': 1150000,
    });

    expect(resultado.errores).toHaveLength(0);
    // Acción, stock, stock mínimo y activo se completan solos.
    expect(resultado.articulos?.[0]).toEqual(
      expect.objectContaining({ stock: 0, stockMinimo: 0, activo: 'SI' }),
    );
  });

  it('rechaza dos opciones con el mismo plazo en un artículo', async () => {
    const resultado = await validarArticulo({
      Código: 'NEV-200',
      'Nombre del artículo': 'Nevera 200L',
      Categoría: 'Electrodomésticos',
      'Costo unitario': 900000,
      'Precio contado manual': 1050000,
      'Meses opción 1': 3,
      'Precio manual opción 1': 1290000,
      'Meses opción 2': 3,
      'Precio manual opción 2': 1300000,
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'opcion_2_meses' }),
    ]);
  });

  it('avisa cuando el artículo ya existe en el sistema, sin bloquear la carga', async () => {
    const resultado = await validarArticulo(
      {
        Código: 'NEV-200',
        'Nombre del artículo': 'Nevera 200L',
        Categoría: 'Electrodomésticos',
        'Costo unitario': 900000,
        'Precio contado manual': 1050000,
        'Meses opción 1': 1,
        'Precio manual opción 1': 1150000,
      },
      { productos: [{ codigo: 'NEV-200', nombre: 'Nevera 200L' }] },
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.advertencias).toEqual([
      expect.objectContaining({ campo: 'codigo' }),
    ]);
  });

  it('avisa cuando un precio queda por debajo del costo', async () => {
    const resultado = await validarArticulo({
      Código: 'NEV-200',
      'Nombre del artículo': 'Nevera 200L',
      Categoría: 'Electrodomésticos',
      'Costo unitario': 900000,
      'Precio contado manual': 800000,
      'Meses opción 1': 1,
      'Precio manual opción 1': 1150000,
    });

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.advertencias).toEqual([
      expect.objectContaining({ campo: 'precio_contado' }),
    ]);
  });
});

describe('Plantilla de clientes y créditos', () => {
  it('recién descargada no reporta filas ni errores', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(plantilla.data, plantilla.filename);

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.resumen.totalFilas).toBe(0);
  });

  it('marca como error una cédula que ya está registrada en el sistema', async () => {
    const plantilla = await generarPlantillaClientesCreditos({
      ...datosPlantillaVacios,
      clientes: [{ dni: '12345678', nombre: 'Juan Pérez' }],
    });

    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '12345678',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001234567',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({ clientes: [clienteEnBd] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([
      expect.objectContaining({
        hoja: 'Clientes',
        campo: 'cc',
        mensaje: expect.stringContaining('ya está registrada'),
      }),
    ]);
    expect(resultado.clientes).toHaveLength(0);
  });

  /*
   * El primer dia: no hay ninguna ruta creada todavia.
   *
   * «Ruta codigo» es obligatoria y su desplegable solo se pone si ya hay
   * rutas, asi que quien estrena el sistema llena quinientas filas a mano y
   * recibe quinientos «Es requerida», que describe la celda y no la causa: lo
   * que falta no esta en el archivo, esta en el sistema.
   */
  it('cuando el sistema no tiene NINGUNA ruta, el error dice que hay que crearlas', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);

    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'CC cliente': '12345678',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001234567',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({ rutas: [] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'ruta_codigo',
        mensaje: expect.stringContaining('no hay ninguna ruta creada'),
      }),
    ]);
  });

  it('pero si ya hay rutas, el error sigue hablando de la celda', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);

    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'CC cliente': '12345678',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001234567',
      });
    });

    // `prismaMock()` sin datos devuelve una ruta RT-01: el sistema ya esta en
    // marcha, y entonces lo que falta de verdad es la celda.
    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'ruta_codigo',
        mensaje: expect.stringContaining('Es requerida'),
      }),
    ]);
  });

  it('crea el cliente sin exigir acción ni código de importación', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);

    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '12345678',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001234567',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
    // El código de importación se genera a partir de la cédula.
    expect(resultado.clientes?.[0].codigoImp).toBe('CLI-12345678');
  });

  it('marca como error un número de préstamo que ya existe', async () => {
    const resultado = await validarCredito(creditoMinimo, {
      clientes: [clienteEnBd],
      prestamos: [{ numeroPrestamo: 'IMP-001', idempotencyKey: null }],
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'numero_prestamo' }),
    ]);
  });

  it('genera el número de préstamo y el código cuando se dejan vacíos', async () => {
    const { 'Número de crédito manual': _numero, ...resto } = creditoMinimo;
    const resultado = await validarCredito(resto);

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].numeroPrestamo).toMatch(/^IMP-/);
    expect(resultado.creditos?.[0].codigoImp).toBeTruthy();
  });

  it('asume interés simple cuando no se indica el tipo de amortización', async () => {
    const { 'Tipo de interés': _tipo, ...resto } = creditoMinimo;
    const resultado = await validarCredito(resto);

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].tipoAmortizacion).toBe('INTERES_SIMPLE');
    expect(resultado.advertencias).toEqual([
      expect.objectContaining({ campo: 'tipo_amortizacion' }),
    ]);
  });

  it('distingue interés simple de amortización al calcular el interés', async () => {
    // $500.000 al 10% a 2 meses.
    const base = { ...creditoMinimo, 'Cantidad cuotas': 60 };

    const simple = await validarCredito({
      ...base,
      'Tipo de interés': 'Interés simple',
    });
    expect(simple.errores).toHaveLength(0);
    expect(simple.creditos?.[0].tipoAmortizacion).toBe('INTERES_SIMPLE');
    // La tasa se aplica por cada mes de plazo.
    expect(simple.creditos?.[0].interesTotal).toBe(100000);

    const amortizacion = await validarCredito({
      ...base,
      'Tipo de interés': 'Amortización',
    });
    expect(amortizacion.errores).toHaveLength(0);
    expect(amortizacion.creditos?.[0].tipoAmortizacion).toBe('INTERES_PLANO');
    // La tasa se aplica una sola vez sobre el capital.
    expect(amortizacion.creditos?.[0].interesTotal).toBe(50000);
  });

  it('los dos métodos coinciden cuando el plazo es de un mes', async () => {
    const simple = await validarCredito({
      ...creditoMinimo,
      'Tipo de interés': 'Interés simple',
    });
    const amortizacion = await validarCredito({
      ...creditoMinimo,
      'Tipo de interés': 'Amortización',
    });

    expect(simple.creditos?.[0].interesTotal).toBe(50000);
    expect(amortizacion.creditos?.[0].interesTotal).toBe(50000);
  });

  it('rechaza un método de interés que no existe', async () => {
    const resultado = await validarCredito({
      ...creditoMinimo,
      'Tipo de interés': 'Francesa alemana',
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'tipo_amortizacion' }),
    ]);
  });

  it('deduce si se descuenta caja a partir del tipo de carga', async () => {
    const historico = await validarCredito(creditoMinimo);
    expect(historico.creditos?.[0].descontarCaja).toBe('NO');

    const operativo = await validarCredito({
      ...creditoMinimo,
      'Tipo carga': 'OPERATIVA',
    });
    expect(operativo.creditos?.[0].descontarCaja).toBe('SI');
  });

  it('exige la cantidad de cuotas en un crédito de dinero', async () => {
    const { 'Cantidad cuotas': _cuotas, ...resto } = creditoMinimo;
    const resultado = await validarCredito(resto);

    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ campo: 'cantidad_cuotas' }),
      ]),
    );
  });

  it('no permite que un crédito OPERATIVA traiga algo abonado', async () => {
    const resultado = await validarCredito({
      ...creditoMinimo,
      'Tipo carga': 'OPERATIVA',
      'Total abonado': 100000,
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'total_abonado' }),
    ]);
  });

  it('acepta un crédito histórico con parte abonada', async () => {
    const resultado = await validarCredito({
      ...creditoMinimo,
      Monto: 600000,
      'Fecha crédito': '2026-06-01',
      'Total abonado': 274000,
      'Fecha último pago': '2026-07-10',
    });

    expect(resultado.errores).toHaveLength(0);
    const credito = resultado.creditos?.[0];
    expect(credito).toBeDefined();
    if (!credito) return;
    // 600.000 + 10% x 1 mes = 660.000 · cuota 22.000
    expect(credito.totalCredito).toBe(660000);
    expect(credito.totalAbonado).toBe(274000);
    expect(credito.saldoPendiente).toBe(386000);
  });

  it('rechaza un abono mayor que el total del crédito', async () => {
    const resultado = await validarCredito({
      ...creditoMinimo,
      Monto: 600000,
      'Total abonado': 1000000,
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'total_abonado' }),
    ]);
  });

  it('avisa cuando un precio trae centavos, porque el sistema maneja pesos enteros', async () => {
    const resultado = await validarCredito({
      ...creditoMinimo,
      Monto: 500000.75,
    });

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.advertencias).toEqual([
      expect.objectContaining({ campo: 'monto' }),
    ]);
    expect(resultado.creditos?.[0].monto).toBe(500000);
  });
});

describe('Plazo y cuotas, como los deriva el modal', () => {
  it('deriva el plazo desde las cuotas y la frecuencia, admitiendo fracciones', () => {
    expect(derivarPlazoMeses(30, 'DIARIO')).toBe(1);
    // 45 cuotas diarias son mes y medio: el modal no lo redondea.
    expect(derivarPlazoMeses(45, 'DIARIO')).toBe(1.5);
    expect(derivarPlazoMeses(8, 'SEMANAL')).toBe(2);
    expect(derivarPlazoMeses(4, 'QUINCENAL')).toBe(2);
    expect(derivarPlazoMeses(6, 'MENSUAL')).toBe(6);
  });

  it('deriva las cuotas desde el plazo con los mismos factores', () => {
    expect(derivarCantidadCuotas(1, 'DIARIO')).toBe(30);
    expect(derivarCantidadCuotas(2, 'SEMANAL')).toBe(8);
    expect(derivarCantidadCuotas(2, 'QUINCENAL')).toBe(4);
    expect(derivarCantidadCuotas(6, 'MENSUAL')).toBe(6);
    expect(derivarCantidadCuotas(0, 'DIARIO')).toBe(0);
  });
});

describe('Avance histórico de créditos importados', () => {
  const fechas = (cantidad: number, desde = '2026-01-01') =>
    Array.from({ length: cantidad }, (_, i) => {
      const fecha = new Date(desde);
      fecha.setDate(fecha.getDate() + i);
      return fecha;
    });

  const planDe = (cantidadCuotas: number) =>
    construirPlanCuotas({
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto: 600000,
      interesTotal: 60000,
      cantidadCuotas,
      fechasVencimiento: fechas(cantidadCuotas),
    });

  it('deja pagadas las primeras cuotas y parcial la siguiente', () => {
    const plan = planDe(30);
    const avance = aplicarAvanceHistorico(plan, 12, 10000, null);

    expect(plan.slice(0, 12).every((c) => c.estado === 'PAGADA')).toBe(true);
    expect(plan[12].estado).toBe('PARCIAL');
    expect(plan[12].montoPagado).toBe(10000);
    expect(plan[13].estado).toBe('PENDIENTE');

    expect(avance.cuotasPagadas).toBe(12);
    expect(avance.totalPagado).toBe(274000);
    // El reparto respeta el orden interés → capital de los pagos reales.
    expect(avance.interesPagado + avance.capitalPagado).toBe(
      avance.totalPagado,
    );
    expect(avance.montoNoAplicado).toBe(0);
  });

  it('un abono que completa la cuota siguiente la deja pagada', () => {
    const plan = planDe(10);
    const montoCuota = plan[0].monto;
    aplicarAvanceHistorico(plan, 2, montoCuota, null);

    expect(plan.slice(0, 3).every((c) => c.estado === 'PAGADA')).toBe(true);
    expect(plan[3].estado).toBe('PENDIENTE');
  });

  it('no aplica más dinero del que suma el crédito', () => {
    const plan = planDe(5);
    const avance = aplicarAvanceHistorico(plan, 5, 50000, null);

    expect(avance.totalPagado).toBe(660000);
    expect(avance.montoNoAplicado).toBe(50000);
  });

  it('usa la fecha de último pago informada en la última cuota abonada', () => {
    const plan = planDe(10);
    const fechaUltimoPago = new Date('2026-03-15');
    aplicarAvanceHistorico(plan, 3, 0, fechaUltimoPago);

    expect(plan[2].fechaPago).toEqual(fechaUltimoPago);
    // Aqui se exigia `plan[1].fechaPago === plan[1].fechaVencimiento`, que era
    // el defecto: el Excel no dice cuando se cobro cada cuota, solo el total y
    // la fecha del ultimo pago. Lo vigila
    // `el-avance-historico-no-inventa-fechas.spec.ts`.
    expect(plan[1].fechaPago).toBeNull();
  });

  it('resuelve el estado del préstamo según el saldo y las cuotas vencidas', () => {
    const hoy = new Date('2026-02-01');

    const pagado = planDe(5);
    aplicarAvanceHistorico(pagado, 5, 0, null);
    expect(resolverEstadoPrestamoImportado(pagado, 0, hoy)).toBe('PAGADO');

    const enMora = planDe(5);
    expect(resolverEstadoPrestamoImportado(enMora, 660000, hoy)).toBe(
      'EN_MORA',
    );

    const alDia = construirPlanCuotas({
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto: 600000,
      interesTotal: 60000,
      cantidadCuotas: 5,
      fechasVencimiento: fechas(5, '2026-03-01'),
    });
    expect(resolverEstadoPrestamoImportado(alDia, 660000, hoy)).toBe('ACTIVO');
  });
});

describe('Equivalencia con la creación de créditos del sistema', () => {
  /**
   * `calculateInterestAndCuotas` es puro: no toca Prisma ni los demás servicios,
   * así que se puede instanciar el servicio con dependencias vacías y comparar
   * su resultado contra el que produce la importación.
   */
  const servicioPrestamos = new LoansService(...dependenciasVacias());

  const calcularConElSistema = (
    tipo: 'INTERES_SIMPLE' | 'INTERES_PLANO',
    monto: number,
    tasa: number,
    cantidadCuotas: number,
    plazoMeses: number,
    frecuencia: FrecuenciaPago = FrecuenciaPago.DIARIO,
  ) =>
    calculosInternos(servicioPrestamos).calculateInterestAndCuotas(
      tipo,
      monto,
      tasa,
      cantidadCuotas,
      plazoMeses,
      frecuencia,
      new Date('2026-05-01'),
      new Date('2026-05-01'),
    );

  const casos: Array<{
    nombre: string;
    tipo: 'INTERES_SIMPLE' | 'INTERES_PLANO';
    monto: number;
    tasa: number;
    cuotas: number;
    frecuencia: FrecuenciaPago;
  }> = [
    {
      nombre: 'interés simple, 30 cuotas diarias',
      tipo: 'INTERES_SIMPLE',
      monto: 500000,
      tasa: 10,
      cuotas: 30,
      frecuencia: FrecuenciaPago.DIARIO,
    },
    {
      nombre: 'interés simple, 45 cuotas diarias (plazo fraccionario)',
      tipo: 'INTERES_SIMPLE',
      monto: 500000,
      tasa: 10,
      cuotas: 45,
      frecuencia: FrecuenciaPago.DIARIO,
    },
    {
      nombre: 'amortización, 30 cuotas diarias',
      tipo: 'INTERES_PLANO',
      monto: 500000,
      tasa: 10,
      cuotas: 30,
      frecuencia: FrecuenciaPago.DIARIO,
    },
    {
      nombre: 'amortización, 8 cuotas semanales',
      tipo: 'INTERES_PLANO',
      monto: 1300000,
      tasa: 15,
      cuotas: 8,
      frecuencia: FrecuenciaPago.SEMANAL,
    },
    {
      nombre: 'interés simple, monto que no divide exacto',
      tipo: 'INTERES_SIMPLE',
      monto: 777777,
      tasa: 7.5,
      cuotas: 13,
      frecuencia: FrecuenciaPago.QUINCENAL,
    },
  ];

  it.each(casos)(
    'produce el mismo interés y las mismas cuotas que el sistema: $nombre',
    ({ tipo, monto, tasa, cuotas, frecuencia }) => {
      const plazoMeses = derivarPlazoMeses(cuotas, frecuencia);

      const delSistema = calcularConElSistema(
        tipo,
        monto,
        tasa,
        cuotas,
        plazoMeses,
        frecuencia,
      );

      const interesImportacion = calcularInteresTotal(
        tipo,
        monto,
        tasa,
        plazoMeses,
      );
      const cuotasImportacion = construirTablaCuotas(
        tipo,
        monto,
        interesImportacion,
        cuotas,
      );

      expect(interesImportacion).toBe(delSistema.interesTotal);
      expect(cuotasImportacion).toHaveLength(delSistema.cuotas.length);

      cuotasImportacion.forEach((cuota, i) => {
        expect({
          numeroCuota: cuota.numeroCuota,
          monto: cuota.monto,
          montoCapital: cuota.montoCapital,
          montoInteres: cuota.montoInteres,
        }).toEqual({
          numeroCuota: delSistema.cuotas[i].numeroCuota,
          monto: delSistema.cuotas[i].monto,
          montoCapital: delSistema.cuotas[i].montoCapital,
          montoInteres: delSistema.cuotas[i].montoInteres,
        });
      });

      // El capital repartido suma el monto y el interés repartido suma el total.
      const sumaCapital = cuotasImportacion.reduce(
        (s, c) => s + c.montoCapital,
        0,
      );
      const sumaInteres = cuotasImportacion.reduce(
        (s, c) => s + c.montoInteres,
        0,
      );
      expect(sumaCapital).toBe(monto);
      expect(sumaInteres).toBe(interesImportacion);
    },
  );

  // Regresión: con capital=100 y tasa=29, el interés exacto es 29. Dividir la
  // tasa antes de truncar (100 * (29/100)) da 28.999999996 y truncaba a 28.
  // La tasa debe entrar en base entera (centésimas) para recuperar el 29.
  it('no pierde un peso por el error binario al truncar (100 * 29% = 29, no 28)', () => {
    const plazoMeses = derivarPlazoMeses(3, FrecuenciaPago.QUINCENAL);
    expect(calcularInteresTotal('INTERES_PLANO', 100, 29, plazoMeses)).toBe(29);
    // El sistema real y la importación coinciden en el caso que fallaba.
    const sistema = calcularConElSistema(
      'INTERES_PLANO',
      100,
      29,
      3,
      plazoMeses,
      FrecuenciaPago.QUINCENAL,
    );
    expect(sistema.interesTotal).toBe(29);
  });

  // La vista previa del modal de edición se apoya en simularCredito: debe dar
  // exactamente lo mismo que la creación real, o volvería la divergencia en pesos.
  it('simularCredito proyecta lo mismo que la creación real, sin guardar', () => {
    const plazoMeses = derivarPlazoMeses(13, FrecuenciaPago.QUINCENAL);
    // `simularCredito` es publico: no hacia falta ninguna vista.
    const sim = servicioPrestamos.simularCredito({
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto: 777777,
      tasaInteres: 7.5,
      cantidadCuotas: 13,
      plazoMeses,
      frecuenciaPago: FrecuenciaPago.QUINCENAL,
      fechaInicio: '2026-05-01',
      tipoPrestamo: 'EFECTIVO',
    });
    const real = calcularConElSistema(
      'INTERES_SIMPLE',
      777777,
      7.5,
      13,
      plazoMeses,
      FrecuenciaPago.QUINCENAL,
    );
    expect(sim.interesTotal).toBe(real.interesTotal);
    expect(sim.cuotas).toHaveLength(real.cuotas.length);
    sim.cuotas.forEach((c: (typeof sim.cuotas)[number], i: number) => {
      expect(c.monto).toBe(real.cuotas[i].monto);
      expect(c.montoCapital).toBe(real.cuotas[i].montoCapital);
      expect(c.montoInteres).toBe(real.cuotas[i].montoInteres);
    });
  });
});

describe('Limpieza de datos al importar', () => {
  it('normaliza nombres en mayúsculas, teléfonos y correos', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '12345678',
        Nombres: 'MARIA  DE LOS ANGELES',
        Apellidos: 'PEREZ  GOMEZ',
        Teléfono: '300-123 45 67',
        Correo: '  Juan.Perez@Example.COM ',
      });
    });

    const { clientes } = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(clientes?.[0]).toEqual(
      expect.objectContaining({
        nombres: 'Maria de los Angeles',
        apellidos: 'Perez Gomez',
        telefono: '3001234567',
        correo: 'juan.perez@example.com',
      }),
    );
  });

  it('respeta el nombre cuando la persona ya lo escribió con formato propio', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '12345678',
        Nombres: 'María del Carmen',
        Apellidos: 'McDonald',
        Teléfono: '3001234567',
      });
    });

    const { clientes } = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(clientes?.[0].nombres).toBe('María del Carmen');
    expect(clientes?.[0].apellidos).toBe('McDonald');
  });
});

describe('Posibles clientes duplicados', () => {
  const escribirClientes = async (
    filas: Array<Record<string, unknown>>,
    datosBd?: Parameters<typeof prismaMock>[0],
  ) => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Clientes')!;
      // La ruta es obligatoria en la hoja Clientes: se pone por defecto para
      // que cada prueba siga hablando solo de lo suyo.
      filas.forEach((fila, i) =>
        escribirFila(hoja, FILA_DATOS + i, {
          'Ruta código': 'RT-01',
          ...fila,
        }),
      );
    });
    return new ClientesCreditosParser(prismaMock(datosBd)).parseAndValidate(
      archivo,
      'clientes.xlsx',
    );
  };

  it('encuentra la ruta aunque se escriba sin el prefijo', async () => {
    // En el sistema la ruta es RT-CENTRO; en el Excel vale escribir 'Centro'.
    const resultado = await escribirClientes(
      [
        {
          'Ruta código': 'Centro',
          'CC cliente': '11111111',
          Nombres: 'Juan',
          Apellidos: 'Pérez',
          Teléfono: '3001111111',
        },
      ],
      { rutas: [{ codigo: 'RT-CENTRO' }] },
    );

    expect(resultado.errores).toHaveLength(0);
  });

  it('rechaza un cliente sin ruta: sin ruta nadie sale a cobrarle', async () => {
    const resultado = await escribirClientes([
      {
        'Ruta código': '',
        'CC cliente': '11111111',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001111111',
      },
    ]);

    expect(resultado.errores).toEqual([
      expect.objectContaining({ hoja: 'Clientes', campo: 'ruta_codigo' }),
    ]);
  });

  it('avisa cuando dos filas tienen el mismo nombre y cédulas distintas', async () => {
    const resultado = await escribirClientes([
      {
        'CC cliente': '11111111',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001111111',
      },
      {
        'CC cliente': '11111112',
        Nombres: 'JUAN',
        Apellidos: 'PEREZ',
        Teléfono: '3002222222',
      },
    ]);

    expect(resultado.errores).toHaveLength(0);
    expect(
      resultado.advertencias.filter((a) => a.campo === 'nombres'),
    ).toHaveLength(2);
  });

  it('avisa cuando el nombre ya existe en el sistema con otra cédula', async () => {
    const resultado = await escribirClientes(
      [
        {
          'CC cliente': '99999999',
          Nombres: 'Juan',
          Apellidos: 'Pérez',
          Teléfono: '3001111111',
        },
      ],
      { clientes: [clienteEnBd] },
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.advertencias).toEqual([
      expect.objectContaining({
        campo: 'nombres',
        mensaje: expect.stringContaining('12345678'),
      }),
    ]);
  });

  it('no avisa cuando es la misma persona con la misma cédula', async () => {
    const resultado = await escribirClientes([
      {
        'CC cliente': '11111111',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001111111',
      },
    ]);

    expect(
      resultado.advertencias.filter((a) => a.campo === 'nombres'),
    ).toHaveLength(0);
  });
});

describe('Acción ACTUALIZAR', () => {
  it('permite actualizar un cliente que ya existe', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        Acción: 'ACTUALIZAR',
        'CC cliente': '12345678',
        Nombres: 'Juan Carlos',
        Apellidos: 'Pérez',
        Teléfono: '3009999999',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({ clientes: [clienteEnBd] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.clientes?.[0]).toEqual(
      expect.objectContaining({
        esActualizacion: true,
        nombres: 'Juan Carlos',
      }),
    );
  });

  it('rechaza ACTUALIZAR sobre una cédula que no existe', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        Acción: 'ACTUALIZAR',
        'CC cliente': '55555555',
        Nombres: 'Nadie',
        Apellidos: 'Nuevo',
        Teléfono: '3001111111',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'cc' }),
    ]);
  });

  /**
   * La carga de cartera vieja: de los clientes que solo tuvieron crédito de DINERO la
   * empresa no tiene la cédula, así que en la plantilla se escribe un número corto para
   * amarrar las filas y el sistema le pone una cédula provisional al importar.
   */
  it('acepta un número de amarre corto en la cédula y lo avisa', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '1',
        Nombres: 'Sin',
        Apellidos: 'Cédula',
        Teléfono: '3001111111',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([]);
    expect(resultado.advertencias).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          campo: 'cc',
          mensaje: expect.stringContaining('quedará sin documento'),
        }),
      ]),
    );
  });

  it('rechaza dos clientes con el mismo número de amarre', async () => {
    // Si se repitiera, los créditos del archivo no sabrían de quién son.
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Clientes')!;
      escribirFila(hoja, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '1',
        Nombres: 'Uno',
        Apellidos: 'Primero',
        Teléfono: '3001111111',
      });
      escribirFila(hoja, FILA_DATOS + 1, {
        'Ruta código': 'RT-01',
        'CC cliente': '1',
        Nombres: 'Otro',
        Apellidos: 'Distinto',
        Teléfono: '3002222222',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          campo: 'cc',
          mensaje: expect.stringContaining('número de amarre'),
        }),
      ]),
    );
  });

  it('no deja ACTUALIZAR con un número de amarre', async () => {
    // A un cliente con cédula provisional no se lo puede encontrar por el número del
    // archivo: su cédula guardada es otra. Sin este corte se crearía un duplicado.
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        Acción: 'ACTUALIZAR',
        'Ruta código': 'RT-01',
        'CC cliente': '2',
        Nombres: 'Sin',
        Apellidos: 'Cédula',
        Teléfono: '3001111111',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          campo: 'cc',
          mensaje: expect.stringContaining('cédula real'),
        }),
      ]),
    );
  });

  it('sugiere ACTUALIZAR cuando se intenta crear una cédula existente', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      escribirFila(workbook.getWorksheet('Clientes')!, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '12345678',
        Nombres: 'Juan',
        Apellidos: 'Pérez',
        Teléfono: '3001234567',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({ clientes: [clienteEnBd] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'cc',
        mensaje: expect.stringContaining('ACTUALIZAR'),
      }),
    ]);
  });

  it('rechaza actualizar un crédito que ya tiene pagos registrados', async () => {
    const resultado = await validarCredito(
      { ...creditoMinimo, Acción: 'ACTUALIZAR' },
      {
        clientes: [clienteEnBd],
        prestamos: [
          {
            id: 'prestamo-1',
            numeroPrestamo: 'IMP-001',
            idempotencyKey: null,
          },
        ],
        pagos: [
          { prestamoId: 'prestamo-1' },
          { prestamoId: 'prestamo-1' },
          { prestamoId: 'prestamo-1' },
        ],
      },
    );

    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'numero_prestamo',
        mensaje: expect.stringContaining('pagos registrados'),
      }),
    ]);
  });

  it('permite actualizar un crédito importado sin pagos', async () => {
    const resultado = await validarCredito(
      { ...creditoMinimo, Acción: 'ACTUALIZAR', 'Total abonado': 110000 },
      {
        clientes: [clienteEnBd],
        prestamos: [
          {
            id: 'prestamo-1',
            numeroPrestamo: 'IMP-001',
            idempotencyKey: null,
          },
        ],
        pagos: [],
      },
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0]).toEqual(
      expect.objectContaining({ esActualizacion: true, totalAbonado: 110000 }),
    );
  });

  it('permite actualizar un artículo existente', async () => {
    const resultado = await validarArticulo(
      {
        Acción: 'ACTUALIZAR',
        Código: 'NEV-200',
        'Nombre del artículo': 'Nevera 200L Nueva',
        Categoría: 'Electrodomésticos',
        'Costo unitario': 950000,
        'Precio contado manual': 1100000,
        'Meses opción 1': 1,
        'Precio manual opción 1': 1200000,
      },
      { productos: [{ codigo: 'NEV-200', nombre: 'Nevera 200L' }] },
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.articulos?.[0]).toEqual(
      expect.objectContaining({ esActualizacion: true, costo: 950000 }),
    );
    // Al actualizar no se repite la advertencia de "ya existe".
    expect(resultado.advertencias).toHaveLength(0);
  });

  it('rechaza actualizar un artículo que no existe', async () => {
    const resultado = await validarArticulo({
      Acción: 'ACTUALIZAR',
      Código: 'NO-EXISTE',
      'Nombre del artículo': 'Fantasma',
      Categoría: 'Electrodomésticos',
      'Costo unitario': 100000,
      'Precio contado manual': 120000,
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'codigo' }),
    ]);
  });

  it('rechaza una acción que no existe', async () => {
    const resultado = await validarArticulo({
      Acción: 'BORRAR',
      Código: 'NEV-200',
      'Nombre del artículo': 'Nevera 200L',
      Categoría: 'Electrodomésticos',
      'Costo unitario': 900000,
      'Precio contado manual': 1050000,
    });

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'accion' }),
    ]);
  });
});

describe('Diferencias entre crédito de artículo y préstamo en efectivo', () => {
  it('no exige tasa de interés en un crédito de artículo', async () => {
    const resultado = await validarCreditoArticulo(creditoArticuloMinimo);

    expect(resultado.errores).toHaveLength(0);
    // Sin tasa, el crédito de artículo no genera interés aparte: el
    // financiamiento ya está dentro del precio del plazo.
    expect(resultado.creditos?.[0].interesTotal).toBe(0);
    expect(resultado.creditos?.[0].tipoPrestamo).toBe('ARTICULO');
    expect(resultado.creditos?.[0].monto).toBe(500000);
  });

  it('la hoja de artículo no tiene columna de tasa ni de amortización', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(comoLibroDeExcel(plantilla.data));
    const encabezados = valoresDeFila(
      wb.getWorksheet('Créditos de artículo')!.getRow(6),
    )
      .slice(1)
      .filter(Boolean)
      .map(String);

    expect(encabezados).not.toContain('Tasa interés*');
    expect(encabezados).not.toContain('Tipo de interés');
    expect(encabezados).toContain('Código del artículo*');
  });

  it('sigue exigiendo la tasa en un préstamo en efectivo', async () => {
    const { 'Tasa interés': _tasa, ...resto } = creditoMinimo;
    const resultado = await validarCredito(resto);

    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'tasa_interes' }),
    ]);
  });

  it('en artículo el plazo manda y las cuotas se derivan de él', async () => {
    const resultado = await validarCreditoArticulo(creditoArticuloMinimo);

    expect(resultado.errores).toHaveLength(0);
    // 3 meses en frecuencia diaria = 90 cuotas.
    expect(resultado.creditos?.[0].cantidadCuotas).toBe(90);
  });

  it('en efectivo mandan las cuotas y el plazo se deriva de ellas', async () => {
    const resultado = await validarCredito({
      ...creditoMinimo,
      'Cantidad cuotas': 45,
    });

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].cantidadCuotas).toBe(45);
    expect(resultado.creditos?.[0].plazoMeses).toBe(1.5);
  });

  it('y con el inventario vacio dice que hay que importarlo primero', async () => {
    // El primer dia, mismo caso que la ruta: el desplegable de esa columna
    // solo se pone si hay articulos, asi que «es requerido» le senala una
    // celda cuando lo que falta es el paso anterior.
    const { 'Código del artículo': _sinCodigo, ...resto } =
      creditoArticuloMinimo;
    const resultado = await validarCreditoArticulo(resto, {
      clientes: [clienteEnBd],
      productos: [],
    });

    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          campo: 'producto_codigo',
          mensaje: expect.stringContaining('importe primero el inventario'),
        }),
      ]),
    );
  });

  it('exige el código del artículo en su hoja', async () => {
    const { 'Código del artículo': _cod, ...resto } = creditoArticuloMinimo;
    const resultado = await validarCreditoArticulo(resto);

    // Sin artículo tampoco se puede deducir el monto: se reportan ambos.
    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ campo: 'producto_codigo' }),
      ]),
    );
  });
});

describe('Filas más allá del rango preparado', () => {
  it('bloquea las filas de una plantilla nueva que quedan fuera del rango', async () => {
    const plantilla = await plantillaClientesCacheada();
    const filaFueraDeRango = FILA_DATOS + 1000; // la plantilla llega hasta 1006

    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Clientes')!;
      escribirFila(hoja, FILA_DATOS, {
        'Ruta código': 'RT-01',
        'CC cliente': '11111111',
        Nombres: 'Dentro',
        Apellidos: 'Del rango',
        Teléfono: '3001111111',
      });
      escribirFila(hoja, filaFueraDeRango, {
        'Ruta código': 'RT-01',
        'CC cliente': '22222222',
        Nombres: 'Fuera',
        Apellidos: 'Del rango',
        Teléfono: '3002222222',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'GLOBAL',
        fila: filaFueraDeRango,
        mensaje: expect.stringContaining('más allá de la fila'),
      }),
    ]);
    expect(resultado.resumen).toMatchObject({
      filasValidas: 1,
      filasConError: 1,
    });
  });

  it('no avisa cuando todas las filas están dentro del rango', async () => {
    const resultado = await validarCredito(creditoMinimo);

    expect(
      resultado.advertencias.filter((a) => a.campo === 'GLOBAL'),
    ).toHaveLength(0);
  });
});

describe('Cuota inicial en créditos de artículo', () => {
  it('financia el precio del plazo menos la cuota inicial, como el sistema', async () => {
    const { 'Total financiado': _sinMonto, ...resto } = creditoArticuloMinimo;
    const resultado = await validarCreditoArticulo({
      ...resto,
      'Tipo carga': 'OPERATIVA',
    });

    expect(resultado.errores).toHaveLength(0);
    // Precio del plazo de 3 meses: 690.000 · inicial 190.000 → se financian 500.000
    expect(resultado.creditos?.[0].monto).toBe(500000);
    expect(resultado.creditos?.[0].cuotaInicial).toBe(190000);
  });

  it('sin cuota inicial la fila se rechaza', async () => {
    // El cliente siempre entrega algo al llevarse el artículo, así que una
    // fila sin inicial es un dato que falta, no un crédito sin entrada.
    const { 'Cuota inicial': _sin, ...resto } = creditoArticuloMinimo;
    const resultado = await validarCreditoArticulo(resto);

    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          campo: 'cuota_inicial',
          mensaje: expect.stringContaining('no está informada'),
        }),
      ]),
    );
  });

  it('la carga operativa admite inicial cero cuando el cliente no dio inicial', async () => {
    // Regla del negocio: la inicial explícita en 0 es válida. Sin inicial se
    // financia el precio completo del plazo (690.000), no el campo oculto.
    const resultado = await validarCreditoArticulo({
      ...creditoArticuloMinimo,
      'Tipo carga': 'OPERATIVA',
      'Cuota inicial': 0,
      'Total financiado': 690000,
    });

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].monto).toBe(690000);
    expect(resultado.creditos?.[0].cuotaInicial).toBe(0);
  });

  it('un total financiado que no cuadra con el precio del plazo se rechaza', async () => {
    // La columna oculta «Total financiado» es de consulta: no puede pisar el
    // cálculo del sistema con una cifra incompatible.
    const resultado = await validarCreditoArticulo({
      ...creditoArticuloMinimo,
      'Tipo carga': 'OPERATIVA',
      'Cuota inicial': 0,
      'Total financiado': 500000,
    });

    expect(resultado.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ campo: 'monto' }),
      ]),
    );
  });

  /*
   * Lo que esta prueba cuida: se financia lo escrito, no el precio del
   * catalogo. El precio pactado acompaña al monto porque con inicial positiva
   * el parser ya no adivina si la cifra trae la inicial descontada; 590.000 -
   * 190.000 = 400.000, asi que las dos columnas cuentan lo mismo.
   */
  it('respeta el monto escrito a mano por encima del cálculo', async () => {
    const resultado = await validarCreditoArticulo({
      ...creditoArticuloMinimo,
      'Precio total de venta pactado': 590000,
      'Total financiado': 400000,
      'Cuota inicial': 190000,
    });

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].monto).toBe(400000);
  });
});

describe('Clientes históricos incompletos', () => {
  const clienteHistorico = {
    'Tipo de cliente': 'HISTORICO',
    Nombres: 'Persona de prueba',
    'Ruta código': 'RT-01',
  };

  it('genera un amarre estable sin dos clientes con el mismo identificador técnico', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (wb) => {
      const hoja = wb.getWorksheet('Clientes')!;
      escribirFila(hoja, FILA_DATOS, clienteHistorico);
      escribirFila(hoja, FILA_DATOS + 1, {
        ...clienteHistorico,
        'CC cliente': '1',
        Nombres: 'Otra persona ficticia',
      });
    });
    const parser = new ClientesCreditosParser(prismaMock());
    const a = await parser.parseAndValidate(archivo, 'cartera.xlsx');
    const b = await parser.parseAndValidate(archivo, 'cartera.xlsx');

    expect(a.errores).toHaveLength(0);
    expect(a.clientes).toEqual(b.clientes);
    expect(a.clientes?.map((cliente) => cliente.cc)).toEqual(['2', '1']);
    expect(a.clientes?.[0]).toMatchObject({ apellidos: '', telefono: '' });
    expect(a.clientes?.[0].codigoImp).toMatch(/^H-[a-f0-9]{10}-2$/);
  });

  it('enlaza por amarre solo en un crédito histórico y deja bloqueado al operativo', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (wb) => {
      escribirFila(wb.getWorksheet('Clientes')!, FILA_DATOS, {
        ...clienteHistorico,
        'CC cliente': '1',
      });
      const hoja = wb.getWorksheet('Créditos de dinero')!;
      const { 'Número de crédito manual': _numero, ...resto } = creditoMinimo;
      escribirFila(hoja, FILA_DATOS, { ...resto, 'CC cliente': '1' });
      escribirFila(hoja, FILA_DATOS + 1, {
        ...resto,
        'Tipo carga': 'OPERATIVA',
        'CC cliente': '1',
      });
    });
    const resultado = await new ClientesCreditosParser(
      prismaMock(),
    ).parseAndValidate(archivo, 'cartera.xlsx');

    expect(resultado.creditos).toHaveLength(1);
    expect(resultado.creditos?.[0]).toMatchObject({
      ccCliente: '1',
      numeroPrestamo: expect.stringMatching(/^IMP-H-[a-f0-9]{10}-1-1$/),
    });
    expect(resultado.errores).toEqual([
      expect.objectContaining({ fila: FILA_DATOS + 1, campo: 'cc_cliente' }),
    ]);
  });
});

describe('Conciliación de cartera histórica', () => {
  it('no convierte un abono desconocido en cero', async () => {
    const { 'Total abonado': _sinAbono, ...resto } = creditoMinimo;
    const resultado = await validarCredito(resto);
    expect(resultado.creditos).toHaveLength(0);
    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'total_abonado', valor: null }),
    ]);
  });

  /*
   * El caso de referencia del mandato: IMP-11811948-1, TELEVISOR KALLEY 40"
   * GOOGLE (codigo 152), en la fila 88 de `Credisur datos originales plantilla
   * unificada.xlsx` (sha256 465f684d...a6666).
   *
   * El archivo trae monto 1.680.000, inicial 240.000, abonado 1.600.000, plazo
   * 8 meses QUINCENAL. La formula S88 usaba L88 tal cual, asi que el sistema
   * financiaba 1.680.000 en 16 cuotas de 105.000 y derivaba un precio de venta
   * de 1.920.000, que no corresponde a ningun precio del catalogo. Con el
   * precio pactado declarado, la lectura correcta son 1.440.000 financiados en
   * 16 cuotas de 90.000.
   */
  describe('el caso IMP-11811948-1', () => {
    const filaDelTelevisor = {
      'Número de crédito manual': 'IMP-11811948-1',
      'CC cliente': '12345678',
      'Código del artículo': 'CEL-A15',
      'Plazo meses': 8,
      'Frecuencia pago': 'QUINCENAL',
      'Fecha crédito': '2026-04-15',
      'Fecha primer cobro': '2026-04-25',
      'Tipo carga': 'HISTORICA',
      'Cuota inicial': 240000,
      'Total abonado': 1360000,
      'Fecha último pago': '2026-10-01',
    };

    it('con el precio pactado financia 1.440.000 en 16 cuotas de 90.000', async () => {
      const resultado = await validarCreditoArticulo({
        ...filaDelTelevisor,
        'Precio total de venta pactado': 1680000,
        'Total financiado': 1440000,
      });

      expect(resultado.errores).toHaveLength(0);
      const credito = resultado.creditos?.[0];
      expect(credito?.monto).toBe(1440000);
      expect(credito?.precioVentaPactado).toBe(1680000);
      expect(credito?.cantidadCuotas).toBe(16);
      expect(credito?.valorCuota).toBe(90000);
      expect(credito?.cuotaInicial).toBe(240000);
      expect(credito?.saldoPendiente).toBe(80000);
    });

    it('deduce el financiado del precio pactado sin que lo escriban', async () => {
      const resultado = await validarCreditoArticulo({
        ...filaDelTelevisor,
        'Precio total de venta pactado': 1680000,
      });

      expect(resultado.errores).toHaveLength(0);
      expect(resultado.creditos?.[0].monto).toBe(1440000);
      expect(resultado.creditos?.[0].valorCuota).toBe(90000);
    });

    it('sin precio pactado no se importa: 1.680.000 a secas es ambiguo', async () => {
      const resultado = await validarCreditoArticulo({
        ...filaDelTelevisor,
        'Total financiado': 1680000,
      });

      expect(resultado.creditos).toHaveLength(0);
      expect(resultado.errores).toEqual([
        expect.objectContaining({
          campo: 'precio_total_pactado',
          valor: 1680000,
        }),
      ]);
    });

    it('la lectura vieja daba 105.000 de cuota, que es lo que se corrige', () => {
      expect(Math.floor(1680000 / 16)).toBe(105000);
      expect(Math.floor((1680000 - 240000) / 16)).toBe(90000);
      // El saldo coincide en las dos lecturas, por eso no sirve para decidir.
      expect(1680000 - 1600000).toBe(1440000 - 1360000);
    });
  });

  it('sigue aceptando el encabezado anterior «Precio total pactado»', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de artículo')!;
      hoja.getRow(6).eachCell({ includeEmpty: false }, (celda) => {
        if (
          normalizarEncabezado(celda.value) === 'PRECIO TOTAL DE VENTA PACTADO'
        ) {
          celda.value = 'Precio total pactado';
        }
      });
      const { 'Precio total de venta pactado': precio, ...resto } =
        creditoArticuloMinimo;
      escribirFila(hoja, FILA_DATOS, {
        ...resto,
        'Precio total pactado': precio,
      });
    });
    const db = prismaMock({
      clientes: [clienteEnBd],
      productos: [{ codigo: 'CEL-A15', nombre: 'Artículo', precios: [] }],
    });

    const resultado = await new ClientesCreditosParser(db).parseAndValidate(
      archivo,
      'anterior.xlsx',
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].monto).toBe(500000);
  });

  it('no financia un histórico con el precio de catálogo aunque exista un plan', async () => {
    const {
      'Total financiado': _sinMonto,
      'Precio total de venta pactado': _sinPrecio,
      ...resto
    } = creditoArticuloMinimo;
    const resultado = await validarCreditoArticulo(resto);
    expect(resultado.creditos).toHaveLength(0);
    expect(resultado.errores).toEqual([
      expect.objectContaining({ campo: 'precio_total_pactado' }),
    ]);
  });

  it('deduce lo financiado del precio pactado, conserva los ceros y no prevé movimientos', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de artículo')!;
      agregarColumnaAlFinal(hoja, 'Saldo informado por cartera');
      const { 'Total financiado': _sinMonto, ...resto } = creditoArticuloMinimo;
      escribirFila(hoja, FILA_DATOS, {
        ...resto,
        'Cuota inicial': 0,
        'Precio total de venta pactado': 450000,
        'Saldo informado por cartera': 450000,
      });
    });
    const resultado = await new ClientesCreditosParser(
      prismaMock({
        clientes: [clienteEnBd],
        productos: [
          {
            codigo: 'CEL-A15',
            nombre: 'Samsung Galaxy A15',
            precios: [
              { meses: 0, precio: 540000 },
              { meses: 3, precio: 690000 },
            ],
          },
        ],
      }),
    ).parseAndValidate(archivo, 'clientes.xlsx');
    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0]).toMatchObject({
      monto: 450000,
      cuotaInicial: 0,
      totalAbonado: 0,
      saldoPendiente: 450000,
      saldoInformado: 450000,
    });
    expect(resultado.impactoCaja?.movimientos).toHaveLength(0);
  });

  it('bloquea un saldo incompatible, sin ajustar los abonos', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de dinero')!;
      agregarColumnaAlFinal(hoja, 'Saldo informado por cartera');
      escribirFila(hoja, FILA_DATOS, {
        ...creditoMinimo,
        'Total abonado': 50000,
        'Saldo informado por cartera': 499999,
      });
    });
    const resultado = await new ClientesCreditosParser(
      prismaMock({ clientes: [clienteEnBd] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');
    expect(resultado.creditos).toHaveLength(0);
    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'saldo_informado',
        valor: 499999,
        mensaje: expect.stringContaining('Diferencia: 1.'),
      }),
    ]);
  });

  /*
   * Antes esta prueba renombraba el encabezado a «Monto» para provocar la
   * ambiguedad, porque el parser solo preguntaba cuando la hoja era de la
   * plantilla vieja. El encabezado no es evidencia: la hoja Inicio del archivo
   * original dice que el Monto se trasladó sin reinterpretar su significado.
   * Ahora la pregunta salta con cualquiera de los dos encabezados, asi que la
   * fila va tal cual, solo sin el precio pactado.
   */
  it('no interpreta un monto historico ambiguo como valor financiado', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de artículo')!;
      const { 'Precio total de venta pactado': _sinPrecio, ...resto } =
        creditoArticuloMinimo;
      escribirFila(hoja, FILA_DATOS, resto);
    });
    const db = prismaMock({
      clientes: [clienteEnBd],
      productos: [{ codigo: 'CEL-A15', nombre: 'Artículo', precios: [] }],
    });
    const resultado = await new ClientesCreditosParser(db).parseAndValidate(
      archivo,
      'anterior.xlsx',
    );
    expect(resultado.creditos).toHaveLength(0);
    expect(resultado.errores).toEqual([
      expect.objectContaining({
        campo: 'precio_total_pactado',
        mensaje: expect.stringContaining('Precio total de venta pactado'),
      }),
    ]);
  });
});

describe('Las fórmulas del Excel dan lo mismo que el sistema', () => {
  const servicioPrestamos = new LoansService(...dependenciasVacias());

  /**
   * Transcripción de las fórmulas que la plantilla escribe en las columnas
   * grises. Si alguien cambia una fórmula sin cambiar esto, la prueba se cae.
   */
  const comoLoCalculaElExcel = (
    monto: number,
    tasa: number,
    cuotas: number,
    plazoMeses: number,
  ) => {
    // =INT(monto*tasa*MAX(1,INT(plazo))/100)
    //
    // INT(plazo) trunca a meses completos: la empresa cobra el interés por
    // meses enteros (5 quincenas = 2,5 meses → 2 meses de interés), y el INT
    // final trunca el resultado igual que el sistema (nunca cobra de más).
    //
    // El orden importa. Dividir la tasa primero da un residuo de coma flotante
    // distinto, y en 1 de cada 450 casos el redondeo cae para el otro lado.
    // Esta transcripción tenía la división adelante y por eso podía pasar
    // aunque la plantilla se hubiera separado del sistema.
    const mesesInteres = Math.max(1, Math.floor(plazoMeses));
    const interesTotal = Math.trunc((monto * tasa * mesesInteres) / 100);
    // =monto+interés
    const totalPagar = monto + interesTotal;
    // =INT((total-interés)/cuotas)+INT(interés/cuotas)
    const valorCuota =
      Math.trunc((totalPagar - interesTotal) / cuotas) +
      Math.trunc(interesTotal / cuotas);
    return { interesTotal, totalPagar, valorCuota };
  };

  const casos = [
    {
      nombre: '30 cuotas diarias',
      monto: 500000,
      tasa: 10,
      cuotas: 30,
      frecuencia: FrecuenciaPago.DIARIO,
    },
    {
      nombre: '45 cuotas diarias (plazo fraccionario)',
      monto: 500000,
      tasa: 10,
      cuotas: 45,
      frecuencia: FrecuenciaPago.DIARIO,
    },
    {
      nombre: '13 quincenales con monto que no divide exacto',
      monto: 777777,
      tasa: 7.5,
      cuotas: 13,
      frecuencia: FrecuenciaPago.QUINCENAL,
    },
    {
      nombre: '8 semanales',
      monto: 1300000,
      tasa: 15,
      cuotas: 8,
      frecuencia: FrecuenciaPago.SEMANAL,
    },
    {
      nombre: '6 mensuales',
      monto: 2400000,
      tasa: 4,
      cuotas: 6,
      frecuencia: FrecuenciaPago.MENSUAL,
    },
  ];

  it.each(casos)(
    'interés, total y valor de cuota coinciden: $nombre',
    ({ monto, tasa, cuotas, frecuencia }) => {
      const plazoMeses = derivarPlazoMeses(cuotas, frecuencia);

      const delSistema = calculosInternos(
        servicioPrestamos,
      ).calculateInterestAndCuotas(
        'INTERES_SIMPLE',
        monto,
        tasa,
        cuotas,
        plazoMeses,
        frecuencia,
        new Date('2026-05-01'),
        new Date('2026-05-01'),
      );

      const excel = comoLoCalculaElExcel(monto, tasa, cuotas, plazoMeses);

      expect(excel.interesTotal).toBe(delSistema.interesTotal);
      expect(excel.totalPagar).toBe(monto + delSistema.interesTotal);
      // La primera cuota es la que el Excel muestra como "Valor cuota".
      expect(excel.valorCuota).toBe(delSistema.cuotas[0].monto);
    },
  );

  it('la fórmula de amortización aplica la tasa una sola vez', () => {
    const monto = 500000;
    const tasa = 10;
    const cuotas = 60;
    const plazoMeses = derivarPlazoMeses(cuotas, FrecuenciaPago.DIARIO);

    // =ROUND(monto*(tasa/100),0), sin multiplicar por el plazo
    const excelInteres = Math.round(monto * (tasa / 100));

    const delSistema = calculosInternos(
      servicioPrestamos,
    ).calculateInterestAndCuotas(
      'INTERES_PLANO',
      monto,
      tasa,
      cuotas,
      plazoMeses,
      FrecuenciaPago.DIARIO,
      new Date('2026-05-01'),
      new Date('2026-05-01'),
    );

    expect(excelInteres).toBe(delSistema.interesTotal);
  });

  it('la plantilla sigue usando exactamente esas fórmulas', async () => {
    const plantilla = await plantillaClientesCacheada();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(comoLibroDeExcel(plantilla.data));
    const hoja = wb.getWorksheet('Créditos de dinero')!;
    const encabezados = valoresDeFila(hoja.getRow(6))
      .slice(1)
      // `leerValorCelda` antes del `String`: una celda puede ser `{formula, result}` y
      // ahi un `String(...)` daria "[object Object]" como encabezado.
      .map((valor) => String(leerValorCelda(valor) ?? ''));

    const formulaDe = (nombre: string) => {
      const i = encabezados.findIndex((h) => h && h.startsWith(nombre));
      return formulaDeCelda(hoja.getCell(7, i + 1));
    };

    // Si alguien cambia el orden de operaciones o el redondeo, esta prueba lo
    // delata: son justo los dos puntos donde aparecía el peso de diferencia.
    const interes = formulaDe('Interés total');
    // Interés simple: multiplica todo y divide al final. La letra de la
    // columna del plazo se deja abierta, para que mover una columna no haga
    // fallar una prueba que habla del orden de las operaciones.
    // INT trunca (no redondea): coherente con Math.trunc del sistema.
    expect(interes).toMatch(/INT\(\$C7\*\$D7\*MAX\(1,INT\(\$[A-Z]+7\)\)\/100\)/);
    // Amortización: la tasa se aplica una sola vez dividiendo primero, que es
    // como lo hace `calcularInteresPlano`.
    expect(interes).toContain('INT($C7*($D7/100))');

    const cuota = formulaDe('Valor cuota');
    expect(cuota).toContain('INT(');
    expect(cuota).not.toContain('ROUND(');
  });
});

describe('El archivo que se descarga abre sin que Excel pida repararlo', () => {
  // Excel no admite dos validaciones de datos sobre una misma celda: al abrir
  // avisa que se perdió contenido y, si uno no acepta la reparación, el libro
  // queda en blanco. Pasó de verdad, y no lo detectaba ninguna prueba porque el
  // XML seguía siendo válido: el archivo se leía bien con ExcelJS y solo Excel
  // se quejaba. Por eso esto se revisa sobre el .xlsx ya comprimido.
  const hojasDe = async (data: Buffer) => {
    const zip = await JSZip.loadAsync(data);
    const nombres = Object.keys(zip.files).filter((n) =>
      /^xl\/worksheets\/sheet\d+\.xml$/.test(n),
    );
    return Promise.all(
      nombres.map(async (n) => ({
        nombre: n,
        xml: await zip.files[n].async('string'),
      })),
    );
  };

  const aRango = (ref: string) => {
    const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(ref);
    if (!m) return null;
    const num = (c: string) =>
      c.split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);
    return {
      col1: num(m[1]),
      fila1: Number(m[2]),
      col2: num(m[3] ?? m[1]),
      fila2: Number(m[4] ?? m[2]),
    };
  };

  type Rectangulo = {
    col1: number;
    col2: number;
    fila1: number;
    fila2: number;
  };
  const seSolapan = (a: Rectangulo, b: Rectangulo) =>
    !(
      a.col2 < b.col1 ||
      b.col2 < a.col1 ||
      a.fila2 < b.fila1 ||
      b.fila2 < a.fila1
    );

  const solapes = (xml: string, patron: RegExp) => {
    // El guarda, no `filter(Boolean)`: ese no le quita el `null` al tipo.
    const refs = [...xml.matchAll(patron)]
      .map((m) => aRango(m[1]))
      .filter((rango): rango is Rectangulo => rango !== null);
    const encontrados: string[] = [];
    for (let i = 0; i < refs.length; i++) {
      for (let j = i + 1; j < refs.length; j++) {
        if (seSolapan(refs[i], refs[j])) encontrados.push(`${i}-${j}`);
      }
    }
    return encontrados;
  };

  /** Paréntesis abiertos menos cerrados, ignorando los que van entre comillas. */
  const desbalance = (formula: string) => {
    let profundidad = 0;
    let dentroDeTexto = false;
    for (const caracter of formula) {
      if (caracter === '"') dentroDeTexto = !dentroDeTexto;
      else if (!dentroDeTexto) {
        if (caracter === '(') profundidad++;
        else if (caracter === ')') profundidad--;
      }
    }
    return profundidad;
  };

  const formulasDesbalanceadas = (xml: string) => {
    const vistas = new Set<string>();
    for (const [, cruda] of xml.matchAll(/<f>([\s\S]*?)<\/f>/g)) {
      const formula = cruda
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      if (desbalance(formula) !== 0) vistas.add(formula.slice(0, 120));
    }
    return [...vistas];
  };

  const revisar = async (data: Buffer) => {
    for (const hoja of await hojasDe(data)) {
      // Dos desplegables sobre la misma celda: el error que rompía el archivo.
      expect({
        hoja: hoja.nombre,
        solapes: solapes(hoja.xml, /<dataValidation\b[^>]*sqref="([^"]+)"/g),
      }).toEqual({ hoja: hoja.nombre, solapes: [] });

      // Celdas combinadas encimadas: Excel las rechaza igual.
      expect({
        hoja: hoja.nombre,
        solapes: solapes(hoja.xml, /<mergeCell ref="([^"]+)"/g),
      }).toEqual({ hoja: hoja.nombre, solapes: [] });

      // Paréntesis sin cerrar. A la columna Revisión le faltaba uno y Excel
      // descartaba la fórmula de las mil filas de las dos hojas de crédito,
      // avisando de contenido perdido al abrir. El XML seguía siendo válido,
      // así que solo se ve mirando la fórmula misma.
      expect({
        hoja: hoja.nombre,
        desbalanceadas: formulasDesbalanceadas(hoja.xml),
      }).toEqual({ hoja: hoja.nombre, desbalanceadas: [] });
    }
  };

  it('la plantilla de clientes y créditos', async () => {
    const { data } =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    await revisar(data);
  });

  it('la plantilla de clientes y créditos con datos de referencia', async () => {
    const { data } = await generarPlantillaClientesCreditos({
      clientes: [{ dni: '1088123456', nombre: 'Ana Gómez' }],
      articulos: [
        {
          codigo: 'TV-01',
          nombre: 'Televisor 32',
          meses: 0,
          precio: 900000,
          costo: 700000,
          stock: 10,
        },
        {
          codigo: 'TV-01',
          nombre: 'Televisor 32',
          meses: 6,
          precio: 1200000,
          costo: 700000,
          stock: 10,
        },
      ],
      codigosArticulo: ['TV-01'],
      numerosPrestamo: ['PR-001'],
      rutas: ['Ruta Centro'],
    });
    await revisar(data);
  });

  it('la plantilla de inventario', async () => {
    const { data } = await generarPlantillaInventario();
    await revisar(data);
  });
});

describe('Plantillas descargadas antes del cambio de nombres', () => {
  // Las columnas se buscan por su encabezado, así que renombrarlas rompería el
  // archivo que alguien ya tenga a medio llenar. Los nombres viejos siguen
  // aceptándose como alias, y esto lo comprueba.
  it('sigue leyendo los encabezados anteriores', async () => {
    // Clave normalizada del encabezado actual -> como se llamaba antes.
    const anteriores: Record<string, string> = {
      'NOMBRE DEL ARTICULO': 'Nombre*',
      'COSTO UNITARIO': 'Costo*',
      'STOCK ACTUAL': 'Stock',
      'PRECIO TOTAL OPCION 1': 'Precio opción 1',
      'PRECIO TOTAL OPCION 2': 'Precio opción 2',
      'PRECIO TOTAL OPCION 3': 'Precio opción 3',
    };

    const plantilla = await generarPlantillaInventario();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Artículos')!;
      hoja.getRow(6).eachCell({ includeEmpty: false }, (celda) => {
        const actual = normalizarEncabezado(celda.value);
        const viejo = anteriores[actual];
        if (actual.includes('MANUAL')) celda.value = null;
        else if (viejo) celda.value = viejo;
      });
      escribirFila(hoja, FILA_DATOS, {
        Código: 'NEV-200',
        Nombre: 'Nevera 200L',
        Categoría: 'Electrodomésticos',
        Costo: 900000,
        'Precio contado': 1050000,
        Stock: 5,
        'Meses opción 1': 3,
        'Precio opción 1': 1290000,
      });
    });

    const resultado = await new InventarioParser(prismaMock()).parseAndValidate(
      archivo,
      'inventario.xlsx',
    );

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.articulos?.[0]).toEqual(
      expect.objectContaining({
        codigo: 'NEV-200',
        nombre: 'Nevera 200L',
        costo: 900000,
        stock: 5,
        precioContado: 1050000,
      }),
    );
  });
  it('sigue leyendo el encabezado anterior del código de artículo', async () => {
    const plantilla =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de artículo')!;
      hoja.getRow(6).eachCell({ includeEmpty: false }, (celda) => {
        if (normalizarEncabezado(celda.value) === 'CODIGO DEL ARTICULO') {
          celda.value = 'Producto código*';
        }
      });
      escribirFila(hoja, FILA_DATOS, {
        'CC cliente': '12345678',
        'Producto código': 'CEL-A15',
        'Plazo meses': 3,
        'Frecuencia pago': 'DIARIO',
        'Fecha crédito': '2026-05-01',
        'Tipo carga': 'HISTORICA',
        'Cuota inicial': 190000,
        'Precio total de venta pactado': 690000,
        'Total financiado': 500000,
        'Total abonado': 0,
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({
        clientes: [clienteEnBd],
        productos: [
          {
            codigo: 'CEL-A15',
            nombre: 'Samsung Galaxy A15',
            precios: [{ meses: 3, precio: 690000 }],
          },
        ],
      }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
  });
});

describe('Las columnas automáticas no se pueden escribir', () => {
  // La hoja va protegida para que nadie borre por accidente una fórmula, pero
  // las columnas de captura tienen que seguir abiertas: si se protegiera sin
  // desbloquearlas, la plantilla entera quedaría de solo lectura y no se
  // podría llenar.
  const revisarHoja = (hoja: ExcelJS.Worksheet) => {
    expect({ hoja: hoja.name, protegida: Boolean(hoja.protect) }).toEqual({
      hoja: hoja.name,
      protegida: true,
    });

    const automaticas: string[] = [];
    const captura: string[] = [];
    const encabezadosSueltos: string[] = [];
    // La 1500 va a propósito más allá de las mil filas preparadas: esas filas
    // se importan igual, así que tienen que poder escribirse. Marcando solo el
    // rango preparado, pegar una lista larga se topaba con la hoja protegida.
    const filasAProbar = [7, 1006, 1500];
    hoja.getRow(6).eachCell({ includeEmpty: false }, (celda, columna) => {
      const encabezado = normalizarEncabezado(celda.value);
      if (!encabezado) return;

      // El encabezado es la llave con la que se localiza cada columna:
      // pisarlo rompe la importación, así que va bloqueado.
      if (celda.protection?.locked === false)
        encabezadosSueltos.push(encabezado);

      const bloqueada = filasAProbar.some(
        (fila) => hoja.getCell(fila, columna).protection?.locked !== false,
      );
      if (hoja.getCell(7, columna).formula) {
        expect(hoja.getCell(7, columna).protection.hidden).toBe(true);
        const sugerenciaEditable =
          hoja.name === 'Artículos' &&
          /^(PRECIO CONTADO|PRECIO TOTAL OPCION [1-3])$/.test(encabezado);
        if (sugerenciaEditable) expect(bloqueada).toBe(false);
        else if (!bloqueada) automaticas.push(encabezado);
      } else if (bloqueada) {
        captura.push(encabezado);
      }
    });

    expect({ hoja: hoja.name, encabezadosSueltos }).toEqual({
      hoja: hoja.name,
      encabezadosSueltos: [],
    });

    expect({
      hoja: hoja.name,
      automaticasDesbloqueadas: automaticas,
      capturaBloqueada: captura,
    }).toEqual({
      hoja: hoja.name,
      automaticasDesbloqueadas: [],
      capturaBloqueada: [],
    });
  };

  const hojasDeDatos = async (data: Buffer) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(comoLibroDeExcel(data));
    const hojas: ExcelJS.Worksheet[] = [];
    workbook.eachSheet((hoja) => {
      if (normalizarEncabezado(hoja.getRow(6).getCell(1).value) === 'ACCION') {
        hojas.push(hoja);
      }
    });
    return hojas;
  };

  it('en la plantilla de clientes y créditos', async () => {
    const { data } =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const hojas = await hojasDeDatos(data);
    expect(hojas.map((h) => h.name)).toEqual([
      'Clientes',
      'Créditos de dinero',
      'Créditos de artículo',
    ]);
    hojas.forEach(revisarHoja);
  });

  it('en la plantilla de inventario', async () => {
    const { data } = await generarPlantillaInventario();
    const hojas = await hojasDeDatos(data);
    expect(hojas.map((h) => h.name)).toEqual(['Artículos']);
    hojas.forEach(revisarHoja);
  });
});

describe('Avisos de la columna Revisión', () => {
  const hojaDe = async (data: Buffer, nombre: string) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(comoLibroDeExcel(data));
    return workbook.getWorksheet(nombre)!;
  };

  const revisionDe = (hoja: ExcelJS.Worksheet) => {
    let columna = 0;
    hoja.getRow(6).eachCell({ includeEmpty: false }, (celda, n) => {
      if (normalizarEncabezado(celda.value).startsWith('REVISION DE LA FILA')) {
        columna = n;
      }
    });
    expect(columna).toBeGreaterThan(0);
    return formulaDeCelda(hoja.getCell(7, columna));
  };

  it('avisa si el artículo se va a entregar y no queda stock', async () => {
    // Un crédito OPERATIVA entrega el artículo al confirmar; sin stock, esa
    // fila hace fallar la importación entera. Vale más saberlo antes de subir
    // el archivo que después.
    const { data } =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const formula = revisionDe(await hojaDe(data, 'Créditos de artículo'));

    expect(formula).toContain('"OPERATIVA"');
    expect(formula).toContain("'BD Artículos'");
    expect(formula).toContain('No queda stock');
  });

  it('el stock de cada artículo viaja dentro del archivo', async () => {
    const { data } = await generarPlantillaClientesCreditos({
      ...datosPlantillaVacios,
      articulos: [
        {
          codigo: 'SIN-STOCK',
          nombre: 'Nevera agotada',
          meses: 6,
          precio: 900000,
          costo: 700000,
          stock: 0,
        },
      ],
      codigosArticulo: ['SIN-STOCK'],
    });
    const hoja = await hojaDe(data, 'BD Artículos');
    const encabezados = valoresDeFila(hoja.getRow(1));
    const columnaStock = encabezados.indexOf('Stock');
    expect(columnaStock).toBeGreaterThan(0);
    expect(hoja.getCell(2, columnaStock).value).toBe(0);
  });
});

describe('La vista previa muestra las mismas cifras que se van a guardar', () => {
  // La vista previa no puede ser una segunda versión del cálculo. Si dice un
  // saldo y después se guarda otro, aunque sea por un peso, el usuario aprueba
  // una cosa y queda otra.
  const casos = [
    { tasa: 20, cuotas: 30, frecuencia: 'DIARIO', metodo: 'Interés simple' },
    { tasa: 20, cuotas: 45, frecuencia: 'DIARIO', metodo: 'Interés simple' },
    { tasa: 10, cuotas: 8, frecuencia: 'SEMANAL', metodo: 'Amortización' },
    { tasa: 5, cuotas: 6, frecuencia: 'MENSUAL', metodo: 'Interés simple' },
    { tasa: 15, cuotas: 4, frecuencia: 'QUINCENAL', metodo: 'Amortización' },
  ];

  it.each(casos)(
    'coincide con $cuotas cuotas $frecuencia por $metodo',
    async ({ tasa, cuotas, frecuencia, metodo }) => {
      const monto = 1_234_567;
      // Se declara lo abonado: el equivalente a tres cuotas completas, que es
      // lo que la confirmación va a repartir.
      const cuotasPagadas = 3;
      const interesPrevio = calcularInteresTotal(
        metodo === 'Amortización' ? 'INTERES_PLANO' : 'INTERES_SIMPLE',
        monto,
        tasa,
        derivarPlazoMeses(cuotas, frecuencia),
      );
      const abonado = construirTablaCuotas(
        metodo === 'Amortización' ? 'INTERES_PLANO' : 'INTERES_SIMPLE',
        monto,
        interesPrevio,
        cuotas,
      )
        .slice(0, cuotasPagadas)
        .reduce((suma, cuota) => suma + cuota.monto, 0);

      const resultado = await validarCredito(
        {
          'CC cliente': '12345678',
          Monto: monto,
          'Tasa interés': tasa,
          'Frecuencia pago': frecuencia,
          'Cantidad cuotas': cuotas,
          'Fecha crédito': '2026-05-01',
          'Tipo carga': 'HISTORICA',
          'Tipo de interés': metodo,
          'Total abonado': abonado,
        },
        { clientes: [clienteEnBd] },
        'Créditos de dinero',
      );

      expect(resultado.errores).toHaveLength(0);
      const previa = exigir(resultado.creditos?.[0], 'el primer credito');
      // `monto` y `cantidadCuotas` son `number | null` en `CreditoImportado`: una fila con
      // errores puede no traerlos. Aqui ya se afirmo que no hay errores, asi que se exigen
      // en vez de leerlos por un `any`.
      const montoPrevia = exigir(previa.monto, 'el monto del credito');
      const cuotasPrevia = exigir(
        previa.cantidadCuotas,
        'la cantidad de cuotas del credito',
      );

      // Lo mismo que hará la confirmación, con las funciones del sistema.
      const plan = construirPlanCuotas({
        tipoAmortizacion: previa.tipoAmortizacion,
        monto: montoPrevia,
        interesTotal: previa.interesTotal,
        cantidadCuotas: cuotasPrevia,
        fechasVencimiento: Array.from({ length: cuotasPrevia }, (_, i) => {
          const fecha = new Date('2026-05-01T12:00:00.000Z');
          fecha.setDate(fecha.getDate() + i);
          return fecha;
        }),
      });
      // Igual que la confirmación: lo abonado llega en una sola cifra y la
      // cascada la reparte entre las cuotas.
      const avance = aplicarAvanceHistorico(plan, 0, abonado, null);

      expect(previa.valorCuota).toBe(plan[0].monto);
      expect(previa.totalAbonado).toBe(avance.totalPagado);
      expect(previa.saldoPendiente).toBe(
        previa.totalCredito - avance.totalPagado,
      );
    },
  );
});

describe('Vista previa del movimiento de caja', () => {
  it('resume qué sale, qué entra y si el saldo alcanza', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const dinero = workbook.getWorksheet('Créditos de dinero')!;
      escribirFila(dinero, FILA_DATOS, {
        'CC cliente': '12345678',
        Monto: 800000,
        'Tasa interés': 20,
        'Frecuencia pago': 'DIARIO',
        'Cantidad cuotas': 30,
        'Fecha crédito': '2026-08-03',
        'Tipo carga': 'OPERATIVA',
      });
      escribirFila(dinero, FILA_DATOS + 1, {
        'CC cliente': '12345678',
        Monto: 500000,
        'Tasa interés': 10,
        'Frecuencia pago': 'DIARIO',
        'Cantidad cuotas': 30,
        'Fecha crédito': '2026-06-01',
        'Tipo carga': 'HISTORICA',
        'Total abonado': 0,
      });
      const articulo = workbook.getWorksheet('Créditos de artículo')!;
      escribirFila(articulo, FILA_DATOS, {
        'CC cliente': '12345678',
        'Código del artículo': 'CEL-A15',
        'Plazo meses': 3,
        'Frecuencia pago': 'SEMANAL',
        'Fecha crédito': '2026-08-01',
        'Tipo carga': 'OPERATIVA',
        'Cuota inicial': 150000,
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({
        clientes: [clienteEnBd],
        productos: [
          {
            codigo: 'CEL-A15',
            nombre: 'Samsung Galaxy A15',
            stock: 5,
            precios: [{ meses: 3, precio: 690000 }],
          },
        ],
        cajaOficina: { nombre: 'Caja de Oficina', saldoActual: 1_000_000 },
      }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    const impacto = exigir(resultado.impactoCaja, 'el impacto en caja');
    expect(impacto.hayMovimientos).toBe(true);
    // Solo los OPERATIVA mueven algo; el histórico no.
    expect(impacto.creditosOperativos).toBe(2);
    expect(impacto.creditosHistoricos).toBe(1);
    // Sale el desembolso del crédito de dinero, no el del artículo.
    expect(impacto.totalSalida).toBe(800000);
    // Entra la cuota inicial del artículo.
    expect(impacto.totalEntrada).toBe(150000);
    expect(impacto.unidadesInventario).toBe(1);
    expect(impacto.saldoCajaOficina).toBe(1_000_000);
    expect(impacto.alcanzaElSaldo).toBe(true);
    expect(impacto.movimientos).toHaveLength(2);
  });

  it('avisa cuánto falta cuando el saldo no alcanza', async () => {
    const resultado = await validarCredito(
      {
        'CC cliente': '12345678',
        Monto: 5_000_000,
        'Tasa interés': 20,
        'Frecuencia pago': 'DIARIO',
        'Cantidad cuotas': 30,
        'Fecha crédito': '2026-08-03',
        'Tipo carga': 'OPERATIVA',
      },
      {
        clientes: [clienteEnBd],
        cajaOficina: { nombre: 'Caja de Oficina', saldoActual: 2_000_000 },
      },
      'Créditos de dinero',
    );

    const impacto = exigir(resultado.impactoCaja, 'el impacto en caja');
    expect(impacto.alcanzaElSaldo).toBe(false);
    expect(impacto.faltante).toBe(3_000_000);
  });
});

describe('La cuota inicial baja lo que se financia', () => {
  // El cliente ya entregó la inicial y no la vuelve a pagar en cuotas. Si el
  // Excel reparte el precio completo, muestra una cuota más alta que la que el
  // sistema va a crear, y quien revisa aprueba una cifra equivocada.
  const articuloConPrecio = {
    clientes: [clienteEnBd],
    productos: [
      {
        codigo: 'TV-43',
        nombre: 'Smart TV 43',
        stock: 5,
        precios: [{ meses: 6, precio: 980000 }],
      },
    ],
  };

  it('el sistema financia el precio menos la inicial', async () => {
    const resultado = await validarCreditoArticulo(
      {
        'CC cliente': '12345678',
        'Código del artículo': 'TV-43',
        'Plazo meses': 6,
        'Frecuencia pago': 'QUINCENAL',
        'Fecha crédito': '2026-08-01',
        'Tipo carga': 'OPERATIVA',
        'Cuota inicial': 150000,
      },
      articuloConPrecio,
    );

    expect(resultado.errores).toHaveLength(0);
    const credito = exigir(resultado.creditos?.[0], 'el primer credito');
    expect(credito.monto).toBe(830000); // 980.000 - 150.000
    expect(credito.cantidadCuotas).toBe(12); // 6 meses quincenales
    expect(credito.valorCuota).toBe(69166); // no 81.666
  });

  it('la fórmula del Excel resta la inicial igual que el sistema', async () => {
    const { data } =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(comoLibroDeExcel(data));
    const hoja = workbook.getWorksheet('Créditos de artículo')!;

    let columnaTotal = 0;
    let columnaInicial = 0;
    hoja.getRow(6).eachCell({ includeEmpty: false }, (celda, n) => {
      const encabezado = normalizarEncabezado(celda.value);
      if (encabezado.startsWith('TOTAL EN CUOTAS')) columnaTotal = n;
      if (encabezado === 'CUOTA INICIAL') columnaInicial = n;
    });
    expect(columnaTotal).toBeGreaterThan(0);
    expect(columnaInicial).toBeGreaterThan(0);

    const formula = formulaDeCelda(hoja.getCell(7, columnaTotal));
    // La columna de la cuota inicial tiene que aparecer restando.
    const letraInicial = hoja.getColumn(columnaInicial).letter;
    expect(formula).toContain(`-IF($${letraInicial}7=""`);
    // Y nunca puede quedar negativo.
    expect(formula).toContain('MAX(0,');
  });
});

describe('La cuota inicial no puede comerse el precio', () => {
  const conArticulo = {
    clientes: [clienteEnBd],
    productos: [
      {
        codigo: 'TV-43',
        nombre: 'Smart TV 43',
        stock: 5,
        precios: [{ meses: 6, precio: 980000 }],
      },
    ],
  };

  const conInicial = (inicial: number) =>
    validarCreditoArticulo(
      {
        'CC cliente': '12345678',
        'Código del artículo': 'TV-43',
        'Plazo meses': 6,
        'Frecuencia pago': 'QUINCENAL',
        'Fecha crédito': '2026-08-01',
        'Tipo carga': 'OPERATIVA',
        'Cuota inicial': inicial,
      },
      conArticulo,
    );

  it('dice que el problema es la inicial, no el monto', async () => {
    // Antes caía en la validación genérica y salía "Debe ser un número mayor a
    // 0" sobre la columna Monto, que el usuario ni había llenado.
    const resultado = await conInicial(1_500_000);

    expect(resultado.errores).toHaveLength(1);
    const error = resultado.errores[0];
    expect(error.campo).toBe('cuota_inicial');
    expect(error.mensaje).toContain('1500000');
    expect(error.mensaje).toContain('980000');
    expect(resultado.creditos ?? []).toHaveLength(0);
  });

  it('también avisa cuando la inicial iguala el precio', async () => {
    const resultado = await conInicial(980000);

    expect(resultado.errores).toHaveLength(1);
    expect(resultado.errores[0].campo).toBe('cuota_inicial');
    expect(resultado.errores[0].mensaje).toContain('venta de contado');
  });

  it('una inicial normal sigue pasando sin ruido', async () => {
    const resultado = await conInicial(150000);

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].monto).toBe(830000);
  });

  it('el Excel lo avisa antes de subir el archivo', async () => {
    const { data } =
      await generarPlantillaClientesCreditos(datosPlantillaVacios);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(comoLibroDeExcel(data));
    const hoja = workbook.getWorksheet('Créditos de artículo')!;

    let columna = 0;
    hoja.getRow(6).eachCell({ includeEmpty: false }, (celda, n) => {
      if (normalizarEncabezado(celda.value).startsWith('REVISION DE LA FILA')) {
        columna = n;
      }
    });
    const formula = formulaDeCelda(hoja.getCell(7, columna));

    expect(formula).toContain('La cuota inicial cubre el precio');
  });
});

describe('Cómo se descuenta un abono', () => {
  // Caso real que generó dudas: crédito quincenal a 4 cuotas, o sea 2 meses,
  // al 20% mensual. El interés son 200.000 y el total 700.000.
  const credito = (extra: Record<string, unknown>) =>
    validarCredito(
      {
        'CC cliente': '12345678',
        Monto: 500000,
        'Tasa interés': 20,
        'Frecuencia pago': 'QUINCENAL',
        'Cantidad cuotas': 4,
        'Fecha crédito': '2026-08-01',
        'Tipo carga': 'HISTORICA',
        'Tipo de interés': 'Interés simple',
        ...extra,
      },
      { clientes: [clienteEnBd] },
      'Créditos de dinero',
    );

  it('lo abonado baja el saldo peso a peso', async () => {
    const resultado = await credito({ 'Total abonado': 150000 });
    const c = exigir(resultado.creditos?.[0], 'el primer credito');

    expect(c.interesTotal).toBe(200000);
    expect(c.totalCredito).toBe(700000);
    expect(c.valorCuota).toBe(175000);
    // 700.000 menos los 150.000 abonados. Ni más ni menos.
    expect(c.totalAbonado).toBe(150000);
    expect(c.saldoPendiente).toBe(550000);
  });

  it('lo que baja el saldo es lo que se escribió, ni un peso más', async () => {
    // Con las dos columnas de antes, escribir una cuota pagada y un abono de
    // 150.000 bajaba el saldo 325.000 sin que nadie lo pidiera. Ahora esa
    // cifra solo sale si se escribe.
    const resultado = await credito({ 'Total abonado': 325000 });
    const c = exigir(resultado.creditos?.[0], 'el primer credito');

    expect(c.totalAbonado).toBe(325000);
    expect(c.saldoPendiente).toBe(375000);
  });
});

describe('El nombre anterior del tipo de interés sigue sirviendo', () => {
  it('acepta "Tipo amortización" en un archivo ya descargado', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de dinero')!;
      hoja.getRow(6).eachCell({ includeEmpty: false }, (celda) => {
        if (normalizarEncabezado(celda.value) === 'TIPO DE INTERES') {
          celda.value = 'Tipo amortización';
        }
      });
      escribirFila(hoja, FILA_DATOS, {
        'CC cliente': '12345678',
        Monto: 500000,
        'Tasa interés': 10,
        'Frecuencia pago': 'DIARIO',
        'Cantidad cuotas': 30,
        'Fecha crédito': '2026-05-01',
        'Tipo carga': 'HISTORICA',
        'Total abonado': 0,
        'Tipo amortización': 'Amortización',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({ clientes: [clienteEnBd] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos?.[0].tipoAmortizacion).toBe('INTERES_PLANO');
  });
});

describe('Un archivo descargado antes, con las dos columnas de captura', () => {
  it('sigue sumando las cuotas completas y el abono suelto', async () => {
    // Las plantillas anteriores pedían "Cuotas pagadas" y "Abono adicional"
    // por separado. Quien tenga un archivo así lo puede subir igual: se leen
    // las dos y se suman, que es como se venían contando.
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de dinero')!;

      let columnaTotal = 0;
      let columnaNotas = 0;
      hoja.getRow(6).eachCell({ includeEmpty: false }, (celda, n) => {
        const encabezado = normalizarEncabezado(celda.value);
        if (encabezado === 'TOTAL ABONADO') columnaTotal = n;
        if (encabezado === 'NOTAS') columnaNotas = n;
      });
      // Se reconstruye el par de columnas de aquella versión.
      hoja.getCell(6, columnaTotal).value = 'Cuotas pagadas';
      hoja.getCell(6, columnaNotas).value = 'Abono adicional';

      escribirFila(hoja, FILA_DATOS, {
        'CC cliente': '12345678',
        Monto: 600000,
        'Tasa interés': 10,
        'Frecuencia pago': 'DIARIO',
        'Cantidad cuotas': 30,
        'Fecha crédito': '2026-06-01',
        'Tipo carga': 'HISTORICA',
        'Tipo de interés': 'Interés simple',
        'Cuotas pagadas': 12,
        'Abono adicional': 10000,
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({ clientes: [clienteEnBd] }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
    const credito = exigir(resultado.creditos?.[0], 'el primer credito');
    // 12 cuotas de 22.000 más los 10.000 sueltos.
    expect(credito.totalCredito).toBe(660000);
    expect(credito.totalAbonado).toBe(274000);
    expect(credito.saldoPendiente).toBe(386000);
  });
});

describe('Créditos de artículo: sin exigencia ni asunción de tipo de amortización ni interés adicional', () => {
  it('no emite advertencias de tipo_amortizacion ni aplica interés adicional en 94 créditos de artículos', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de artículo')!;
      for (let i = 0; i < 94; i++) {
        escribirFila(hoja, FILA_DATOS + i, {
          'CC cliente': '12345678',
          'Código del artículo': 'CEL-A15',
          'Plazo meses': 3,
          'Cuota inicial': 90000,
          'Frecuencia pago': 'MENSUAL',
          'Fecha crédito': '2026-06-01',
          'Tipo carga': 'OPERATIVA',
        });
      }
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({
        clientes: [clienteEnBd],
        productos: [
          {
            codigo: 'CEL-A15',
            nombre: 'Samsung Galaxy A15',
            precios: [
              { meses: 0, precio: 540000 },
              { meses: 3, precio: 690000 },
            ],
          },
        ],
      }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
    expect(resultado.creditos).toHaveLength(94);
    expect(
      resultado.advertencias.filter((a) => a.campo === 'tipo_amortizacion'),
    ).toHaveLength(0);

    for (const c of resultado.creditos ?? []) {
      expect(c.monto).toBe(600000);
      expect(c.tasaInteres).toBe(0);
      expect(c.interesTotal).toBe(0);
      expect(c.totalCredito).toBe(600000);
      expect(c.cantidadCuotas).toBe(3);
      expect(c.valorCuota).toBe(200000);
    }
  });

  it('en créditos de artículo históricos ignora tasa o método si vienen y conserva sus importes y cuotas', async () => {
    const plantilla = await plantillaClientesCacheada();
    const archivo = await editarLibro(plantilla.data, (workbook) => {
      const hoja = workbook.getWorksheet('Créditos de artículo')!;
      // Simular una plantilla antigua con columnas extra de tasa y método en
      // posiciones que no pisen los encabezados existentes (la última columna
      // real de artículos es la 32, así que usamos 33 y 34).
      hoja.getCell(6, 33).value = 'Tasa interés extra';
      hoja.getCell(6, 34).value = 'Tipo de interés extra';
      escribirFila(hoja, FILA_DATOS, {
        'CC cliente': '12345678',
        'Código del artículo': 'CEL-A15',
        'Plazo meses': 3,
        'Precio total de venta pactado': 690000,
        'Cuota inicial': 90000,
        'Total abonado': 0,
        'Frecuencia pago': 'MENSUAL',
        'Fecha crédito': '2026-06-01',
        'Tipo carga': 'HISTORICA',
        'Tasa interés extra': 10,
        'Tipo de interés extra': 'Cualquiera',
      });
    });

    const resultado = await new ClientesCreditosParser(
      prismaMock({
        clientes: [clienteEnBd],
        productos: [
          {
            codigo: 'CEL-A15',
            nombre: 'Samsung Galaxy A15',
            precios: [
              { meses: 0, precio: 540000 },
              { meses: 3, precio: 690000 },
            ],
          },
        ],
      }),
    ).parseAndValidate(archivo, 'clientes.xlsx');

    expect(resultado.errores).toHaveLength(0);
    expect(
      resultado.advertencias.filter((a) => a.campo === 'tipo_amortizacion'),
    ).toHaveLength(0);
    const credito = exigir(resultado.creditos?.[0], 'el crédito de artículo');
    expect(credito.monto).toBe(600000);
    expect(credito.tasaInteres).toBe(0);
    expect(credito.interesTotal).toBe(0);
    expect(credito.totalCredito).toBe(600000);
    expect(credito.valorCuota).toBe(200000);
  });
});
