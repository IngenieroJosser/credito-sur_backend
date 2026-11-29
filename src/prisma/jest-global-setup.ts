/**
 * Carga variables de entorno para las pruebas de integración con PostgreSQL real.
 * Solo activo cuando existe el archivo .env.test en la raíz del backend.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export default async function setup() {
  const envFile = path.resolve(__dirname, '../../.env.test');
  if (!fs.existsSync(envFile)) return;

  const lines = fs.readFileSync(envFile, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}
