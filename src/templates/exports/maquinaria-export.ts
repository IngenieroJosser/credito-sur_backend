import * as ExcelJS from 'exceljs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  formatBogotaFecha,
  formatBogotaFechaHora,
} from '../../utils/date-utils';

/**
 * La maquinaria que comparten las plantillas de exportación.
 *
 * Aquí NO vive el diseño de ningún reporte: cada plantilla sigue decidiendo
 * sus columnas, sus colores y su disposición. Lo que se centraliza es lo que
 * estaba copiado idéntico en trece archivos y no tiene nada que ver con el
 * contenido: dónde está el logo, cómo se formatea una fecha y un importe, y
 * cómo se pinta la marca de agua.
 *
 * El motivo para hacerlo no es tener menos líneas. Es que una de las copias
 * había divergido y nadie lo vio.
 */

/**
 * La ruta del logo corporativo, o `null` si no está.
 *
 * Había trece copias de esta función, en tres variantes. Doce buscaban en
 * `dist/assets` y luego en `src/assets`, que es donde el logo está de verdad.
 * La decimotercera —la del reporte de gastos— buscaba en `public/logo.png`,
 * `public/logo.jpg` y `assets/logo.png`, y **ninguna de esas carpetas existe
 * en este repositorio**. Comprobado: el único sitio donde hay un `logo.png`
 * es `src/assets` y su copia compilada en `dist/assets`.
 *
 * Consecuencia medida: el PDF de gastos salía sin logo y sin marca de agua,
 * mientras el resto de los reportes sí los llevaban. Se ve en el tamaño del
 * archivo —3,6 KB frente a los 2 MB de los demás, que es el peso de la imagen
 * incrustada—. Al pasar esa plantilla a esta función, el reporte de gastos
 * empieza a imprimir la marca igual que los otros doce.
 *
 * `dist` va primero porque en producción el proceso corre desde ahí y es el
 * archivo que el build copió.
 */
export function rutaDelLogoCorporativo(): string | null {
  const compilado = path.join(process.cwd(), 'dist/assets/logo.png');
  const fuente = path.join(process.cwd(), 'src/assets/logo.png');
  if (fs.existsSync(compilado)) return compilado;
  if (fs.existsSync(fuente)) return fuente;
  return null;
}

/** El lienzo mínimo que pide el pie de página. */
type LienzoPdfConTexto = LienzoPdf & {
  fontSize: (n: number) => LienzoPdfConTexto;
  font: (f: string) => LienzoPdfConTexto;
  fillColor: (c: string) => LienzoPdfConTexto;
  text: (
    t: string,
    x: number,
    y: number,
    o?: {
      align?: 'left' | 'center' | 'right' | 'justify';
      width?: number;
    },
  ) => unknown;
};

/**
 * El pie de página de los reportes: «Pág. N • Generado: <fecha Bogotá>»,
 * alineado a la derecha. Lo comparten once plantillas; antes cada una
 * cargaba su propia copia.
 */
export function dibujarPieDePagina(
  doc: LienzoPdfConTexto,
  pageNumber: number,
  color: string,
  opciones: { margenDerecho?: number; texto?: string } = {},
): void {
  const W = doc.page.width;
  const H = doc.page.height;
  doc.fontSize(7).font('Helvetica').fillColor(color);
  doc.text(
    opciones.texto ??
      `Pág. ${pageNumber}  •  Generado: ${formatBogotaFechaHora(new Date())}`,
    0,
    H - 25,
    { align: 'right', width: W - (opciones.margenDerecho ?? 30) },
  );
}

/** El mínimo de PDFKit que hace falta aquí, para no arrastrar sus tipos. */
type LienzoPdf = {
  page: { width: number; height: number };
  save: () => unknown;
  restore: () => unknown;
  opacity: (valor: number) => unknown;
  image: (
    ruta: string,
    x: number,
    y: number,
    opciones: { width: number },
  ) => unknown;
};

