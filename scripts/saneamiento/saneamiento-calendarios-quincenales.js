// ============================================================
// PROCEDIMIENTO CONTROLADO — correccion de calendario de los 61
// creditos quincenales usando el motor existente
// (plan-administrativo + soloCalendario). NO duplica logica:
// toda la decision queda en el endpoint; este script solo
// orquesta simular -> verificar -> confirmar por credito.
//
// Uso (solo sobre copia o produccion YA autorizada):
//   TOKEN=<jwt admin> BASE=http://127.0.0.1:3113 node saneamiento-calendarios-quincenales.js [--aplicar]
//
// Sin --aplicar: solo simula y reporta (defecto, seguro).
// Con --aplicar: confirma cada credito cuya simulacion sea valida.
//
// Entrada: quincenales.csv junto a este script (NO se versiona: son
// identificadores derivados del respaldo de produccion). Se genera con
// una consulta sobre la copia restaurada: creditos QUINCENAL con
// cargaHistoricaEn, columnas id|numeroPrestamo|tipo|estado|nCuotas|
// primerVencimiento|ultimoVencimiento|version. Ver
// verificacion-produccion/PUBLICACION.md para el procedimiento.
//
// Orden obligatorio en produccion: DESPUES del saneamiento de fechas
// ficticias (saneamiento-fechas-ficticias.sql), nunca antes.
//
// Los await dentro del ciclo son SECUENCIALES a proposito: el endpoint
// tiene rate limit por usuario y cada credito necesita simular con la
// version fresca antes de confirmar. Paralelizar produciria 429 y
// huecos de version.
// ============================================================
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.BASE || 'http://127.0.0.1:3113';
const TOKEN = process.env.TOKEN;
const APLICAR = process.argv.includes('--aplicar');
const DIR = __dirname;
const CSV = path.join(DIR, 'quincenales.csv');
const RESULTADO = path.join(DIR, APLICAR ? 'calendarios-aplicados.json' : 'calendarios-simulados.json');
const MOTIVO = 'Saneamiento calendario quincenal: intervalos de 15 a 14 dias contractuales';

if (!TOKEN) { console.error('Falta TOKEN (JWT de ADMIN/SUPER_ADMIN)'); process.exit(1); }

const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
const api = async (metodo, url, body) => {
  const res = await fetch(`${BASE}/api-credisur${url}`, {
    method: metodo, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const texto = await res.text();
  let json; try { json = JSON.parse(texto); } catch { json = { raw: texto.slice(0, 300) }; }
  return { status: res.status, json };
};

const cuerpoSimulacion = (version, fechaPrimerCobro) => ({
  version, motivo: MOTIVO, tipoCambio: 'CORRECCION', soloCalendario: true, fechaPrimerCobro,
});

// Devuelve el registro del credito tras simular (y confirmar si --aplicar).
const procesarCredito = async (c) => {
  const registro = { num: c.num, tipo: c.tipo, id: c.id };
  // 1) Estado fresco: la version del CSV puede estar vieja si alguien
  //    toco el credito despues del respaldo. Se relee siempre.
  const det = await api('GET', `/loans/${c.id}`);
  if (det.status !== 200 || !det.json) { registro.error = `GET ${det.status}`; return registro; }
  const credito = det.json.prestamo || det.json;
  const version = credito.version;
  const primeraCuota = (credito.cuotas || []).sort((a, b) => a.numeroCuota - b.numeroCuota)[0];
  const fechaPrimerCobro = (credito.fechaPrimerCobro || primeraCuota?.fechaVencimiento || '').slice(0, 10);
  if (!fechaPrimerCobro) { registro.error = 'sin fecha primer cobro'; return registro; }
  // Exclusion: ya corregido o sin desfasaje -> la simulacion lo dira,
  // pero se comprueba tambien que la frecuencia sea QUINCENAL.
  if (credito.frecuenciaPago !== 'QUINCENAL') { registro.error = `frecuencia ${credito.frecuenciaPago}`; return registro; }

  // 2) Simulacion fresca (nunca se reusa una huella vieja).
  const sim = await api('POST', `/loans/${c.id}/plan-administrativo/simular`, cuerpoSimulacion(version, fechaPrimerCobro));
  if (sim.status !== 200) { registro.error = `simular ${sim.status}: ${sim.json.message || ''}`; return registro; }
  const plan = sim.json;
  registro.huella = plan.huella;
  registro.cuotas = plan.cuotas?.length;
  const cambiosFechas = (credito.cuotas || []).filter((cuota, i) => {
    const nueva = plan.cuotas?.[i]?.fechaVencimiento;
    return nueva && nueva.slice(0, 10) !== (cuota.fechaVencimiento || '').slice(0, 10);
  }).length;
  registro.cuotasConFechaNueva = cambiosFechas;
  if (!cambiosFechas) { registro.omitido = 'calendario ya correcto'; return registro; }
  if (!APLICAR) { registro.simulado = true; return registro; }

  // 3) Confirmacion con la huella recien simulada y la version fresca.
  const patch = await api('PATCH', `/loans/${c.id}/plan-administrativo`, {
    ...cuerpoSimulacion(version, fechaPrimerCobro), huella: plan.huella,
  });
  registro.confirmado = patch.status === 200;
  if (patch.status !== 200) registro.error = `patch ${patch.status}: ${patch.json.message || ''}`;
  return registro;
};

const principal = async () => {
  const lineas = fs.readFileSync(CSV, 'utf8').trim().split(/\r?\n/);
  const creditos = lineas.map((l) => {
    const p = l.split('|');
    return { id: p[0], num: p[1], tipo: p[2], estado: p[3], n: +p[4], primer: p[5], ultimo: p[6], version: +p[7] };
  });
  const resultados = [];

  for (const c of creditos) {
    try {
      const registro = await procesarCredito(c); // NOSONAR: secuencial a proposito (orden de transaccion / rate limit)
      resultados.push(registro);
      console.log(c.num.slice(0, 24), registro.omitido || (registro.error ?? (APLICAR ? 'APLICADO' : 'simulado')), `cambios=${registro.cuotasConFechaNueva ?? 0}`);
    } catch (e) {
      resultados.push({ num: c.num, tipo: c.tipo, id: c.id, error: e.message });
    }
  }
  fs.writeFileSync(RESULTADO, JSON.stringify({ aplicado: APLICAR, fecha: new Date().toISOString(), resultados }, null, 1));
  const ok = resultados.filter((r) => !r.error).length;
  console.log(`\n${APLICAR ? 'Aplicados' : 'Simulados'}: ${ok}/${resultados.length} | omitidos/error: ${resultados.length - ok}`);
  resultados.filter((r) => r.error || r.omitido).forEach((r) => console.log(' -', r.num.slice(0, 24), r.omitido || r.error));
};

principal().catch((e) => { console.error(e); process.exit(1); });
