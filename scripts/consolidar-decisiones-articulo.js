const { parseArgs } = require('node:util');
const { leerArchivo, guardarFueraDeGit } = require('./preparar-historicos');

function consolidar({ filas }) {
  const grupos = new Map();
  const resueltosSinCambio = [];
  for (const fila of filas) {
    if (fila.tipo !== 'CREDITO_ARTICULO' || fila.clasificacion !== 'REQUIERE_CONFIRMACION') continue;
    const posibles = fila.escenarios.filter(e => e.saldoAlCorte !== null && e.saldoAlCorte >= 0);
    const opciones = [...new Map(posibles.map(e => [
      [e.precioTotal, e.capital, e.abonadoPosterior, e.saldoAlCorte, e.cuotas].join('/'), e,
    ])).values()];
    const actual = fila.actual;
    const caso = {
      fila: fila.fila, referencia: fila.referenciaFuente, numero: actual?.numero ?? null,
      actual: actual ? { capital: actual.financiado, saldo: actual.saldo, pagado: actual.pagado, cuotas: actual.cuotas.length } : null,
      opciones,
    };
    const unico = opciones.length === 1 && opciones[0];
    if (actual && unico && !actual.pagos.length && unico.precioTotal === actual.precio &&
        unico.capital === actual.financiado && unico.abonadoPosterior === actual.pagado &&
        unico.saldoAlCorte === actual.saldo && unico.cuotas === actual.cuotas.length &&
        actual.cuotas.every((c, i) => c.monto === (
          i === actual.cuotas.length - 1 ? unico.ultimaCuota : unico.valorCuota
        ))) {
      resueltosSinCambio.push(caso);
      continue;
    }
    const tipo = opciones.length === 0 ? 'FALTA_EVIDENCIA'
      : opciones.length === 1 ? 'OPCION_UNICA_DIFIERE_DE_LO_PERSISTIDO'
      : new Set(opciones.map(e => e.capital)).size === 1 ? 'SOLO_INTERPRETACION_DE_ABONOS'
      : new Set(opciones.map(e => e.criterio)).size === 1 ? 'SOLO_INTERPRETACION_DE_MONTO'
      : 'MONTO_Y_ABONOS';
    const grupo = grupos.get(tipo) ?? [];
    grupo.push(caso);
    grupos.set(tipo, grupo);
  }
  return {
    criterio: 'Única lectura viable entre las informadas y consistente con todo el plan existente: conservar, sin certificar el contrato.',
    resueltosSinCambio,
    decisiones: [...grupos].map(([tipo, casos]) => ({ tipo, cantidad: casos.length, casos })),
  };
}

async function main() {
  const { values } = parseArgs({ options: { diagnostico: { type: 'string' }, salida: { type: 'string' } } });
  if (!values.diagnostico || !values.salida) throw new Error('Indique --diagnostico archivo.json --salida ruta-privada.json.');
  const reporte = JSON.parse(await leerArchivo(values.diagnostico, 8 * 1024 * 1024));
  const consolidado = consolidar(reporte);
  await guardarFueraDeGit(values.salida, '.json', JSON.stringify(consolidado, null, 2) + '\n');
  console.log(JSON.stringify({
    resueltosSinCambio: consolidado.resueltosSinCambio.length,
    decisiones: consolidado.decisiones.map(({ tipo, cantidad }) => ({ tipo, cantidad })),
  }));
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { consolidar };