/**
 * La marca de agua del logo, centrada en la página.
 *
 * Es decorativa a propósito: si el logo no está, o el documento ya se cerró,
 * el reporte sale igual. Por eso no propaga el error.
 *
 * Los valores por omisión son los de los once reportes (8 % de opacidad y
 * 300 px). El contrato de crédito de artículo usa 5 % y 280 px, y eso NO es
 * un descuido suyo: es un contrato que se firma, no un listado, y la marca
 * tiene que estorbar menos. Esa diferencia pasa por parámetro en vez de por
 * una copia aparte de la función.
 */
export function dibujarMarcaDeAgua(
  doc: LienzoPdf,
  opciones: {
    opacidad?: number;
    ancho?: number;
    /** Para páginas de tamaño fijo, cuando `doc.page` aún no es el bueno. */
    anchoDePagina?: number;
    altoDePagina?: number;
  } = {},
): void {
  const ruta = rutaDelLogoCorporativo();
  if (!ruta) return;
  const opacidad = opciones.opacidad ?? 0.08;
  const ancho = opciones.ancho ?? 300;
  try {
    doc.save();
    doc.opacity(opacidad);
    const anchoPagina = opciones.anchoDePagina ?? doc.page.width;
    const altoPagina = opciones.altoDePagina ?? doc.page.height;
    doc.image(ruta, (anchoPagina - ancho) / 2, (altoPagina - ancho) / 2, {
      width: ancho,
    });
    doc.restore();
  } catch {
    // Decorativa: el reporte vale igual sin ella.
  }
}

/**
 * Una fecha para imprimir, en hora de Bogotá.
 *
 * Si el valor no es una fecha reconocible devuelve el texto tal cual, en vez
 * de un «Invalid Date» o un hueco: en un reporte, ver el dato crudo dice más
 * que no ver nada.
 */
export function fmtFechaExport(valor: Date | string): string {
  if (!valor) return '';
  const fecha = valor instanceof Date ? valor : new Date(valor);
  return Number.isNaN(fecha.getTime()) ? String(valor) : formatBogotaFecha(fecha);
}

/** Un importe en pesos, sin centavos, con los separadores de Colombia. */
export function fmtCopExport(valor: number): string {
  return `$${(valor || 0).toLocaleString('es-CO')}`;
}

