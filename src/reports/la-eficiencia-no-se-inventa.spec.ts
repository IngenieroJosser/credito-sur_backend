import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

import { computeEficienciaRecaudo } from './meta-recaudo';

/**
 * La eficiencia de recaudo tiene UNA regla: `computeEficienciaRecaudo`.
 *
 * Medido el 09-12-2026, habia cuatro sitios del backend con su propia version:
 * `dashboard.service.ts` (recortaba a 100 Y inventaba 100), las DOS ramas de
 * `routes.service.findOne` —que no coincidian entre si: una dejaba 0 sin meta
 * y la otra ponia 100, en el MISMO endpoint— y `proyeccion-visitas.ts`.
 *
 * El cierre lo dice expresamente: «No limitar artificialmente la eficiencia al
 * 100 %».
 */
describe('la eficiencia de recaudo no se recorta ni se inventa', () => {
  it('por encima de la meta dice la cifra real', () => {
    expect(computeEficienciaRecaudo(150_000, 100_000)).toBe(150);
  });

  it('sin meta es null, no 0 ni 100', () => {
    expect(computeEficienciaRecaudo(50_000, 0)).toBeNull();
    expect(computeEficienciaRecaudo(0, 0)).toBeNull();
    expect(computeEficienciaRecaudo(50_000, null)).toBeNull();
  });

  it('el caso de referencia del cierre: meta 730.000, recaudo 100.000', () => {
    expect(computeEficienciaRecaudo(100_000, 730_000)).toBeCloseTo(13.6986, 4);
  });
});

describe('centinela: ninguna copia nueva de la division', () => {
  const RAIZ = join(__dirname, '..');
  const PERMITIDOS = new Set([join('reports', 'meta-recaudo.ts')]);

  function archivos(dir: string): string[] {
    const salida: string[] = [];
    for (const entrada of readdirSync(dir)) {
      if (entrada === 'node_modules' || entrada === 'migrations') continue;
      const ruta = join(dir, entrada);
      if (statSync(ruta).isDirectory()) {
        salida.push(...archivos(ruta));
        continue;
      }
      if (!entrada.endsWith('.ts')) continue;
      if (entrada.endsWith('.spec.ts') || entrada.endsWith('.e2e-spec.ts'))
        continue;
      salida.push(ruta);
    }
    return salida;
  }

  it('ni techo al 100 ni 100 inventado sin meta', () => {
    const lista = archivos(RAIZ);
    // Piso medido: 09-12-2026 el recorrido veia 316 archivos de produccion.
    expect(lista.length).toBeGreaterThan(200);

    const hallazgos: string[] = [];
    for (const archivo of lista) {
      const corto = relative(RAIZ, archivo);
      if (PERMITIDOS.has(corto)) continue;
      // Se mira el archivo COMPLETO, no linea a linea: el defecto venia
      // partido en cuatro lineas por el formateador, y una centinela por
      // linea no lo habria visto nunca.
      const texto = readFileSync(archivo, 'utf8').replace(/\r/g, '');
      const sinComentarios = texto
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^[ \t]*\/\/.*$/gm, '');

      const techo =
        /Math\.min\(\s*100\s*,[\s\S]{0,120}?\b(recaudo|meta|avance|eficien|efectiv|cumplimiento)/i.test(
          sinComentarios,
        );
      const cienInventado =
        /\b(recaudo|cobranza|recaudado)\w*\s*>\s*0\s*\?\s*\n?\s*100\b/i.test(
          sinComentarios,
        );

      if (techo) hallazgos.push(`${corto.split(sep).join('/')}: techo al 100`);
      if (cienInventado)
        hallazgos.push(`${corto.split(sep).join('/')}: 100 inventado sin meta`);
    }

    expect(hallazgos).toEqual([]);
  });
});
