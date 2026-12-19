/**
 * ============================================================================
 * TEMPLATE: CONTRATO DE CRÉDITO A PLAZO – CRÉDITOS DEL SUR
 * ============================================================================
 * Transcripción fiel al contrato físico firmado por las partes.
 *
 * Usado en: loans.service.ts → generarContrato(id)
 * Endpoint: GET /loans/:id/contrato?format=pdf
 *
 * Roles que lo usan:
 *   - PUNTO_DE_VENTA (rol principal)
 *   - ADMIN, SUPER_ADMINISTRADOR, SUPERVISOR
 *
 * Dos modos según el tipo de préstamo:
 *   - CREDITO  → Título "CONTRATO DE CRÉDITO A PLAZO", incluye tabla de cuotas
 *   - CONTADO  → Título "FACTURA DE VENTA DE CONTADO", sin tabla de cuotas
 */

import * as PDFDocument from 'pdfkit';
import {
  formatBogotaFecha,
  formatBogotaFechaHora,
} from '../../utils/date-utils';
import {
  PALETA_PDF,
  dibujarMarcaDeAgua,
  rutaDelLogoCorporativo,
} from './maquinaria-export';

// ─── Constantes de empresa ────────────────────────────────────────────────────

export const CONTRATO_EMPRESA = {
  nombre: 'CRÉDITOS DEL SUR',
  nit: '1077475327-2',
  ciudad: 'Quibdó, Chocó',
};

/**
 * Quien firma por el acreedor en TODOS los contratos, sin importar quien
 * creo el credito en el sistema: el papel lo firma siempre la misma persona.
 */
const REPRESENTANTE_ACREEDOR = 'Juan Diego Ramírez Ortiz';

// ─── Tipos ────────────────────────────────────────────────────────────────────

export interface CuotaContrato {
  numero: number;
  fechaVenc: string; // 'DD/MM/YYYY'
  capital: number;
  interes: number;
  valorCuota: number;
  saldo: number;
}

export interface ContratoData {
  // Identificación
  numeroPrestamo: string; // 'PRE-2026-001'
  tipo: 'CREDITO' | 'CONTADO';
  fechaContrato: string; // 'DD/MM/YYYY'

  // Datos del cliente
  clienteNombre: string;
  clienteCedula: string;
  clienteTelefono?: string;
  clienteDireccion?: string;
  referencia1?: string; // 'Nombre – Teléfono'
  referencia2?: string;

  // Artículo
  articulo: string; // nombre del producto
  /**
   * Cuantas unidades se financian.
   *
   * Hace falta desde que la cantidad se cobra de verdad: el contrato es el
   * papel que firma el cliente diciendo que recibe. Con una venta de tres
   * telefonos y una linea que dice «Televisor», el papel no describe la
   * entrega. Se imprime solo cuando es mas de una.
   */
  cantidadArticulo?: number;
  marca?: string;
  modelo?: string;

  // Condiciones financieras
  precioVentaPactado: number;
  abonoInicial: number; // 0 si no hay
  montoFinanciado: number; // precio acordado menos la inicial
  tasaInteres?: number; // % sobre el monto (ej: 20)
  interesTotal?: number;
  totalAPagar?: number; // montoFinanciado + interesTotal

  // Cuotas
  numeroCuotas?: number;
  frecuencia?: 'DIARIO' | 'SEMANAL' | 'QUINCENAL' | 'MENSUAL';
  valorCuota?: number;
  fechaPrimerPago?: string;
  fechaUltimoPago?: string;

  // Tabla de amortización (viene del backend)
  cuotas?: CuotaContrato[];
}

// ─── Paleta ───────────────────────────────────────────────────────────────────

