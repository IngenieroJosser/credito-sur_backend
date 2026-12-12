import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const runner = join(__dirname, '../../../scripts/saneamiento/ejecutar-sql.js');

function validarArgumentos(...args: string[]) {
  // El proceso no hereda credenciales ni tiene una base configurada.
  const resultado = spawnSync(process.execPath, [runner, ...args], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test' },
  });
  expect(resultado.status).toBe(2);
  return resultado.stderr;
}

describe('selección de SQL de saneamiento', () => {
  it.each([
    'scripts/saneamiento/saneamiento-fechas-ficticias.sql',
    'scripts\\saneamiento\\reversion-fechas-ficticias.sql',
    'saneamiento-fechas-ficticias.sql',
    'reversion-fechas-ficticias.sql',
  ])('reconoce %s antes de exigir la conexión', (archivo) => {
    expect(validarArgumentos(archivo)).toContain('DATABASE_URL');
  });

  it.each([
    '../saneamiento-fechas-ficticias.sql',
    'scripts/saneamiento/../../otro.sql',
    'otro.sql',
    '/tmp/saneamiento-fechas-ficticias.sql',
  ])('rechaza %s antes de abrir la conexión', (archivo) => {
    expect(validarArgumentos(archivo)).toContain('Use saneamiento');
  });

  it('no permite pasar más de un archivo', () => {
    expect(validarArgumentos('saneamiento-fechas-ficticias.sql', 'otro.sql'))
      .toContain('Use saneamiento');
  });
});
