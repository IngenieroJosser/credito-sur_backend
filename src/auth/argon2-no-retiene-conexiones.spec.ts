import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Argon2 pasa SIEMPRE por el cupo, y nunca se espera el cupo con una
 * transacción de PostgreSQL abierta.
 *
 * ── Por qué las dos cosas juntas ──────────────────────────────────────────
 *
 * El cupo (`argon2-con-cupo.ts`) es lo que mantiene el pico de memoria en
 * +64 MB en vez de +256 MB. Pero solo sirve si TODAS las operaciones pasan
 * por él: una sola llamada directa a `argon2.hash` vuelve a abrir la puerta
 * a los 64 MB extra, y no se notaría hasta que Render matara el contenedor.
 *
 * Y el cupo pone operaciones en fila. Si la espera ocurriera con una
 * transacción abierta, el pool de PostgreSQL —que en Render es de 3
 * conexiones— se quedaría retenido mientras argon2 hace cola: cuatro inicios
 * de sesión podrían agotar el pool y bloquear al resto del sistema, que no
 * tiene nada que ver con autenticarse. Se cambiaría un problema de memoria
 * por un problema de conexiones.
 *
 * ── Esta centinela está comprobada al revés ───────────────────────────────
 *
 * Metiendo a mano cada defecto que vigila: una llamada directa a
 * `argon2.hash` en un servicio, y un `calcularHash` dentro de un
 * `$transaction`. Las dos la hacen fallar.
 *
 * El contador de brazos que busca el final del `$transaction` cuenta llaves
 * de verdad, una por una. No usa `[^}]*`, que se corta en la primera llave y
 * dejaría la comprobación dando cero sin haber mirado nada.
 */

const RAIZ = join(__dirname, '..');

/** El único archivo al que se le permite llamar a argon2 directamente. */
const EL_DEL_CUPO = join('auth', 'argon2-con-cupo.ts');

/**
 * Los seeds y scripts corren en su propio proceso, de uno en uno y fuera del
 * servidor: no comparten ni la memoria del contenedor ni el pool. El cupo
 * ahí no cambiaría nada, así que no se les exige.
 */
const FUERA_DEL_SERVIDOR = [join('prisma', 'seed.ts')];

function archivosTypeScript(directorio: string): string[] {
  const encontrados: string[] = [];
  for (const entrada of readdirSync(directorio)) {
    const completo = join(directorio, entrada);
    if (statSync(completo).isDirectory()) {
      if (entrada === 'node_modules' || entrada === 'dist') continue;
      encontrados.push(...archivosTypeScript(completo));
      continue;
    }
    if (!entrada.endsWith('.ts')) continue;
    if (entrada.endsWith('.spec.ts') || entrada.endsWith('.e2e-spec.ts')) {
      continue;
    }
    encontrados.push(completo);
  }
  return encontrados;
}

/** Quitar comentarios, para no acusar a un ejemplo escrito en una explicación. */
function sinComentarios(codigo: string): string {
  return codigo
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const LLAMADA_DIRECTA = /argon2\s*\.\s*(hash|verify)\s*\(/;
const DEL_CUPO = /\b(calcularHash|verificarHash)\s*\(/;

describe('argon2 pasa por el cupo y no retiene conexiones', () => {
  const archivos = archivosTypeScript(RAIZ);

  it('la centinela está mirando el código de verdad', () => {
    /*
     * El piso de la medición. Si la recorrida devolviera pocos archivos —una
     * ruta mal construida, un filtro de más— las dos comprobaciones de abajo
     * pasarían sin haber leído nada.
     */
    expect(archivos.length).toBeGreaterThan(50);

    // Y el patrón encuentra lo que busca donde se sabe que está.
    const elDelCupo = archivos.find((a) => a.endsWith(EL_DEL_CUPO));
    expect(elDelCupo).toBeDefined();
    expect(LLAMADA_DIRECTA.test(readFileSync(elDelCupo!, 'utf-8'))).toBe(true);

    // Idem para el otro patrón, en un archivo que sí lo usa.
    const elDelLogin = archivos.find((a) =>
      a.endsWith(join('auth', 'auth.service.ts')),
    );
    expect(elDelLogin).toBeDefined();
    expect(DEL_CUPO.test(readFileSync(elDelLogin!, 'utf-8'))).toBe(true);
  });

  it('nadie llama a argon2 sin pasar por el cupo', () => {
    const culpables: string[] = [];

    for (const archivo of archivos) {
      const corto = relative(RAIZ, archivo);
      if (corto === EL_DEL_CUPO) continue;
      if (FUERA_DEL_SERVIDOR.includes(corto)) continue;

      const codigo = sinComentarios(readFileSync(archivo, 'utf-8'));
      const lineas = codigo.split('\n');
      lineas.forEach((linea, i) => {
        if (LLAMADA_DIRECTA.test(linea)) {
          culpables.push(`${corto.split(sep).join('/')}:${i + 1}`);
        }
      });
    }

    expect(culpables).toEqual([]);
  });

  it('no se espera el cupo con una transacción abierta', () => {
    const culpables: string[] = [];

    for (const archivo of archivos) {
      const corto = relative(RAIZ, archivo).split(sep).join('/');
      const codigo = sinComentarios(readFileSync(archivo, 'utf-8'));

      let desde = 0;
      for (;;) {
        const abre = codigo.indexOf('$transaction(', desde);
        if (abre === -1) break;

        /*
         * Contar las llaves y los paréntesis de verdad hasta cerrar la
         * llamada. Un `[^)]*` se cortaría en el primer paréntesis de
         * cualquier llamada interna y el bloque medido sería de dos líneas.
         */
        let nivel = 0;
        let fin = codigo.length;
        for (let i = abre + '$transaction'.length; i < codigo.length; i += 1) {
          const c = codigo[i];
          if (c === '(' || c === '{' || c === '[') nivel += 1;
          else if (c === ')' || c === '}' || c === ']') {
            nivel -= 1;
            if (nivel === 0) {
              fin = i;
              break;
            }
          }
        }

        const bloque = codigo.slice(abre, fin);
        if (DEL_CUPO.test(bloque)) {
          const linea = codigo.slice(0, abre).split('\n').length;
          culpables.push(`${corto}:${linea}`);
        }
        desde = fin;
      }
    }

    expect(culpables).toEqual([]);
  });
});
