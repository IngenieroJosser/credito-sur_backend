import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { leerPrivado, reservarSalida } = require('../../scripts/archivos-privados');

describe('Archivos privados de los scripts de cartera', () => {
  const anterior = process.env.CREDISUR_DIRECTORIO_PRIVADO;
  let temporal: string;
  let raiz: string;

  beforeEach(() => {
    temporal = mkdtempSync(join(tmpdir(), 'credisur-privado-'));
    raiz = join(temporal, 'privado');
    mkdirSync(raiz);
    process.env.CREDISUR_DIRECTORIO_PRIVADO = raiz;
  });

  afterEach(() => {
    if (anterior === undefined) delete process.env.CREDISUR_DIRECTORIO_PRIVADO;
    else process.env.CREDISUR_DIRECTORIO_PRIVADO = anterior;
    rmSync(temporal, { recursive: true, force: true });
  });

  it('rechaza rutas externas, incluso a través de enlaces a carpetas', () => {
    const externa = join(temporal, 'externa');
    mkdirSync(externa);
    writeFileSync(join(externa, 'ids.txt'), 'ejemplo');
    symlinkSync(externa, join(raiz, 'enlace'), 'junction');
    for (const ruta of ['../externa/ids.txt', join(externa, 'ids.txt'), 'enlace/ids.txt']) {
      expect(() => leerPrivado(ruta, '.txt', 100)).toThrow();
    }
    expect(() => reservarSalida('enlace/reporte.json', '.json')).toThrow();
    expect(() => reservarSalida('../externa/reporte.json', '.json')).toThrow();
    expect(() => reservarSalida('reporte.json:otro.json', '.json')).toThrow();
  });

  it('no sobrescribe informes y exige extensión, tamaño y carpeta autorizados', () => {
    const salida = reservarSalida('reporte.json', '.json');
    try {
      salida.escribir('{}');
    } finally {
      salida.cerrar();
    }
    expect(() => reservarSalida('reporte.json', '.json')).toThrow();
    expect(readFileSync(join(raiz, 'reporte.json'), 'utf8')).toBe('{}');
    expect(() => leerPrivado('reporte.json', '.txt', 100)).toThrow();
    expect(() => leerPrivado('reporte.json', '.json', 1)).toThrow();
    expect(leerPrivado('reporte.json', '.json', 100).toString()).toBe('{}');
    expect(leerPrivado(join(raiz, 'reporte.json'), '.json', 100).toString()).toBe('{}');
    delete process.env.CREDISUR_DIRECTORIO_PRIVADO;
    expect(() => leerPrivado('reporte.json', '.json', 100)).toThrow();
  });
});
