/**
 * Búsqueda por palabras en listados.
 *
 * ── El problema que resuelve ────────────────────────────────────────────────
 *
 * El buscador comparaba el texto ENTERO con `contains` contra cada campo.
 * "Yenifer" encontraba a la clienta; "Yenifer Marin Cordoba" no encontraba a
 * nadie, porque ese nombre completo no es subcadena ni de `nombres` ni de
 * `apellidos` por separado. En la práctica el buscador solo servía para una
 * palabra.
 *
 * La regla nueva: cada palabra del texto tiene que aparecer en AL MENOS un
 * campo (AND entre palabras, OR entre campos). "Yenifer Marin Cordoba" se
 * parte en tres y cada una se busca en nombre, apellido, documento y teléfono;
 * la clienta "Yenifer / Marin Cordoba" cumple las tres.
 *
 * Con una sola palabra el resultado es idéntico al de antes: un AND de un OR.
 */
export const tokensDeBusqueda = (termino: string): string[] =>
  termino
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
