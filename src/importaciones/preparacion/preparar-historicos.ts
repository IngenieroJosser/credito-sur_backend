import {
  esMarcadorDeCedula,
  esReferenciaHistoricaCliente,
} from '../cedula-provisional';
import { diasEntreCuotas } from '../../common/frecuencia-comercial';
import { codigoNumerico } from '../referencia-articulo';
import { esCodigoArticuloHistorico } from '../parsers/control-historico-xlsx';
import {
  calcularInteresTotal,
  derivarCantidadCuotas,
  derivarPlazoMeses,
  mapTipoAmortizacionExcel,
} from '../interes-credito';
import { claveNombre, limpiarNombre, limpiarTelefono } from '../normalizacion';
import {
  leerFecha,
  leerNumero,
  leerTexto,
  leerTextoNormalizado,
} from '../parsers/cell-value.util';
import {
  FRECUENCIAS_HISTORICAS,
  leerDecisiones,
  type CampoDecision,
  type DecisionFila,
  type DecisionesHistoricas,
} from './decisiones-historicas';
import { huellaDecisiones, VERSION_PREPARACION } from './version-preparacion';
import { ErrorDeValidacionHistorica } from './error-validacion-historica';
import {
  leerFuentes,
  type FilaOrigen,
  type FuenteHistorica,
  type Valor,
} from './fuentes-historicas';

type Procedencia =
  | 'ORIGINAL'
  | 'NORMALIZADO'
  | 'GENERADO'
  | 'DEDUCIDO'
  | 'ESTIMADO'
  | 'DESCONOCIDO';
type Verificacion = 'SIN_VERIFICAR' | 'PROPUESTO' | 'APROBADO';
type Estado = 'PARA_VALIDAR' | 'REVISAR' | 'CONSOLIDADO';

export interface CambioHistorico {
  campo: string;
  original: Valor;
  propuesta: Valor;
  definitivo: Valor;
  procedencia: Procedencia;
  verificacion: Verificacion;
  metodo: string;
  evidencia?: string;
}

export interface ExcepcionHistorica {
  campo: string;
  motivo: string;
  sugerencia?: string;
}

export interface FilaPreparada extends FilaOrigen {
  valores: Record<string, Valor>;
  estado: Estado;
  cambios: CambioHistorico[];
  excepciones: ExcepcionHistorica[];
  vinculadaA?: string;
}

function problema(
  fila: FilaPreparada,
  campo: string,
  motivo: string,
  sugerencia?: string,
) {
  fila.excepciones.push({ campo, motivo, sugerencia });
}

function verificacionDe(evidencia: string | undefined, aplicar: boolean) {
  if (evidencia && aplicar) return 'APROBADO';
  return aplicar ? 'SIN_VERIFICAR' : 'PROPUESTO';
}

function registrar(
  fila: FilaPreparada,
  campo: string,
  valor: Valor,
  procedencia: Procedencia,
  metodo: string,
  evidencia?: string,
  aplicar = true,
) {
  if (aplicar) fila.valores[campo] = valor;
  fila.cambios.push({
    campo,
    original: fila.campos[campo] ?? null,
    propuesta: valor,
    definitivo: evidencia && aplicar ? valor : null,
    procedencia,
    verificacion: verificacionDe(evidencia, aplicar),
    metodo,
    evidencia,
  });
}

function agrupar<T>(filas: T[], clave: (fila: T) => string): Map<string, T[]> {
  const grupos = new Map<string, T[]>();
  for (const fila of filas) {
    const k = clave(fila);
    if (!k) continue;
    const grupo = grupos.get(k);
    if (grupo) grupo.push(fila);
    else grupos.set(k, [fila]);
  }
  return grupos;
}

function documento(v: Valor | undefined): string {
  const texto = leerTexto(v);
  return /^[\d.\s]+$/.test(texto) ? texto.replace(/[.\s]/g, '') : texto;
}

function importe(input: Valor | undefined): number | null {
  const n = leerNumero(input);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function fecha(input: Valor | undefined): string | null {
  return leerFecha(input)?.toISOString().slice(0, 10) ?? null;
}

function desplazamiento(
  fechaIso: string,
  frecuencia: string,
  signo: 1 | -1,
): string | null {
  const d = new Date(fechaIso + 'T00:00:00Z');
  if (frecuencia === 'MENSUAL') {
    const dia = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + signo);
    const ultimo = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
    ).getUTCDate();
    d.setUTCDate(Math.min(dia, ultimo));
  } else {
    // La quincena son 14 dias: `common/frecuencia-comercial.ts`.
    const dias = diasEntreCuotas(frecuencia);
    if (!dias) return null;
    d.setUTCDate(d.getUTCDate() + signo * dias);
  }
  return d.toISOString().slice(0, 10);
}

function normalizarCampo(campo: string, raw: Valor | undefined): string | null {
  const texto = leerTexto(raw);
  if (campo === 'documento') return documento(raw) || null;
  if (campo === 'telefono') return limpiarTelefono(texto);
  if (campo === 'nombres' || campo === 'apellidos') return limpiarNombre(texto);
  return campo.startsWith('codigo') ? texto.toUpperCase() : texto;
}

