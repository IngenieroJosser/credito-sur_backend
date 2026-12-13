/**
 * Búsqueda por palabras en listados.
 *
 * ── La regla ────────────────────────────────────────────────────────────────
 *
 * Cada palabra del texto tiene que aparecer en AL MENOS un campo del
 * registro (AND entre palabras, OR entre campos). "Yenifer Marin Cordoba"
 * se parte en tres y cada una se busca en nombre, apellido, documento y
 * teléfono; la clienta "Yenifer / Marin Cordoba" cumple las tres.
 *
 * ── Cómo se compara el texto ────────────────────────────────────────────────
 *
 * Las tablas tienen una columna generada `busquedaNorm` (ver la migración
 * `20261216000000_busqueda_normalizada`): el contenido de los campos
 * buscables ya pasado por `unaccent(lower(...))`. Aquí solo hace falta
 * normalizar el término IGUAL —minúsculas, sin tildes, espacios
 * colapsados— y un `contains` por token. Una condición por palabra, sin
 * variantes: antes cada token se expandía en todas sus formas con/sin
 * tilde y el `OR` de campos las multiplicaba (cientos de condiciones por
 * búsqueda, y aun así "Encarnación" podía quedar fuera del cupo).
 */
export const tokensDeBusqueda = (termino: string): string[] =>
  termino
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

/**
 * La misma normalización que aplica Postgres a `busquedaNorm`:
 * `unaccent(lower(...))` equivale a quitar las marcas diacríticas NFD,
 * bajar a minúsculas y colapsar espacios.
 */
export function normalizarParaBusqueda(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // marcas diacríticas U+0300–U+036F
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tope defensivo: ni palabras de más ni ristras gigantes inflan el `OR`. */
const MAX_PALABRAS_BUSQUEDA = 8;
const MAX_LARGO_PALABRA_BUSQUEDA = 100;

/**
 * Los tokens del término ya normalizados para comparar contra
 * `busquedaNorm`. Devuelve `[]` si el término queda vacío.
 */
export function tokensNormalizadosDeBusqueda(termino: string): string[] {
  return tokensDeBusqueda(termino)
    .map(normalizarParaBusqueda)
    .filter(
      (token) =>
        token.length > 0 && token.length <= MAX_LARGO_PALABRA_BUSQUEDA,
    )
    .slice(0, MAX_PALABRAS_BUSQUEDA);
}
