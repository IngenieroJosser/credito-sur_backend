import { construirTablaCuotas, derivarCantidadCuotas, mapTipoAmortizacionExcel, TIPO_AMORTIZACION_POR_DEFECTO } from '../interes-credito';
import { leerNumero, leerTexto } from '../parsers/cell-value.util';
import { normalizarEncabezado } from '../parsers/header-map.util';
import { compararCalendarioHistorico, huellaSnapshot } from './calendario-historico';
import type { FilaPreparada, PreparacionHistorica } from './preparar-historicos';

export interface PrestamoHistoricoObservado {
  id: string;
  numero: string;
  referenciaImportacion: string | null;
  referenciasExpediente: string[];
  tipo: string;
  articulo: string | null;
  precio: number | null;
  financiado: number;
  inicial: number;
  interes: number;
  saldo: number;
  pagado: number;
  fechaInicio: string;
  primerCobro: string | null;
  fechaCarga: string | null;
  frecuencia: string;
  ajustesConocidos: boolean;
  cuotas: { numero: number; vence: string; monto: number; pagado: number }[];
  pagos: { id: string; fecha: string; monto: number }[];
}

const numero = leerNumero;

interface BaseEvaluacion {
  articulo: boolean;
  inicial: number | null;
  abonado: number | null;
  precio: number | null;
  financiado: number | null;
  cuotas: number;
  abonoPosteriorConfirmado: boolean;
}

function leerBaseEvaluacion(fila: FilaPreparada): BaseEvaluacion {
  const v = fila.valores;
  const inicial = numero(v.inicial);
  const abonado = numero(v.abonado);
  return {
    articulo: fila.tipo === 'CREDITO_ARTICULO',
    inicial,
    abonado,
    precio: numero(v.precio_pactado),
    financiado: numero(v.financiado),
    cuotas:
      numero(v.cuotas_aplicadas) ??
      derivarCantidadCuotas(numero(v.plazo) ?? 0, leerTexto(v.frecuencia).toUpperCase()),
    abonoPosteriorConfirmado:
      inicial === 0 ||
      Object.keys(fila.originales).some(h => normalizarEncabezado(h) === 'ABONOS POSTERIORES A LA INICIAL') ||
      fila.cambios.some(c => c.campo === 'abonado' && c.verificacion === 'APROBADO'),
  };
}

interface EscenarioCapital {
  tipo: string;
  criterio: string;
  capital: number;
  precioTotal: number | null;
  abonadoPosterior: number | null;
  recibidoAlCorte: number | null;
  saldoAlCorte: number | null;
  cuotas: number | null;
  valorCuota: number | null;
  ultimaCuota: number | null;
  diferenciaCapital: number | null;
}

function capitalesCandidatos(base: BaseEvaluacion, v: Record<string, unknown>) {
  return [
    { tipo: 'PRECIO_PACTADO', capital: base.precio === null || base.inicial === null ? null : base.precio - base.inicial },
    { tipo: 'MONTO_COMO_PRECIO', capital: numero(v.escenario_monto_precio as string) },
    { tipo: 'MONTO_COMO_FINANCIADO', capital: numero(v.escenario_monto_financiado as string) ?? base.financiado },
  ];
}

function construirEscenario(
  tipo: string,
  capital: number | null,
  base: BaseEvaluacion,
  actual: PrestamoHistoricoObservado | null,
): EscenarioCapital[] {
  if (!base.articulo || capital === null || capital <= 0 || !Number.isSafeInteger(capital)) return [];
  const tabla = Number.isInteger(base.cuotas) && base.cuotas > 0 && base.cuotas <= 3600
    ? construirTablaCuotas(TIPO_AMORTIZACION_POR_DEFECTO, capital, 0, base.cuotas)
    : [];
  const posteriores = [
    { criterio: 'POSTERIOR_A_LA_INICIAL', posterior: base.abonado },
    ...(!base.abonoPosteriorConfirmado && base.inicial !== null && base.inicial > 0 &&
      base.abonado !== null && base.abonado >= base.inicial
      ? [{ criterio: 'INCLUYE_INICIAL', posterior: base.abonado - base.inicial }]
      : []),
  ];
  return posteriores.map(({ criterio, posterior }) => ({
    tipo, criterio, capital,
    precioTotal: base.inicial === null ? null : capital + base.inicial,
    abonadoPosterior: posterior,
    recibidoAlCorte: posterior === null || base.inicial === null ? null : posterior + base.inicial,
    saldoAlCorte: posterior === null ? null : capital - posterior,
    cuotas: tabla.length || null,
    valorCuota: tabla[0]?.monto ?? null,
    ultimaCuota: tabla.at(-1)?.monto ?? null,
    diferenciaCapital: actual ? capital - actual.financiado : null,
  }));
}

function reconstruccionDe(escenarios: EscenarioCapital[], financiado: number | null) {
  return escenarios.find(e =>
    e.capital === financiado && e.criterio === 'POSTERIOR_A_LA_INICIAL',
  );
}