function copiarCamposNormalizados(fila: FilaPreparada) {
  const clavesTexto = [
    'documento',
    'codigo',
    'codigo_articulo',
    'nombres',
    'apellidos',
    'telefono',
    'direccion',
  ];
  for (const campo of clavesTexto) {
    const raw = fila.campos[campo];
    if (raw == null || leerTexto(raw) === '') continue;
    const normalizado = normalizarCampo(campo, raw);
    if (normalizado !== raw)
      registrar(
        fila,
        campo,
        normalizado || null,
        'NORMALIZADO',
        'Formato de captura',
      );
  }
}

type BuscarDecision = (
  fila: FilaPreparada,
  campo: CampoDecision,
) => DecisionFila | undefined;

function validarClienteBase(c: FilaPreparada) {
  if (!leerTexto(c.valores.nombres))
    problema(c, 'nombres', 'No se conoce el nombre.');
  const doc = documento(c.valores.documento);
  if (!doc || esMarcadorDeCedula(doc) || esReferenciaHistoricaCliente(doc)) {
    registrar(
      c,
      'identidad_tecnica',
      c.referencia,
      'GENERADO',
      'Referencia estable de archivo y fila; no es cédula',
    );
  } else if (!/^\d{6,10}$/.test(doc)) {
    problema(c, 'documento', 'El documento no tiene un formato reconocido.');
  }
  for (const campo of [
    'documento',
    'apellidos',
    'telefono',
    'direccion',
    'ruta',
  ]) {
    if (!leerTexto(c.valores[campo]))
      registrar(c, campo, null, 'DESCONOCIDO', 'Sin dato en la fuente');
  }
}

function aplicarConsolidaciones(
  clientes: FilaPreparada[],
  porReferencia: Map<string, FilaPreparada>,
  consolidados: Map<string, string>,
  decision: BuscarDecision,
) {
  for (const c of clientes) {
    const d = decision(c, 'consolidar_cliente');
    if (!d) continue;
    const destino = porReferencia.get(String(d.valor));
    if (!destino || destino === c || decision(destino, 'consolidar_cliente')) {
      throw new ErrorDeValidacionHistorica(
        'Una consolidación apunta a sí misma, a otra consolidación o a una referencia inexistente.',
      );
    }
    consolidados.set(c.referencia, destino.referencia);
    c.vinculadaA = destino.referencia;
    registrar(
      c,
      'cliente_ref',
      destino.referencia,
      'DEDUCIDO',
      'Consolidación aprobada',
      d.evidencia,
    );
  }
}

function complementarRegistrosConsolidados(
  c: FilaPreparada,
  origenes: FilaPreparada[],
) {
  for (const campo of [
    'nombres',
    'apellidos',
    'telefono',
    'direccion',
    'ruta',
    'correo',
  ]) {
    const opciones = [
      ...new Set(
        origenes
          .map((fila) => leerTexto(fila.valores[campo]))
          .filter(Boolean),
      ),
    ];
    const actual = leerTexto(c.valores[campo]);
    if (opciones.length === 1 && !actual) {
      const filaOrigen = origenes.find(
        (fila) => leerTexto(fila.valores[campo]) === opciones[0],
      );
      registrar(
        c,
        campo,
        opciones[0],
        'DEDUCIDO',
        'Complemento de registro consolidado: ' + filaOrigen?.referencia,
      );
    } else if (opciones.some((opcion) => opcion !== actual)) {
      problema(
        c,
        campo,
        'Los registros consolidados difieren. Se mantiene el valor original del registro principal.',
      );
    }
  }
}

function evaluarDocumentoRepetido(
  c: FilaPreparada,
  grupos: Map<string, FilaPreparada[]>,
  doc: string,
  decision: BuscarDecision,
) {
  const misma = (grupos.get(doc) ?? []).filter((fila) => !fila.vinculadaA);
  const distintos =
    misma.length > 1 &&
    esMarcadorDeCedula(doc) &&
    misma.every(
      (fila) => decision(fila, 'identidad_distinta')?.valor === true,
    );
  if (misma.length <= 1) return;
  if (distintos) {
    registrar(
      c,
      'identidad_distinta',
      true,
      'DEDUCIDO',
      'Referencias provisionales de personas distintas',
      decision(c, 'identidad_distinta')?.evidencia,
    );
    return;
  }
  const conflictos = [
    'nombres',
    'apellidos',
    'telefono',
    'direccion',
  ].filter(
    (campo) =>
      new Set(
        misma
          .map((fila) => leerTextoNormalizado(fila.valores[campo]))
          .filter(Boolean),
      ).size > 1,
  );
  problema(
    c,
    'documento',
    conflictos.length
      ? 'Identificación repetida con conflicto en ' + conflictos.join(', ')
      : 'Identificación repetida; candidatos a consolidación.',
    misma.map((fila) => fila.referencia).join(', '),
  );
}

function evaluarHomonimos(
  c: FilaPreparada,
  nombres: Map<string, FilaPreparada[]>,
  doc: string,
  tieneReferenciaUnica: (fila: FilaPreparada) => boolean,
) {
  const clave = claveNombre(
    leerTexto(c.valores.nombres),
    leerTexto(c.valores.apellidos),
  );
  const posibles = (nombres.get(clave) ?? []).filter(
    (otra) =>
      otra !== c &&
      !otra.vinculadaA &&
      documento(otra.valores.documento) !== doc,
  );
  if (!posibles.length) return;
  const referencias = posibles.map((otra) => otra.referencia).join(', ');
  if (tieneReferenciaUnica(c) && posibles.every(tieneReferenciaUnica)) {
    registrar(
      c,
      'identidad_homonima',
      referencias,
      'DEDUCIDO',
      'Mismo nombre; se conservan las referencias explícitas y distintas.',
      undefined,
      false,
    );
  } else {
    problema(
      c,
      'identidad',
      'Mismo nombre normalizado sin referencias únicas suficientes.',
      referencias,
    );
  }
}

