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
// ============================================================
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:3113';
const TOKEN = process.env.TOKEN;
const APLICAR = process.argv.includes('--aplicar');
const DIR = __dirname;
const CSV = path.join(DIR, 'quincenales.csv');
const RESULTADO = path.join(DIR, APLICAR ? 'calendarios-aplicados.json' : 'calendarios-simulados.json');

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

(async () => {
  const lineas = fs.readFileSync(CSV, 'utf8').trim().split(/\r?\n/);
  const creditos = lineas.map((l) => {
    const p = l.split('|');
    return { id: p[0], num: p[1], tipo: p[2], estado: p[3], n: +p[4], primer: p[5], ultimo: p[6], version: +p[7] };
  });
  const resultados = [];

  for (const c of creditos) {
    const registro = { num: c.num, tipo: c.tipo, id: c.id };
    try {
      // 1) Estado fresco: la version del CSV puede estar vieja si alguien
      //    toco el credito despues del respaldo. Se relee siempre.
      const det = await api('GET', `/loans/${c.id}`);
      if (det.status !== 200 || !det.json) { registro.error = `GET ${det.status}`; resultados.push(registro); continue; }
      const credito = det.json.prestamo || det.json;
      const version = credito.version;
      const primeraCuota = (credito.cuotas || []).sort((a, b) => a.numeroCuota - b.numeroCuota)[0];
      const fechaPrimerCobro = (credito.fechaPrimerCobro || primeraCuota?.fechaVencimiento || '').slice(0, 10);
      if (!fechaPrimerCobro) { registro.error = 'sin fecha primer cobro'; resultados.push(registro); continue; }
      // Exclusion: ya corregido o sin desfasaje -> la simulacion lo dira,
      // pero se comprueba tambien que la frecuencia sea QUINCENAL.
      if (credito.frecuenciaPago !== 'QUINCENAL') { registro.error = `frecuencia ${credito.frecuenciaPago}`; resultados.push(registro); continue; }

      // 2) Simulacion fresca (nunca se reusa una huella vieja).
      const sim = await api('POST', `/loans/${c.id}/plan-administrativo/simular`, {
        version, motivo: 'Saneamiento calendario quincenal: intervalos de 15 a 14 dias contractuales',
        tipoCambio: 'CORRECCION', soloCalendario: true, fechaPrimerCobro,
      });
      if (sim.status !== 200) { registro.error = `simular ${sim.status}: ${sim.json.message || ''}`; resultados.push(registro); continue; }
      const plan = sim.json;
      registro.huella = plan.huella;
      registro.cuotas = plan.cuotas?.length;
      const cambiosFechas = (credito.cuotas || []).filter((cuota, i) => {
        const nueva = plan.cuotas?.[i]?.fechaVencimiento;
        return nueva && nueva.slice(0, 10) !== (cuota.fechaVencimiento || '').slice(0, 10);
      }).length;
      registro.cuotasConFechaNueva = cambiosFechas;
      if (!cambiosFechas) { registro.omitido = 'calendario ya correcto'; resultados.push(registro); continue; }

      if (!APLICAR) { registro.simulado = true; resultados.push(registro); continue; }

      // 3) Confirmacion con la huella recien simulada y la version fresca.
      const patch = await api('PATCH', `/loans/${c.id}/plan-administrativo`, {
        version, motivo: 'Saneamiento calendario quincenal: intervalos de 15 a 14 dias contractuales',
        tipoCambio: 'CORRECCION', soloCalendario: true, fechaPrimerCobro, huella: plan.huella,
      });
      registro.confirmado = patch.status === 200;
      if (patch.status !== 200) registro.error = `patch ${patch.status}: ${patch.json.message || ''}`;
      resultados.push(registro);
      console.log(c.num.slice(0, 24), registro.omitido || (registro.error ?? (APLICAR ? 'APLICADO' : 'simulado')), `cambios=${cambiosFechas}`);
    } catch (e) {
      registro.error = e.message; resultados.push(registro);
    }
  }
  fs.writeFileSync(RESULTADO, JSON.stringify({ aplicado: APLICAR, fecha: new Date().toISOString(), resultados }, null, 1));
  const ok = resultados.filter((r) => !r.error).length;
  console.log(`\n${APLICAR ? 'Aplicados' : 'Simulados'}: ${ok}/${resultados.length} | omitidos/error: ${resultados.length - ok}`);
  resultados.filter((r) => r.error || r.omitido).forEach((r) => console.log(' -', r.num.slice(0, 24), r.omitido || r.error));
})();