/** El relleno de una celda de ExcelJS, que pide cuatro niveles de objeto. */
export function rellenoSolido(argb: string): ExcelJS.Fill {
  return { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

/**
 * La paleta corporativa en ARGB, que es lo que ExcelJS pide.
 *
 * Estaba copiada en tres plantillas —reporte de gastos, historial de pagos e
 * inventario— y, comprobado valor por valor, **coinciden en todo lo que
 * comparten**: los catorce colores son los mismos y la de inventario solo trae
 * menos. Por eso esta sí se puede centralizar.
 *
 * La del PDF está en `PALETA_PDF`, debajo, y ahí hay dos familias de valores
 * conviviendo: por eso allí los nombres no se comparten.
 *
 * Si un reporte necesita un color que no está aquí —inventario usa un rojo y un
 * gris pizarra propios— lo declara él, al lado de donde lo usa.
 */
export const PALETA_XLSX = {
  AZUL_DARK: 'FF3D6E8F',
  AZUL_MED: 'FF4A82A8',
  AZUL_SOFT: 'FFD6E9F5',
  AZUL_PALE: 'FFEBF4FB',
  NAR_DARK: 'FFB96F3C',
  NAR_MED: 'FFDE8B4F',
  NAR_SOFT: 'FFFDE8D5',
  NAR_PALE: 'FFFEF3EC',
  BLANCO: 'FFFFFFFF',
  GRIS_TEXTO: 'FF2D3748',
  GRIS_MED: 'FF718096',
  GRIS_CLARO: 'FFE2E8F0',
  GRIS_FONDO: 'FFF7FAFC',
  GRIS_ALT: 'FFF0F4F8',
} as const;

/**
 * La paleta corporativa en hexadecimal, que es lo que PDFKit pide.
 *
 * Estaba repartida en trece plantillas: 194 literales de color, 41 valores
 * distintos. Lo que impedía centralizarla no era el número de copias, sino que
 * **el mismo nombre tenía valores distintos**: `GRIS_MED` era `#94A3B8` en
 * nueve reportes y `#718096` en cuatro, `GRIS_TXT` `#475569` en nueve y
 * `#2D3748` en cuatro, y lo mismo `AZUL_MED`, `AZUL_PALE` y `NAR_DARK`. Un
 * solo token por rol habría cambiado el aspecto impreso de media docena de
 * documentos.
 *
 * El reparto no es casual: los nueve que usan el gris frío son los reportes de
 * listado —clientes, cartera, cuentas en mora, vencidas, contable, financiero,
 * operativo, auditoría y ruta del cobrador—; los cuatro del gris cálido son el
 * contrato y los tres exportables que acompañan a una hoja de cálculo. Son dos
 * familias de documento, así que cada una conserva su valor y lleva su propio
 * nombre. Qué familia es la corporativa sigue siendo una decisión de negocio,
 * registrada sin resolver en `docs/informe-refactorizacion-2026-12.md`; esta
 * centralización no la toma, solo deja que se aplique en un sitio.
 *
 * Los colores que usa un único reporte —los morados de cuentas vencidas, el
 * pizarra de auditoría, el rojo más oscuro de cuentas en mora— no están aquí:
 * los declara la plantilla, al lado de donde los usa.
 */
export const PALETA_PDF = {
  /* Idénticos en los trece documentos, comprobado valor por valor. */
  /*
   * Tonos suaves y elegantes (decision de negocio, seccion B.2): los
   * corporativos bajaron saturacion y el naranja se doró; los semanticos
   * (rojo/verde/ambar) se suavizaron sin perder su lectura de estado.
   */
  AZUL_CORPORATIVO: '#3D6E8F',
  AZUL_SUAVE: '#D6E9F5',
  NARANJA: '#DE8B4F',
  NARANJA_SUAVE: '#FDE8D5',
  BLANCO: '#FFFFFF',
  BORDE: '#E2E8F0',
  FILA_ALTERNA: '#F0F4F8',
  GRIS_FONDO: '#F7FAFC',
  ROJO: '#C0392B',
  ROJO_SUAVE: '#FEF2F2',
  ROJO_FILA: '#FECACA',
  VERDE: '#3E8E6E',
  AMBAR: '#C08A3E',

  /* Familia fría: los nueve reportes de listado. */
  TEXTO_LISTADO: '#475569',
  ATENUADO_LISTADO: '#94A3B8',
  AZUL_MEDIO_LISTADO: '#4A82A8',
  AZUL_PALIDO_LISTADO: '#F0F9FF',
  NARANJA_OSCURO_LISTADO: '#B96F3C',

  /* Familia cálida: el contrato y los tres exportables con hoja de cálculo. */
  TEXTO_DOCUMENTO: '#2D3748',
  ATENUADO_DOCUMENTO: '#718096',
  AZUL_MEDIO_DOCUMENTO: '#4A82A8',
  AZUL_PALIDO_DOCUMENTO: '#EBF4FB',
  NARANJA_OSCURO_DOCUMENTO: '#B96F3C',
} as const;

/** El borde de una fila de datos: una línea fina abajo y otra a la derecha. */
export function bordeDeCelda(
  estiloInferior: ExcelJS.BorderStyle = 'hair',
  colorInferior: string = PALETA_XLSX.GRIS_CLARO,
): Partial<ExcelJS.Borders> {
  return {
    bottom: { style: estiloInferior, color: { argb: colorInferior } },
    right: { style: 'hair', color: { argb: PALETA_XLSX.GRIS_CLARO } },
  };
}

/**
 * El encabezado de una columna: letra blanca en negrita sobre fondo azul, con
 * la raya naranja debajo que separa el encabezado de los datos.
 */
export function estiloDeEncabezado(
  celda: ExcelJS.Cell,
  fondoArgb: string = PALETA_XLSX.AZUL_MED,
): void {
  celda.font = {
    bold: true,
    size: 9,
    color: { argb: PALETA_XLSX.BLANCO },
    name: 'Calibri',
  };
  celda.fill = rellenoSolido(fondoArgb);
  celda.alignment = {
    horizontal: 'center',
    vertical: 'middle',
    wrapText: true,
  };
  celda.border = {
    bottom: { style: 'medium', color: { argb: PALETA_XLSX.NAR_MED } },
    right: { style: 'thin', color: { argb: PALETA_XLSX.BLANCO } },
  };
}