function resolverClientes(clientes: FilaPreparada[], decision: BuscarDecision) {
  const porReferencia = new Map(clientes.map((c) => [c.referencia, c]));
  const grupos = agrupar(clientes, (c) => documento(c.valores.documento));
  const nombres = agrupar(clientes, (c) =>
    claveNombre(leerTexto(c.valores.nombres), leerTexto(c.valores.apellidos)),
  );
  const consolidados = new Map<string, string>();
  const tieneReferenciaUnica = (fila: FilaPreparada) => {
    const doc = documento(fila.valores.documento);
    const propia =
      /^\d{6,10}$/.test(doc) ||
      (esReferenciaHistoricaCliente(doc) &&
        doc === documento(fila.campos.cliente_tecnico));
    return (
      propia &&
      (grupos.get(doc)?.filter((c) => !c.vinculadaA).length ?? 0) === 1
    );
  };

  for (const c of clientes) validarClienteBase(c);
  aplicarConsolidaciones(clientes, porReferencia, consolidados, decision);

  const origenesPorDestino = agrupar(clientes, (c) => c.vinculadaA ?? '');
  for (const c of clientes) {
    if (c.vinculadaA) continue;
    const origenes = origenesPorDestino.get(c.referencia) ?? [];
    if (origenes.length) complementarRegistrosConsolidados(c, origenes);
    const doc = documento(c.valores.documento);
    evaluarDocumentoRepetido(c, grupos, doc, decision);
    evaluarHomonimos(c, nombres, doc, tieneReferenciaUnica);
  }

  function relacionar(fila: FilaPreparada) {
    const d = decision(fila, 'cliente_ref');
    const doc = documento(fila.valores.documento);
    const referencias = (grupos.get(doc) ?? []).map(
      (c) => consolidados.get(c.referencia) ?? c.referencia,
    );
    const candidatas = [...new Set(referencias)];
    let ref: string | null = null;
    if (d) ref = String(d.valor);
    else if (candidatas.length === 1) ref = candidatas[0];
    const c = ref ? porReferencia.get(ref) : undefined;
    if (d && (!c || c.vinculadaA))
      throw new ErrorDeValidacionHistorica(
        'Una relación de cliente aprobada no apunta a una fila principal.',
      );
    if (!c) {
      problema(
        fila,
        'cliente_ref',
        candidatas.length
          ? 'Hay más de un cliente candidato.'
          : 'No se encontró el cliente en la fuente.',
        candidatas.join(', ') || undefined,
      );
    } else if (
      c.excepciones.some(({ campo }) =>
        ['documento', 'identidad', 'nombres'].includes(campo),
      )
    ) {
      problema(
        fila,
        'cliente_ref',
        'El cliente candidato tiene un conflicto de identidad sin resolver.',
        c.referencia,
      );
    } else {
      registrar(
        fila,
        'cliente_ref',
        c.referencia,
        'DEDUCIDO',
        d
          ? 'Asignación aprobada'
          : 'Identificación única dentro de este archivo',
        d?.evidencia,
      );
    }
  }
  return relacionar;
}