const C = {
  AZUL_DARK: PALETA_PDF.AZUL_CORPORATIVO,
  AZUL_MED: PALETA_PDF.AZUL_MEDIO_DOCUMENTO,
  GRIS_TXT: PALETA_PDF.TEXTO_DOCUMENTO,
  GRIS_MED: PALETA_PDF.ATENUADO_DOCUMENTO,
  GRIS_CLR: PALETA_PDF.BORDE,
  GRIS_FONDO: PALETA_PDF.GRIS_FONDO,
  NEGRO: '#000000',
  BLANCO: PALETA_PDF.BLANCO,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const fmtCOP = (v: number): string => `$${(v || 0).toLocaleString('es-CO')}`;

const LINE = '_'.repeat(38);
const LINEL = '_'.repeat(54);

/**
 * La linea del articulo tal como se imprime en el contrato.
 *
 * Con una sola unidad se escribe el nombre a secas, que es como estaba. Con
 * mas, delante va la cantidad: «3 x Televisor». El contrato es el papel que
 * firma el cliente diciendo lo que recibe, asi que el numero tiene que estar
 * ahi, no solo en el monto.
 *
 * Exportada para poder probarla sin generar un PDF.
 */
export function nombreDeArticuloConCantidad(data: {
  articulo?: string;
  cantidadArticulo?: number;
}): string {
  const nombre = data.articulo || LINEL;
  const unidades = Math.max(1, Math.trunc(Number(data.cantidadArticulo) || 1));
  return unidades > 1 ? `${unidades} x ${nombre}` : nombre;
}

// ─── Generador PDF ────────────────────────────────────────────────────────────

export async function generarContratoPDF(
  data: ContratoData,
): Promise<{ data: Buffer; contentType: string; filename: string }> {
  const doc = new PDFDocument({
    layout: 'portrait',
    size: 'LETTER',
    margin: 0,
    info: {
      Title: `Contrato ${data.numeroPrestamo}`,
      Author: 'Créditos del Sur',
      Subject: 'Contrato de Crédito a Plazo',
    },
  });

  const buffers: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => buffers.push(chunk));

  const ML = 56; // margen izquierdo
  const MR = 56; // margen derecho
  const MT = 50; // margen superior
  const PW = doc.page.width; // 612 pt
  const PH = doc.page.height; // 792 pt
  const TW = PW - ML - MR; // ancho útil = 500 pt

  let y = MT;

  // ── Watermark ───────────────────────────────────────────────────────────────
  const drawWatermark = () => dibujarMarcaDeAgua(doc, { opacidad: 0.05, ancho: 280 });

  // ── Helpers de dibujo ───────────────────────────────────────────────────────

  /** Escribe un par LABEL + valor en la misma línea */
  const fieldLine = (label: string, value: string, indent = ML): number => {
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor(C.GRIS_TXT)
      .text(label, indent, y, { continued: true });
    doc.font('Helvetica').fillColor(C.NEGRO).text(`  ${value}`);
    y = doc.y + 4;
    return y;
  };

  /** Línea en blanco para rellenar a mano */
  const blankLine = (label: string, indent = ML, lineLen = LINE): number => {
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor(C.GRIS_TXT)
      .text(label, indent, y, { continued: true });
    doc.font('Helvetica').fillColor(C.NEGRO).text(`  ${lineLen}`);
    y = doc.y + 5;
    return y;
  };

  /** Encabezado de sección */
  const sectionHeader = (title: string): void => {
    y += 10;
    doc
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .fillColor(C.NEGRO)
      .text(title, ML, y);
    y = doc.y + 3;
  };

  /** Salto de página si no queda espacio */
  const checkPage = (needed = 60): void => {
    if (y + needed > PH - 50) {
      doc.addPage();
      drawWatermark();
      y = MT;
    }
  };

  // ════════════════════════════════════════════════════════════════════════════
  // PÁGINA 1
  // ════════════════════════════════════════════════════════════════════════════
  drawWatermark();

  // ── Checkbox + Título ────────────────────────────────────────────────────────
  const titulo =
    data.tipo === 'CONTADO'
      ? 'FACTURA DE VENTA DE CONTADO – CRÉDITOS DEL SUR'
      : 'CONTRATO DE CRÉDITO A PLAZO – CRÉDITOS DEL SUR';

  // Logo corporativo pequeño, a la izquierda del título
  const rutaLogo = rutaDelLogoCorporativo();
  if (rutaLogo) {
    try {
      doc.image(rutaLogo, ML, y - 2, { width: 26 });
    } catch {
      // El logo es decorativo: si no se puede dibujar, el contrato sale igual.
    }
  }

  doc
    .font('Helvetica-Bold')
    .fontSize(12)
    .fillColor(C.NEGRO)
    .text(titulo, ML, y, { width: TW, align: 'center' });
  y = doc.y + 8;

  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor(C.AZUL_DARK)
    .text(`N° ${data.numeroPrestamo || LINE}`, ML, y, {
      width: TW,
      align: 'center',
    });
  y = doc.y + 10;

  // ── Párrafo introductorio ────────────────────────────────────────────────────
  const esCredito = data.tipo !== 'CONTADO';
  const introText = esCredito
    ? `CRÉDITOS DEL SUR, identificada con NIT No. 1077475327-2, en adelante EL ACREEDOR, ` +
      `y el/la señor(a) ${data.clienteNombre || LINE}, mayor de edad, ` +
      `identificado(a) con cédula de ciudadanía No. ${data.clienteCedula || LINE}, en adelante ` +
      `EL CLIENTE, celebran el presente contrato de crédito a plazo, el cual se regirá por las ` +
      `siguientes cláusulas:`
    : `CRÉDITOS DEL SUR, identificada con NIT No. 1077475327-2, vende de contado a ` +
      `${data.clienteNombre || LINE}, identificado(a) con cédula No. ${data.clienteCedula || LINE}, ` +
      `el artículo descrito a continuación.`;

  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(introText, ML, y, { width: TW, align: 'justify' });
  y = doc.y + 12;

  // ── PRIMERA: OBJETO ──────────────────────────────────────────────────────────
  sectionHeader('PRIMERA – OBJETO DEL CONTRATO:');
  if (esCredito) {
    doc
      .font('Helvetica')
      .fontSize(10.5)
      .fillColor(C.NEGRO)
      .text(
        'El ACREEDOR otorga a EL CLIENTE un crédito para la adquisición del siguiente artículo:',
        ML,
        y,
        { width: TW },
      );
    y = doc.y + 8;
  }

  doc
    .font('Helvetica-Bold')
    .fontSize(10.5)
    .fillColor(C.GRIS_TXT)
    .text('Artículo o producto:', ML, y);
  y = doc.y + 2;
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(nombreDeArticuloConCantidad(data), ML, y, { width: TW });
  y = doc.y + 8;

  if (data.marca || data.modelo) {
    fieldLine(
      'Marca / Modelo:',
      `${data.marca || '—'} / ${data.modelo || '—'}`,
    );
  }

  fieldLine(
    'Valor total del artículo:',
    data.precioVentaPactado ? `${fmtCOP(data.precioVentaPactado)}` : LINE,
  );
  fieldLine(
    'Abono inicial:',
    data.abonoInicial != null ? `${fmtCOP(data.abonoInicial)}` : LINE,
  );
  fieldLine(
    'Saldo a financiar:',
    data.montoFinanciado ? `${fmtCOP(data.montoFinanciado)}` : LINE,
  );

  // ── SEGUNDA: FORMA DE PAGO ──────────────────────────────────────────────────
  sectionHeader('SEGUNDA – FORMA DE PAGO:');
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'EL CLIENTE se compromete a pagar el saldo restante en cuotas acordadas de forma ' +
        '(diaria / semanal / quincenal / mensual), según se haya pactado entre las partes, a través de ' +
        'efectivo o transferencia bancaria.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 10;

  // Fila: Número de cuotas + checkboxes frecuencia
  const freqMap = { DIARIO: 0, SEMANAL: 1, QUINCENAL: 2, MENSUAL: 3 };
  const freqIdx = data.frecuencia ? freqMap[data.frecuencia] : -1;
  const freqs = ['Diaria', 'Semanal', 'Quincenal', 'Mensual'];

  doc
    .font('Helvetica-Bold')
    .fontSize(10.5)
    .fillColor(C.GRIS_TXT)
    .text('Número de cuotas:', ML, y, { continued: true });
  doc
    .font('Helvetica')
    .fillColor(C.NEGRO)
    .text(`  ${data.numeroCuotas ?? '______'}`);

  y = doc.y + 6;

  let fxCheck = ML;
  freqs.forEach((f, i) => {
    doc.rect(fxCheck, y + 1, 9, 9).stroke(C.NEGRO);
    if (i === freqIdx) {
      doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .fillColor(C.NEGRO)
        .text('X', fxCheck + 1.5, y + 1);
    }
    doc
      .font('Helvetica')
      .fontSize(10.5)
      .fillColor(C.NEGRO)
      .text(`  ${f}`, fxCheck + 12, y);
    fxCheck += 90;
  });
  y = doc.y + 10;

  blankLine(
    'Valor de cada cuota:',
    ML,
    data.valorCuota ? `${fmtCOP(data.valorCuota)}` : LINE,
  );
  blankLine(
    'Fecha de inicio de pago:',
    ML,
    data.fechaPrimerPago || '_'.repeat(28),
  );

  // ── TERCERA: INTERESES POR MORA ──────────────────────────────────────────────
  checkPage(80);
  sectionHeader('TERCERA – INTERESES POR MORA:');
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'En caso de retraso en el pago de una o más cuotas, se aplicará un interés por mora ' +
        'sobre el saldo pendiente. El valor del interés será definido por EL ACREEDOR en el ' +
        'momento del incumplimiento, de acuerdo con las condiciones vigentes.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 4;

  // ── CUARTA: INCUMPLIMIENTO Y DECOMISO ────────────────────────────────────────
  checkPage(80);
  sectionHeader('CUARTA – INCUMPLIMIENTO Y DECOMISO:');
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'Si EL CLIENTE incurre en un retraso superior a 30 días, EL ACREEDOR podrá proceder ' +
        'al decomiso inmediato del artículo financiado, sin necesidad de autorización judicial.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 6;
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'Para recuperar el artículo, EL CLIENTE deberá pagar la totalidad del valor del mismo, ' +
        'sin excepción.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 4;

  // ── QUINTA: ENTREGA Y DOMICILIO ──────────────────────────────────────────────
  checkPage(80);
  sectionHeader('QUINTA – ENTREGA Y DOMICILIO:');
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'La entrega del artículo objeto de este contrato se hará únicamente sí el producto ' +
        'estará ubicado en la ciudad de Quibdó.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 6;
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'Previamente a la aprobación del crédito, EL ACREEDOR verificará la información ' +
        'suministrada mediante visita domiciliaria.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 4;

  // ── SEXTA: DATOS DEL CLIENTE ─────────────────────────────────────────────────
  checkPage(120);
  sectionHeader('SEXTA – DATOS DEL CLIENTE:');

  const bullets: Array<[string, string]> = [
    ['Nombre completo:', data.clienteNombre || LINE],
    ['Número de cédula:', data.clienteCedula || LINE],
    ['Teléfono:', data.clienteTelefono || LINE],
    ['Dirección de residencia:', data.clienteDireccion || LINE],
    [
      'Referencia personal 1 (nombre y teléfono):',
      data.referencia1 || '_'.repeat(26),
    ],
    [
      'Referencia personal 2 (nombre y teléfono):',
      data.referencia2 || '_'.repeat(26),
    ],
  ];

  bullets.forEach(([label, val]) => {
    checkPage(20);
    const bullet = '•';
    doc
      .font('Helvetica')
      .fontSize(10.5)
      .fillColor(C.NEGRO)
      .text(bullet, ML, y, { continued: true });
    doc
      .font('Helvetica-Bold')
      .fillColor(C.GRIS_TXT)
      .text(`  ${label}`, { continued: true });
    doc.font('Helvetica').fillColor(C.NEGRO).text(`  ${val}`);
    y = doc.y + 2;
  });
  y += 4;

  // ── SÉPTIMA: COBRANZA ────────────────────────────────────────────────────────
  checkPage(70);
  sectionHeader('SÉPTIMA – COBRANZA:');
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'EL CLIENTE será asignado a un cobrador encargado, quien se comunicará periódicamente ' +
        'para hacer seguimiento y recaudo de los pagos. El nombre del cobrador será informado ' +
        'al momento de aprobación del crédito.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 4;

  // ── OCTAVA: ACEPTACIÓN ───────────────────────────────────────────────────────
  checkPage(60);
  sectionHeader('OCTAVA – ACEPTACIÓN:');
  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text(
      'Ambas partes declaran haber leído, entendido y aceptado cada una de las cláusulas ' +
        'de este contrato, firmando en constancia.',
      ML,
      y,
      { width: TW, align: 'justify' },
    );
  y = doc.y + 4;

  // ── TABLA DE CUOTAS - ELIMINADA POR SOLICITUD ──────────────────────────────
  // (Lógica de tabla de amortización removida para simplificar el documento)

  // ── LUGAR Y FECHA DE FIRMA ───────────────────────────────────────────────────
  checkPage(160);
  y += 18;
  const lugarFechaText = `${CONTRATO_EMPRESA.ciudad}, ${data.fechaContrato || formatBogotaFecha(new Date())}`;
  doc
    .font('Helvetica-Bold')
    .fontSize(10.5)
    .fillColor(C.GRIS_TXT)
    .text('LUGAR Y FECHA DE FIRMA:', ML, y, { continued: true });
  doc.font('Helvetica').fillColor(C.NEGRO).text(`  ${lugarFechaText}`);
  y = doc.y + 24;

  // ── FIRMAS ───────────────────────────────────────────────────────────────────
  const COL1 = ML;
  const COL2 = ML + TW / 2 + 10;
  const CW = TW / 2 - 16;

  // FIRMA DEL CLIENTE
  doc
    .font('Helvetica-Bold')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text('FIRMA DEL CLIENTE', COL1, y);
  doc.font('Helvetica').fontSize(10.5).fillColor(C.NEGRO);
  let yF = doc.y + 4;
  doc.text(`Nombre:  ${data.clienteNombre || '_'.repeat(30)}`, COL1, yF);
  yF = doc.y + 4;
  doc.text(`C.C. No.:  ${data.clienteCedula || '_'.repeat(28)}`, COL1, yF);
  yF = doc.y + 14;
  doc.text(`Firma:  ${'_'.repeat(30)}`, COL1, yF);

  // FIRMA DEL ACREEDOR
  const yFirmas = y;
  doc
    .font('Helvetica-Bold')
    .fontSize(10.5)
    .fillColor(C.NEGRO)
    .text('FIRMA DEL ACREEDOR (CRÉDITOS DEL SUR)', COL2, yFirmas, {
      width: CW,
    });
  doc.font('Helvetica').fontSize(10.5).fillColor(C.NEGRO);
  let yF2 = doc.y + 4;
  doc.text(`Representante:  ${REPRESENTANTE_ACREEDOR}`, COL2, yF2, {
    width: CW,
  });
  yF2 = doc.y + 14;
  doc.text(`Firma:  ${'_'.repeat(30)}`, COL2, yF2, { width: CW });

  // ── Footer ───────────────────────────────────────────────────────────────────
  const drawFooter = () => {
    doc
      .fontSize(7)
      .font('Helvetica')
      .fillColor(C.GRIS_MED)
      .text(
        `Créditos del Sur  •  NIT 1077475327-2  •  ${CONTRATO_EMPRESA.ciudad}  •  ` +
          `Contrato N° ${data.numeroPrestamo}  •  Generado: ${formatBogotaFechaHora(new Date())}`,
        0,
        PH - 28,
        { align: 'center', width: PW },
      );
  };

  drawFooter();

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.on('error', reject);
    doc.end();
  });

  return {
    data: buffer,
    contentType: 'application/pdf',
    filename: `contrato-${data.numeroPrestamo}-${data.clienteCedula || 'sin-cedula'}.pdf`,
  };
}

// ─── Constantes exportadas (para el servicio) ─────────────────────────────────

export const CONTRATO_PDF_CONFIG = {
  layout: 'portrait' as const,
  size: 'LETTER' as const,
  margin: 56,
};

export const AMORTIZACION_COLUMNS = [
  { label: 'N°', width: 38 },
  { label: 'Fecha Venc.', width: 88 },
  { label: 'Capital', width: 82 },
  { label: 'Interés', width: 82 },
  { label: 'Cuota', width: 82 },
  { label: 'Saldo', width: 88 },
];
