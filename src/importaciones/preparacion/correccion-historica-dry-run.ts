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

function evaluar(fila: FilaPreparada, actual: PrestamoHistoricoObservado | null) {
  const v = fila.valores;
  const articulo = fila.tipo === 'CREDITO_ARTICULO';
  const inicial = numero(v.inicial);
  const abonado = numero(v.abonado);
  const precio = numero(v.precio_pactado);
  const financiado = numero(v.financiado);
  const cuotas = numero(v.cuotas_aplicadas) ??
    derivarCantidadCuotas(numero(v.plazo) ?? 0, leerTexto(v.frecuencia).toUpperCase());
  const abonoPosteriorConfirmado = inicial === 0 ||
    Object.keys(fila.originales).some(h => normalizarEncabezado(h) === 'ABONOS POSTERIORES A LA INICIAL') ||
    fila.cambios.some(c => c.campo === 'abonado' && c.verificacion === 'APROBADO');
  const escenarios = [
    { tipo: 'PRECIO_PACTADO', capital: precio === null || inicial === null ? null : precio - inicial },
    { tipo: 'MONTO_COMO_PRECIO', capital: numero(v.escenario_monto_precio) },
    { tipo: 'MONTO_COMO_FINANCIADO', capital: numero(v.escenario_monto_financiado) ?? financiado },
  ].flatMap(({ tipo, capital }) => {
    if (!articulo || capital === null || capital <= 0 || !Number.isSafeInteger(capital)) return [];
    const tabla = Number.isInteger(cuotas) && cuotas > 0 && cuotas <= 3600
      ? construirTablaCuotas(TIPO_AMORTIZACION_POR_DEFECTO, capital, 0, cuotas)
      : [];
    return [
      { criterio: 'POSTERIOR_A_LA_INICIAL', posterior: abonado },
      ...(!abonoPosteriorConfirmado && inicial !== null && inicial > 0 &&
        abonado !== null && abonado >= inicial
        ? [{ criterio: 'INCLUYE_INICIAL', posterior: abonado - inicial }]
        : []),
    ].map(({ criterio, posterior }) => ({
      tipo, criterio, capital,
      precioTotal: inicial === null ? null : capital + inicial,
      abonadoPosterior: posterior,
      recibidoAlCorte: posterior === null || inicial === null ? null : posterior + inicial,
      saldoAlCorte: posterior === null ? null : capital - posterior,
      cuotas: tabla.length || null,
      valorCuota: tabla[0]?.monto ?? null,
      ultimaCuota: tabla.at(-1)?.monto ?? null,
      diferenciaCapital: actual ? capital - actual.financiado : null,
    }));
  });
  const total = numero(v.total_calculado);
  const excesoAbonos = !articulo && total !== null && abonado !== null && abonado > total
    ? abonado - total : null;
  const reconstruccion = escenarios.find(e =>
    e.capital === financiado && e.criterio === 'POSTERIOR_A_LA_INICIAL',
  );
  const planVerificado = cuotas > 0 && numero(v.cuotas_aplicadas) === cuotas;
  const obligacionVerificada = articulo && reconstruccion && planVerificado && abonoPosteriorConfirmado
    && reconstruccion.saldoAlCorte !== null && reconstruccion.saldoAlCorte >= 0 &&
    fila.estado === 'PARA_VALIDAR' && (!actual || !actual.pagos.length);
  const coincide = actual && obligacionVerificada && reconstruccion &&
    actual.financiado === reconstruccion.capital &&
    actual.inicial === inicial && actual.pagado === abonado &&
    actual.saldo === reconstruccion.saldoAlCorte && actual.cuotas.length === cuotas &&
    actual.precio === reconstruccion.precioTotal &&
    actual.cuotas.every((c, i) => c.monto === (
      i === cuotas - 1 ? reconstruccion.ultimaCuota : reconstruccion.valorCuota
    ));
  const capitalDinero = articulo ? null : numero(v.monto);
  const metodoDinero = articulo ? null : mapTipoAmortizacionExcel(v.interes);
  const planDinero = capitalDinero !== null && total !== null && total >= capitalDinero &&
    metodoDinero && planVerificado && cuotas <= 3600
      ? construirTablaCuotas(metodoDinero, capitalDinero, total - capitalDinero, cuotas)
      : [];
  const centavos = (n: number) => Math.round(n * 100);
  const cuadraDinero = Boolean(actual && !articulo && !actual.pagos.length && planDinero.length &&
    total !== null && abonado !== null && capitalDinero === actual.financiado &&
    actual.interes === total - capitalDinero &&
    actual.frecuencia === leerTexto(v.frecuencia).toUpperCase() &&
    centavos(actual.pagado) === centavos(abonado) &&
    centavos(actual.saldo) === centavos(total - abonado) &&
    actual.cuotas.length === planDinero.length &&
    actual.cuotas.every((c, i) =>
      c.numero === i + 1 && centavos(c.monto) === centavos(planDinero[i].monto)) &&
    actual.cuotas.reduce((suma, c) => suma + centavos(c.pagado), 0) === centavos(abonado));
  const calendario = actual ? compararCalendarioHistorico(
    actual.frecuencia, actual.cuotas, actual.ajustesConocidos,
  ) : null;
  const clasificacion = excesoAbonos !== null || (escenarios.length > 0 &&
    escenarios.every(e => e.saldoAlCorte !== null && e.saldoAlCorte < 0))
    ? 'INCONSISTENCIA_BLOQUEANTE'
    : coincide || cuadraDinero ? 'SIN_CAMBIOS'
    : actual && obligacionVerificada ? 'CORRECCION_INEQUIVOCA'
    : 'REQUIERE_CONFIRMACION';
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
    cuadreAritmetico: cuadraDinero || coincide ? 'COINCIDE' : 'NO_CONFIRMADO',
    validacionContractual: v.condiciones_historicas === 'VERIFICADAS'
      ? 'VERIFICADA_EN_EXPEDIENTE' : 'NO_CERTIFICADA_POR_ESTE_DIAGNOSTICO',
    excesoAbonos,
    evidencia: fila.cambios.filter(c => c.evidencia).map(c => ({
      campo: c.campo, metodo: c.metodo, evidencia: c.evidencia,
    })),
    excepciones: fila.excepciones.map(e => ({ campo: e.campo, motivo: e.motivo })),
    clasificacion,
    certeza: clasificacion === 'SIN_CAMBIOS' || clasificacion === 'CORRECCION_INEQUIVOCA' ? 'ALTA' : 'NO_CONFIRMADA',
    accion: clasificacion === 'SIN_CAMBIOS'
      ? calendario?.diferencias.length ? 'Conservar importes; evaluar calendario por separado' : 'Conservar'
      : clasificacion === 'INCONSISTENCIA_BLOQUEANTE' ? 'Conservar importes y conciliar con soportes'
      : clasificacion === 'CORRECCION_INEQUIVOCA' ? 'Preparar cambio y reversa en un lote autorizado'
      : 'Confirmar fuente, condiciones y aplicación de abonos antes de modificar',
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