function resolverArticulos(
  articulos: FilaPreparada[],
  decisiones: DecisionesHistoricas,
  decision: BuscarDecision,
) {
  const exactos = agrupar(articulos, (a) => leerTexto(a.valores.codigo));
  const normalizados = agrupar(articulos, (a) =>
    codigoNumerico(leerTexto(a.valores.codigo)),
  );
  const porReferencia = new Map(articulos.map((a) => [a.referencia, a]));

  for (const a of articulos) {
    const codigo = leerTexto(a.valores.codigo);
    if (!codigo || (exactos.get(codigo)?.length ?? 0) > 1)
      problema(a, 'codigo', 'Falta el código o el código está repetido.');
    const costo = leerNumero(a.valores.costo);
    if (costo === null || !Number.isFinite(costo) || costo < 0)
      problema(a, 'costo', 'Costo desconocido o inválido; no equivale a cero.');
    for (const n of [1, 2, 3]) {
      const precio = leerNumero(
        a.originales['Precio total opción ' + n] ??
          a.originales['Precio opción ' + n],
      );
      if (
        precio !== null &&
        Number.isFinite(precio) &&
        importe(a.valores['meses_' + n]) === null
      ) {
        problema(a, 'meses_' + n, 'Se informó un precio pero no el plazo.');
      }
    }
  }

  return (fila: FilaPreparada) => {
    const d = decision(fila, 'articulo_ref');
    const codigo = leerTexto(fila.valores.codigo_articulo);
    const historica =
      'ART-HIST-' + fila.referencia.slice('CREDITO_ARTICULO-'.length);
    if (
      esCodigoArticuloHistorico(
        leerTexto(fila.campos.referencia_historica_articulo),
      ) &&
      fila.campos.referencia_historica_articulo === codigo &&
      !d &&
      !rechazada(fila, decisiones, 'articulo_ref')
    ) {
      registrar(
        fila,
        'referencia_articulo_historico',
        codigo,
        'GENERADO',
        'Referencia de historial, sin existencias comerciales',
      );
      registrar(
        fila,
        'articulo_ref',
        codigo,
        'GENERADO',
        'Referencia del expediente histórico',
      );
      return;
    }
    if (!codigo)
      registrar(
        fila,
        'referencia_articulo_historico',
        historica,
        'GENERADO',
        'Referencia de historial: no es producto de inventario',
      );
    if (d?.valor === historica && !codigo) {
      registrar(
        fila,
        'articulo_ref',
        historica,
        'GENERADO',
        'Artículo histórico aprobado, sin alta de inventario',
        d.evidencia,
      );
      return;
    }
    if (d) {
      const a = porReferencia.get(String(d.valor));
      if (!a)
        throw new ErrorDeValidacionHistorica('Una decisión de artículo no corresponde a la fuente.');
      registrar(
        fila,
        'articulo_ref',
        a.referencia,
        'DEDUCIDO',
        'Asociación aprobada',
        d.evidencia,
      );
      return;
    }
    const coincidencias = exactos.get(codigo) ?? [];
    if (coincidencias.length === 1) {
      registrar(
        fila,
        'articulo_ref',
        coincidencias[0].referencia,
        'DEDUCIDO',
        'Código exacto y único',
      );
      return;
    }
    const candidatas = normalizados.get(codigoNumerico(codigo)) ?? [];
    if (
      !coincidencias.length &&
      candidatas.length === 1 &&
      decisiones.reglas.cerosIniciales &&
      !rechazada(fila, decisiones, 'articulo_ref')
    ) {
      registrar(
        fila,
        'articulo_ref',
        candidatas[0].referencia,
        'DEDUCIDO',
        'Equivalencia por ceros iniciales',
        decisiones.reglas.cerosIniciales.evidencia,
      );
      return;
    }
    if (candidatas.length === 1 && !coincidencias.length) {
      registrar(
        fila,
        'articulo_ref',
        candidatas[0].referencia,
        'DEDUCIDO',
        'Candidato único por ceros iniciales',
        undefined,
        false,
      );
    }
    problema(
      fila,
      'articulo_ref',
      !codigo
        ? 'El crédito no trae código de artículo.'
        : 'No hay una asociación exacta y única aprobada.',
      candidatas.map((a) => a.referencia).join(', ') ||
        (!codigo ? historica : undefined),
    );
  };
}

const CAMPOS_FECHA = [
  'fecha_credito',
  'primer_cobro',
  'ultimo_pago',
  'saldo_corte',
] as const;

function normalizarFechaCampo(fila: FilaPreparada, campo: string) {
  const raw = fila.valores[campo];
  const iso = fecha(raw);
  if (raw != null && leerTexto(raw) !== '' && !iso)
    problema(fila, campo, 'Fecha inválida: consulte la fuente.');
  else if (iso && iso !== raw)
    registrar(
      fila,
      campo,
      iso,
      'NORMALIZADO',
      'Fecha en formato año-mes-día',
    );
}

function validarFechaCorte(
  fila: FilaPreparada,
  credito: string | null,
  ultimo: string | null,
  corte: string | null,
) {
  if (corte && ((credito && corte < credito) || (ultimo && corte < ultimo))) {
    problema(
      fila,
      'saldo_corte',
      'La fecha de corte es anterior al crédito o al último pago informado.',
    );
  }
}

function evaluarOrdenFechas(
  fila: FilaPreparada,
  credito: string | null,
  primer: string | null,
  ultimo: string | null,
) {
  const desorden = Boolean(credito && primer && primer < credito);
  if (desorden)
    problema(
      fila,
      'primer_cobro',
      'El primer cobro antecede al crédito. No se corrige automáticamente.',
    );
  if (credito && ultimo && ultimo < credito)
    problema(fila, 'ultimo_pago', 'El último pago antecede al crédito.');
  return desorden;
}

function estimarFechaCredito(
  fila: FilaPreparada,
  credito: string | null,
  primer: string | null,
  frecuencia: string,
  desorden: boolean,
) {
  if (credito && !desorden) return;
  const candidato = primer && desplazamiento(primer, frecuencia, -1);
  if (candidato)
    registrar(
      fila,
      'fecha_credito',
      candidato,
      'ESTIMADO',
      'Si el primer vencimiento ocurrió un período después del crédito',
      undefined,
      false,
    );
  if (!credito)
    problema(fila, 'fecha_credito', 'No se conoce la fecha del crédito.');
}

function estimarPrimerCobro(
  fila: FilaPreparada,
  credito: string | null,
  primer: string | null,
  frecuencia: string,
  desorden: boolean,
) {
  if (primer && !desorden) return;
  const candidato = credito && desplazamiento(credito, frecuencia, 1);
  if (candidato)
    registrar(
      fila,
      'primer_cobro',
      candidato,
      'ESTIMADO',
      'Si se pactó el primer cobro un período después de otorgar el crédito',
      undefined,
      false,
    );
  if (!primer)
    problema(
      fila,
      'primer_cobro',
      'No se conoce el primer cobro. La estimación no habilita cobranza.',
    );
}

function revisarFechas(fila: FilaPreparada) {
  for (const campo of CAMPOS_FECHA) normalizarFechaCampo(fila, campo);
  const credito = fecha(fila.valores.fecha_credito);
  const primer = fecha(fila.valores.primer_cobro);
  const ultimo = fecha(fila.valores.ultimo_pago);
  const corte = fecha(fila.valores.saldo_corte);
  validarFechaCorte(fila, credito, ultimo, corte);
  const frecuencia = leerTextoNormalizado(fila.valores.frecuencia);
  const desorden = evaluarOrdenFechas(fila, credito, primer, ultimo);
  estimarFechaCredito(fila, credito, primer, frecuencia, desorden);
  estimarPrimerCobro(fila, credito, primer, frecuencia, desorden);
}