function obligacionVerificadaArticulo(
  base: BaseEvaluacion,
  fila: FilaPreparada,
  reconstruccion: EscenarioCapital | undefined,
  planVerificado: boolean,
  actual: PrestamoHistoricoObservado | null,
) {
  return Boolean(base.articulo && reconstruccion && planVerificado && base.abonoPosteriorConfirmado
    && reconstruccion.saldoAlCorte !== null && reconstruccion.saldoAlCorte >= 0
    && fila.estado === 'PARA_VALIDAR' && (!actual || !actual.pagos.length));
}

function coincideConActual(
  actual: PrestamoHistoricoObservado,
  base: BaseEvaluacion,
  reconstruccion: EscenarioCapital | undefined,
  cuotas: number,
) {
  if (!reconstruccion) return false;
  return Boolean(
    actual.financiado === reconstruccion.capital &&
    actual.inicial === base.inicial && actual.pagado === base.abonado &&
    actual.saldo === reconstruccion.saldoAlCorte && actual.cuotas.length === cuotas &&
    actual.precio === reconstruccion.precioTotal &&
    actual.cuotas.every((c, i) => c.monto === (
      i === cuotas - 1 ? reconstruccion.ultimaCuota : reconstruccion.valorCuota
    )),
  );
}

const centavos = (n: number) => Math.round(n * 100);

function planDineroDe(
  base: BaseEvaluacion,
  v: Record<string, unknown>,
  total: number | null,
  planVerificado: boolean,
) {
  const capitalDinero = base.articulo ? null : numero(v.monto as string);
  const metodoDinero = base.articulo ? null : mapTipoAmortizacionExcel(v.interes);
  const planDinero = capitalDinero !== null && total !== null && total >= capitalDinero &&
    metodoDinero && planVerificado && base.cuotas <= 3600
      ? construirTablaCuotas(metodoDinero, capitalDinero, total - capitalDinero, base.cuotas)
      : [];
  return { capitalDinero, planDinero };
}

function cuadraDinero(
  actual: PrestamoHistoricoObservado | null,
  base: BaseEvaluacion,
  v: Record<string, unknown>,
  total: number | null,
  planDinero: { monto: number }[],
  capitalDinero: number | null,
) {
  return Boolean(actual && !base.articulo && !actual.pagos.length && planDinero.length &&
    total !== null && base.abonado !== null && capitalDinero === actual.financiado &&
    actual.interes === total - capitalDinero &&
    actual.frecuencia === leerTexto(v.frecuencia).toUpperCase() &&
    centavos(actual.pagado) === centavos(base.abonado) &&
    centavos(actual.saldo) === centavos(total - base.abonado) &&
    actual.cuotas.length === planDinero.length &&
    actual.cuotas.every((c, i) =>
      c.numero === i + 1 && centavos(c.monto) === centavos(planDinero[i].monto)) &&
    actual.cuotas.reduce((suma, c) => suma + centavos(c.pagado), 0) === centavos(base.abonado));
}

function clasificarEvaluacion(o: {
  excesoAbonos: number | null;
  escenarios: EscenarioCapital[];
  coincide: boolean;
  cuadraDinero: boolean;
  actual: PrestamoHistoricoObservado | null;
  obligacionVerificada: boolean;
  calendarioDiferencias: boolean;
}): { clasificacion: string; certeza: string; accion: string } {
  const bloqueante = o.excesoAbonos !== null || (o.escenarios.length > 0 &&
    o.escenarios.every(e => e.saldoAlCorte !== null && e.saldoAlCorte < 0));
  const sinCambios = Boolean(o.coincide || o.cuadraDinero);
  const correccion = Boolean(o.actual && o.obligacionVerificada);
  let clasificacion = 'REQUIERE_CONFIRMACION';
  if (bloqueante) clasificacion = 'INCONSISTENCIA_BLOQUEANTE';
  else if (sinCambios) clasificacion = 'SIN_CAMBIOS';
  else if (correccion) clasificacion = 'CORRECCION_INEQUIVOCA';
  const acciones: Record<string, string> = {
    SIN_CAMBIOS: 'Conservar',
    INCONSISTENCIA_BLOQUEANTE: 'Conservar importes y conciliar con soportes',
    CORRECCION_INEQUIVOCA: 'Preparar cambio y reversa en un lote autorizado',
    REQUIERE_CONFIRMACION: 'Confirmar fuente, condiciones y aplicación de abonos antes de modificar',
  };
  return {
    clasificacion,
    certeza: clasificacion === 'SIN_CAMBIOS' || clasificacion === 'CORRECCION_INEQUIVOCA' ? 'ALTA' : 'NO_CONFIRMADA',
    accion:
      clasificacion === 'SIN_CAMBIOS' && o.calendarioDiferencias
        ? 'Conservar importes; evaluar calendario por separado'
        : acciones[clasificacion],
  };
}