/** Valores de trabajo de la conciliación de una fila (mutables por fase). */
interface EstadoConciliacion {
  art: boolean;
  monto: number | null;
  financiado: number | null;
  inicial: number | null;
  abonado: number | null;
  precio: number | null;
  informado: number | null;
  frecuencia: string;
  cuotas: number | null;
  total: number | null;
  saldo: number | null;
}

type Decision = ReturnType<BuscarDecision>;

function leerBaseConciliacion(fila: FilaPreparada): EstadoConciliacion {
  return {
    art: fila.tipo === 'CREDITO_ARTICULO',
    monto: importe(fila.valores.monto),
    financiado: importe(fila.valores.financiado),
    inicial: importe(fila.valores.inicial),
    abonado: importe(fila.valores.abonado),
    precio: importe(fila.valores.precio_pactado),
    informado: importe(fila.valores.saldo_informado),
    frecuencia: leerTextoNormalizado(fila.valores.frecuencia),
    cuotas: importe(fila.valores.cuotas),
    total: null,
    saldo: null,
  };
}

function validarBaseConciliacion(fila: FilaPreparada, e: EstadoConciliacion) {
  if (leerTextoNormalizado(fila.valores.carga) !== 'HISTORICA') {
    problema(
      fila,
      'carga',
      'La fila no está identificada como carga histórica.',
    );
  }
  if (!['DIARIO', 'SEMANAL', 'QUINCENAL', 'MENSUAL'].includes(e.frecuencia)) {
    problema(fila, 'frecuencia', 'No se conoce una frecuencia de pago válida.');
  }
}

function deducirCuotasDesdePlazo(
  fila: FilaPreparada,
  e: EstadoConciliacion,
  decisiones: DecisionesHistoricas,
) {
  const plazo = leerNumero(fila.valores.plazo);
  if (plazo === null || !Number.isFinite(plazo) || plazo <= 0)
    problema(fila, 'plazo', 'No se conoce el plazo pactado.');
  if (e.cuotas || plazo === null || !Number.isFinite(plazo) || plazo <= 0) return;
  const derivadas = derivarCantidadCuotas(plazo, e.frecuencia);
  const frecuenciaReconocida = FRECUENCIAS_HISTORICAS.find(
    (f) => f === e.frecuencia,
  );
  const reglaCuotas =
    (frecuenciaReconocida &&
      decisiones.reglas.cuotasPorFrecuenciaIndividual?.[
        frecuenciaReconocida
      ]) ??
    decisiones.reglas.cuotasPorFrecuencia;
  fila.valores.cuotas_sugeridas = derivadas > 0 ? derivadas : null;
  if (
    derivadas > 0 &&
    reglaCuotas &&
    !rechazada(fila, decisiones, 'cuotas')
  ) {
    e.cuotas = derivadas;
    registrar(
      fila,
      'cuotas',
      derivadas,
      'DEDUCIDO',
      'Equivalencia de plazo y frecuencia aprobada para el lote',
      reglaCuotas.evidencia,
    );
  } else {
    if (derivadas > 0)
      registrar(
        fila,
        'cuotas',
        derivadas,
        'ESTIMADO',
        'Equivalencia de plazo y frecuencia del sistema, por confirmar',
        undefined,
        false,
      );
    problema(
      fila,
      'cuotas',
      'Verifique que la cantidad estimada corresponda al contrato histórico.',
    );
  }
}

function deducirFinanciadoArticulo(
  fila: FilaPreparada,
  e: EstadoConciliacion,
  decisiones: DecisionesHistoricas,
  decision: BuscarDecision,
) {
  const regla =
    decision(fila, 'interpretacion_monto') ??
    (rechazada(fila, decisiones, 'interpretacion_monto')
      ? undefined
      : decisiones.reglas.montoArticulo);
  if (e.monto !== null) {
    fila.valores.escenario_monto_financiado = e.monto;
    fila.valores.escenario_monto_precio =
      e.inicial !== null && e.monto > e.inicial ? e.monto - e.inicial : null;
  }
  if (
    e.financiado === null &&
    e.precio !== null &&
    e.inicial !== null &&
    e.precio > e.inicial
  ) {
    e.financiado = e.precio - e.inicial;
    registrar(
      fila,
      'financiado',
      e.financiado,
      'DEDUCIDO',
      'Precio total pactado menos inicial',
    );
  } else if (e.financiado === null && e.monto !== null && e.inicial === 0) {
    e.financiado = e.monto;
    registrar(
      fila,
      'financiado',
      e.financiado,
      'DEDUCIDO',
      'Con inicial confirmada en cero, precio y financiado coinciden',
    );
  } else if (
    e.financiado === null &&
    e.monto !== null &&
    regla &&
    (regla.valor === 'FINANCIADO' || e.inicial !== null)
  ) {
    e.financiado =
      regla.valor === 'FINANCIADO' ? e.monto : e.monto - (e.inicial ?? 0);
    registrar(
      fila,
      'financiado',
      e.financiado,
      'DEDUCIDO',
      'Interpretación aprobada de Monto: ' + regla.valor,
      regla.evidencia,
    );
  }
}

function deducirInicialArticulo(
  fila: FilaPreparada,
  e: EstadoConciliacion,
) {
  if (
    e.inicial === null &&
    e.precio !== null &&
    e.financiado !== null &&
    e.precio >= e.financiado
  ) {
    e.inicial = e.precio - e.financiado;
    registrar(
      fila,
      'inicial',
      e.inicial,
      'DEDUCIDO',
      'Precio pactado menos total financiado',
    );
  }
  if (
    e.precio !== null &&
    e.inicial !== null &&
    e.financiado !== null &&
    e.precio !== e.inicial + e.financiado
  ) {
    problema(
      fila,
      'financiado',
      'El precio pactado no concilia con inicial más financiado.',
    );
  }
  if (e.inicial === null) {
    registrar(
      fila,
      'inicial',
      null,
      'DESCONOCIDO',
      'Sin precio y financiado independientes',
    );
    problema(
      fila,
      'inicial',
      'No se puede reconstruir la inicial con los datos conocidos.',
    );
  }
  if (e.financiado === null || e.financiado <= 0)
    problema(
      fila,
      'financiado',
      'No se conoce el monto financiado. Compare ambos escenarios si la plantilla solo trae Monto.',
    );
}

function conciliarCamposArticulo(
  fila: FilaPreparada,
  e: EstadoConciliacion,
  decisiones: DecisionesHistoricas,
  decision: BuscarDecision,
) {
  // Un encabezado antiguo no certifica que la inicial ya se descontó.
  // Se conserva el dato de origen y una aprobación por fila sí lo puede fijar.
  if (e.precio === null && e.inicial !== null && e.inicial > 0 &&
      e.financiado !== null && !decision(fila, 'financiado')) {
    e.monto ??= e.financiado;
    e.financiado = null;
  }
  deducirCuotasDesdePlazo(fila, e, decisiones);
  deducirFinanciadoArticulo(fila, e, decisiones, decision);
  deducirInicialArticulo(fila, e);
}

function calcularTotalObligacion(fila: FilaPreparada, e: EstadoConciliacion) {
  const principal = e.art ? e.financiado : e.monto;
  if (e.art && principal !== null && principal > 0) {
    e.total = principal;
    return;
  }
  if (e.art) return;
  const metodo = mapTipoAmortizacionExcel(fila.valores.interes);
  const tasa = leerNumero(fila.valores.tasa);
  const plazo = e.cuotas ? derivarPlazoMeses(e.cuotas, e.frecuencia) : 0;
  if (
    principal &&
    tasa !== null &&
    Number.isFinite(tasa) &&
    tasa >= 0 &&
    metodo &&
    plazo > 0
  ) {
    e.total = principal + calcularInteresTotal(metodo, principal, tasa, plazo);
  } else {
    problema(
      fila,
      'obligacion',
      'Capital, tasa, método o cuotas insuficientes para calcular la obligación.',
    );
  }
}

function deducirAbonadoConocido(
  fila: FilaPreparada,
  e: EstadoConciliacion,
  decision: BuscarDecision,
) {
  if (
    e.abonado === null &&
    e.total !== null &&
    e.informado !== null &&
    e.informado <= e.total
  ) {
    const d = decision(fila, 'sin_ajustes');
    const corte = fecha(fila.valores.saldo_corte);
    if (
      d &&
      corte &&
      !fila.excepciones.some((x) => x.campo === 'saldo_corte')
    ) {
      e.abonado = e.total - e.informado;
      registrar(
        fila,
        'abonado',
        e.abonado,
        'DEDUCIDO',
        'Obligación menos saldo al corte ' + corte + ', sin ajustes',
        d.evidencia,
      );
    } else {
      registrar(
        fila,
        'abonado',
        e.total - e.informado,
        'ESTIMADO',
        'Solo si el saldo coincide en fecha de corte y no hubo ajustes',
        undefined,
        false,
      );
    }
  }
  if (e.abonado === null) {
    registrar(
      fila,
      'abonado',
      null,
      'DESCONOCIDO',
      'Sin abono ni saldo independiente con corte y ajustes verificados',
    );
    problema(
      fila,
      'abonado',
      'El avance de cobro es desconocido; no se reemplaza por cero.',
    );
  }
}

function volcarEscenario(
  fila: FilaPreparada,
  e: EstadoConciliacion,
  escenario: 'precio' | 'financiado',
  esPrecio: boolean,
) {
  const contractual = importe(fila.valores['escenario_monto_' + escenario]);
  const categoria = 'escenario_' + escenario + '_';
  if (contractual === null) return;
  let precioPactado: Valor = null;
  if (esPrecio) precioPactado = e.monto;
  else if (e.inicial !== null) precioPactado = contractual + e.inicial;
  fila.valores[categoria + 'precio_pactado'] = precioPactado;
  fila.valores[categoria + 'total_contractual'] = contractual;
  fila.valores[categoria + 'valor_cuota'] = e.cuotas
    ? Math.floor(contractual / e.cuotas)
    : null;
  fila.valores[categoria + 'saldo_pendiente'] =
    e.abonado === null ? null : contractual - e.abonado;
  fila.valores[categoria + 'saldo_si_abono_incluye_inicial'] =
    e.abonado === null || e.inicial === null || e.abonado < e.inicial
      ? null
      : contractual - (e.abonado - e.inicial);
}