function evaluar(fila: FilaPreparada, actual: PrestamoHistoricoObservado | null) {
  const v = fila.valores;
  const base = leerBaseEvaluacion(fila);
  const escenarios = capitalesCandidatos(base, v).flatMap(({ tipo, capital }) =>
    construirEscenario(tipo, capital, base, actual));
  const total = numero(v.total_calculado);
  const excesoAbonos = !base.articulo && total !== null && base.abonado !== null && base.abonado > total
    ? base.abonado - total : null;
  const reconstruccion = reconstruccionDe(escenarios, base.financiado);
  const planVerificado = base.cuotas > 0 && numero(v.cuotas_aplicadas) === base.cuotas;
  const obligacionVerificada = obligacionVerificadaArticulo(base, fila, reconstruccion, planVerificado, actual);
  const coincide = actual && obligacionVerificada
    ? coincideConActual(actual, base, reconstruccion, base.cuotas)
    : false;
  const { capitalDinero, planDinero } = planDineroDe(base, v, total, planVerificado);
  const dineroCuadra = cuadraDinero(actual, base, v, total, planDinero, capitalDinero);
  const calendario = actual ? compararCalendarioHistorico(
    actual.frecuencia, actual.cuotas, actual.ajustesConocidos,
  ) : null;
  const { clasificacion, certeza, accion } = clasificarEvaluacion({
    excesoAbonos, escenarios, coincide, cuadraDinero: dineroCuadra,
    actual, obligacionVerificada,
    calendarioDiferencias: Boolean(calendario?.diferencias.length),
  });
  return {
    referenciaFuente: fila.referencia,
    hoja: fila.hoja,
    fila: fila.fila,
    tipo: fila.tipo,
    articulo: leerTexto(v.codigo_articulo) || actual?.articulo || null,
    actual,
    huellaActual: actual ? huellaSnapshot(actual) : null,
    original: {
      monto: fila.campos.monto ?? fila.campos.financiado,
      precio: fila.campos.precio_pactado ?? null,
      inicial: fila.campos.inicial ?? null,
      abonado: fila.campos.abonado ?? null,
      saldoInformado: fila.campos.saldo_informado ?? null,
      fechaInicio: fila.campos.fecha_credito ?? null,
      fechaUltimoPago: fila.campos.ultimo_pago ?? null,
      fechaCorte: v.saldo_corte ?? null,
      tasa: fila.campos.tasa ?? null,
      cuotas: fila.campos.cuotas ?? null,
    },
    escenarios,
    calendario,
    cuadreAritmetico: dineroCuadra || coincide ? 'COINCIDE' : 'NO_CONFIRMADO',
    validacionContractual: v.condiciones_historicas === 'VERIFICADAS'
      ? 'VERIFICADA_EN_EXPEDIENTE' : 'NO_CERTIFICADA_POR_ESTE_DIAGNOSTICO',
    excesoAbonos,
    evidencia: fila.cambios.filter(c => c.evidencia).map(c => ({
      campo: c.campo, metodo: c.metodo, evidencia: c.evidencia,
    })),
    excepciones: fila.excepciones.map(e => ({ campo: e.campo, motivo: e.motivo })),
    clasificacion,
    certeza,
    accion,
  };
}

export function construirDryRunHistorico(
  preparacion: PreparacionHistorica,
  prestamos: readonly PrestamoHistoricoObservado[],
) {
  const filas = preparacion.filas.filter(f => f.tipo === 'CREDITO_ARTICULO' || f.tipo === 'DINERO');
  const porClave = new Map<string, Set<FilaPreparada>>();
  for (const fila of filas) {
    const claves = [fila.referencia, fila.valores.numero_manual, fila.valores.numero_historico, fila.campos.numero_importado];
    for (const clave of claves.map(leerTexto).filter(Boolean)) {
      const grupo = porClave.get(clave) ?? new Set<FilaPreparada>();
      grupo.add(fila);
      porClave.set(clave, grupo);
    }
  }
  const prestamosPorFila = new Map<FilaPreparada, PrestamoHistoricoObservado[]>();
  for (const p of prestamos) {
    const filasDelCredito = new Set(
      [p.numero, p.referenciaImportacion ?? '', ...p.referenciasExpediente].flatMap(
        clave => [...(porClave.get(clave) ?? [])],
      ),
    );
    if (filasDelCredito.size !== 1) continue;
    for (const fila of filasDelCredito) {
      if ((p.tipo === 'ARTICULO') !== (fila.tipo === 'CREDITO_ARTICULO')) continue;
      const grupo = prestamosPorFila.get(fila) ?? [];
      grupo.push(p);
      prestamosPorFila.set(fila, grupo);
    }
  }
  const vistos = new Set<string>();
  const filasEvaluadas = filas.map(fila => {
    const grupo = prestamosPorFila.get(fila) ?? [];
    const actual = grupo.length === 1 ? grupo[0] : null;
    if (actual) vistos.add(actual.id);
    return evaluar(fila, actual);
  });
  return {
    fuentes: preparacion.fuentes,
    huellaDecisiones: preparacion.huellaDecisiones,
    modo: 'SOLO_LECTURA' as const,
    filas: filasEvaluadas,
    prestamosSinVinculoUnico: prestamos.filter(p => !vistos.has(p.id)).map(actual => ({
      actual, clasificacion: 'REQUIERE_CONFIRMACION',
      accion: 'Vincular con una referencia documental única',
    })),
  };
}