function volcarValoresDerivados(fila: FilaPreparada, e: EstadoConciliacion) {
  if (e.total !== null) fila.valores.total_calculado = e.total;
  fila.valores.cuotas_aplicadas = e.cuotas;
  if (e.art && e.cuotas && e.total !== null)
    fila.valores.valor_cuota_calculado = Math.floor(e.total / e.cuotas);
  if (e.art) {
    for (const [escenario, esPrecio] of [
      ['precio', true],
      ['financiado', false],
    ] as const) {
      volcarEscenario(fila, e, escenario, esPrecio);
    }
  }
}

function evaluarSaldoYConsistencia(
  fila: FilaPreparada,
  e: EstadoConciliacion,
) {
  e.saldo = e.total !== null && e.abonado !== null ? e.total - e.abonado : null;
  if (e.saldo !== null) {
    fila.valores.saldo_calculado = e.saldo;
    if (e.saldo < 0)
      problema(
        fila,
        'conciliacion',
        'El abono supera la obligación calculada; se conserva lo informado.',
      );
    if (e.informado !== null) {
      fila.valores.diferencia = e.saldo - e.informado;
      if (e.saldo !== e.informado)
        problema(
          fila,
          'conciliacion',
          'El saldo de cartera no coincide con el cálculo.',
        );
    }
  }
  const consistente =
    e.saldo !== null && e.saldo >= 0 && (e.informado === null || e.saldo === e.informado);
  let consistencia = 'DIFERENCIA';
  if (e.saldo === null) consistencia = 'NO_CALCULABLE';
  else if (consistente) consistencia = 'CONSISTENTE';
  fila.valores.consistencia_matematica = consistencia;
  return consistente;
}

function evaluarSaldoExcelNegativo(
  fila: FilaPreparada,
  condiciones: Decision,
  autorizacion: Decision,
  revisionIdentificada: boolean,
  consistente: boolean,
  saldo: number | null,
) {
  const saldoExcel = leerNumero(fila.campos.saldo_excel);
  if (saldoExcel === null || saldoExcel >= 0) return;
  if (
    condiciones &&
    autorizacion &&
    revisionIdentificada &&
    consistente &&
    autorizacion.valor === saldo
  ) {
    registrar(
      fila,
      'saldo_excel',
      saldoExcel,
      'ORIGINAL',
      'Diferencia de origen revisada sin alterar la evidencia',
      condiciones.evidencia,
      false,
    );
  } else {
    problema(
      fila,
      'conciliacion',
      'El cálculo guardado en el Excel de origen es negativo.',
    );
  }
}

function evaluarAutorizacionSaldo(
  fila: FilaPreparada,
  e: EstadoConciliacion,
  condiciones: Decision,
  autorizacion: Decision,
  revisionIdentificada: boolean,
  consistente: boolean,
) {
  if (!autorizacion) return;
  const corte = fecha(fila.valores.saldo_corte);
  const metodo = autorizacion.metodoVerificacion;
  if (
    !consistente ||
    !condiciones ||
    !revisionIdentificada ||
    !corte ||
    autorizacion.valor !== e.saldo ||
    !metodo ||
    (metodo === 'SALDO_CARTERA' && e.informado === null) ||
    fila.excepciones.length > 0
  ) {
    problema(
      fila,
      'autorizar_saldo',
      'Para autorizar se necesitan condiciones verificadas, fecha de corte, saldo coincidente y ninguna excepción pendiente.',
    );
  } else {
    registrar(
      fila,
      'saldo_autorizado',
      autorizacion.valor,
      'DEDUCIDO',
      metodo + ' al corte ' + corte,
      autorizacion.evidencia,
    );
    fila.valores.conciliacion = metodo;
  }
}

function conciliar(
  fila: FilaPreparada,
  decisiones: DecisionesHistoricas,
  decision: BuscarDecision,
) {
  const e = leerBaseConciliacion(fila);
  validarBaseConciliacion(fila, e);
  if (e.art) conciliarCamposArticulo(fila, e, decisiones, decision);
  calcularTotalObligacion(fila, e);
  deducirAbonadoConocido(fila, e, decision);
  volcarValoresDerivados(fila, e);
  const consistente = evaluarSaldoYConsistencia(fila, e);
  const condiciones = decision(fila, 'verificar_condiciones');
  const autorizacion = decision(fila, 'autorizar_saldo');
  const revisionIdentificada = Boolean(
    decisiones.responsable && decisiones.aprobadasEn,
  );
  fila.valores.condiciones_historicas =
    condiciones && revisionIdentificada ? 'VERIFICADAS' : 'SIN_VERIFICAR';
  fila.valores.conciliacion = 'NO_AUTORIZADA';
  evaluarSaldoExcelNegativo(
    fila, condiciones, autorizacion, revisionIdentificada, consistente, e.saldo,
  );
  evaluarAutorizacionSaldo(
    fila, e, condiciones, autorizacion, revisionIdentificada, consistente,
  );
}

function rechazada(
  fila: FilaPreparada,
  decisiones: DecisionesHistoricas,
  campo: string,
) {
  return (
    fila.excepciones.some((excepcion) => excepcion.campo === campo) &&
    decisiones.rechazos?.some(
      (rechazo) =>
        rechazo.referencia === fila.referencia && rechazo.campo === campo,
    )
  );
}

export async function prepararHistoricos(
  cartera: FuenteHistorica,
  inventario: FuenteHistorica,
  aprobaciones?: unknown,
) {
  return prepararFilasHistoricas(
    await leerFuentes(cartera, inventario),
    aprobaciones,
  );
}

const CAMPOS_DECISION_REFERENCIA = new Set([
  'consolidar_cliente',
  'identidad_distinta',
  'cliente_ref',
  'articulo_ref',
  'interpretacion_monto',
]);

function aplicarDecisionesAprobadas(
  decisionesFilas: DecisionFila[],
  porReferencia: Map<string, FilaPreparada>,
) {
  for (const d of decisionesFilas) {
    const fila = porReferencia.get(d.referencia);
    if (!fila)
      throw new ErrorDeValidacionHistorica(
        'Hay una decisión con una referencia de origen inexistente.',
      );
    const esCliente = ['consolidar_cliente', 'identidad_distinta'].includes(
      d.campo,
    );
    const esArticulo = [
      'articulo_ref',
      'interpretacion_monto',
      'precio_pactado',
      'financiado',
      'inicial',
    ].includes(d.campo);
    if (
      (esCliente && fila.tipo !== 'CLIENTE') ||
      (esArticulo && fila.tipo !== 'CREDITO_ARTICULO') ||
      (!esCliente &&
        !esArticulo &&
        !['DINERO', 'CREDITO_ARTICULO'].includes(fila.tipo))
    ) {
      throw new ErrorDeValidacionHistorica('Una decisión no corresponde al tipo de fila.');
    }
    if (!CAMPOS_DECISION_REFERENCIA.has(d.campo)) {
      registrar(
        fila,
        d.campo,
        d.valor,
        'ORIGINAL',
        'Dato aportado con evidencia',
        d.evidencia,
      );
    }
  }
}

function aplicarRechazos(
  rechazos: { referencia: string; campo: string; evidencia: string }[],
  porReferencia: Map<string, FilaPreparada>,
) {
  for (const rechazo of rechazos) {
    const fila = porReferencia.get(rechazo.referencia);
    if (!fila)
      throw new ErrorDeValidacionHistorica('Hay un rechazo con una referencia inexistente.');
    problema(
      fila,
      rechazo.campo,
      'Propuesta rechazada; no se aplica sin otra evidencia.',
    );
  }
}

function prepararFilaCredito(
  fila: FilaPreparada,
  relacionarCliente: (fila: FilaPreparada) => void,
  relacionarArticulo: (fila: FilaPreparada) => void,
  decisiones: DecisionesHistoricas,
  decision: BuscarDecision,
) {
  if (fila.tipo !== 'DINERO' && fila.tipo !== 'CREDITO_ARTICULO') return;
  relacionarCliente(fila);
  if (fila.tipo === 'CREDITO_ARTICULO') relacionarArticulo(fila);
  const corteLote = decisiones.reglas.fechaCorteCartera;
  if (
    corteLote &&
    !leerTexto(fila.valores.saldo_corte) &&
    !rechazada(fila, decisiones, 'saldo_corte')
  ) {
    registrar(
      fila,
      'saldo_corte',
      corteLote.valor,
      'ORIGINAL',
      'Fecha de corte común del expediente',
      corteLote.evidencia,
    );
  }
  revisarFechas(fila);
  conciliar(fila, decisiones, decision);
}

function estadoFinalFila(fila: FilaPreparada): Estado {
  if (fila.vinculadaA) return 'CONSOLIDADO';
  return fila.excepciones.length > 0 ? 'REVISAR' : 'PARA_VALIDAR';
}

export function prepararFilasHistoricas(
  origen: Awaited<ReturnType<typeof leerFuentes>>,
  aprobaciones?: unknown,
) {
  const decisiones = leerDecisiones(aprobaciones, {
    cartera: origen.fuentes.cartera.sha256,
    inventario: origen.fuentes.inventario.sha256,
  });
  const filas: FilaPreparada[] = origen.filas.map((fila) => ({
    ...fila,
    valores: { ...fila.campos },
    estado: 'PARA_VALIDAR',
    cambios: [],
    excepciones: [],
  }));
  const porReferencia = new Map(filas.map((fila) => [fila.referencia, fila]));
  const porDecision = new Map(
    decisiones.filas.map((d) => [d.referencia + '/' + d.campo, d]),
  );
  const decision: BuscarDecision = (fila, campo) =>
    porDecision.get(fila.referencia + '/' + campo);
  for (const fila of filas) copiarCamposNormalizados(fila);
  aplicarDecisionesAprobadas(decisiones.filas, porReferencia);
  aplicarRechazos(decisiones.rechazos ?? [], porReferencia);

  const relacionarCliente = resolverClientes(
    filas.filter((f) => f.tipo === 'CLIENTE'),
    decision,
  );
  const relacionarArticulo = resolverArticulos(
    filas.filter((f) => f.tipo === 'ARTICULO'),
    decisiones,
    decision,
  );
  for (const fila of filas) {
    prepararFilaCredito(
      fila,
      relacionarCliente,
      relacionarArticulo,
      decisiones,
      decision,
    );
    fila.estado = estadoFinalFila(fila);
  }

  return {
    version: VERSION_PREPARACION.esquema,
    versiones: VERSION_PREPARACION,
    huellaDecisiones: huellaDecisiones(decisiones),
    fuentes: origen.fuentes,
    decisiones,
    filas,
    ...(origen.modoIntegral && { modoIntegral: origen.modoIntegral }),
  };
}

export type PreparacionHistorica = Awaited<
  ReturnType<typeof prepararHistoricos>
>;
