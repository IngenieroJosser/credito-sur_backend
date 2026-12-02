import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

/**
 * Las imágenes de Docker pueden aplicar migraciones.
 *
 * ── Lo que pasaba, medido ─────────────────────────────────────────────────
 *
 * Ninguna de las tres imágenes arrancaba. `prisma migrate deploy` fallaba sus
 * tres intentos y el proceso se negaba a seguir —correctamente: mejor no
 * arrancar que quedarse con la base a medias—, así que el contenedor moría.
 * Eran dos cosas distintas, y hasta arreglar las dos no se veía la segunda:
 *
 *   1. `prisma.config.ts` no se copiaba a la imagen. La CLI de Prisma 7 ya no
 *      lee `DATABASE_URL` del entorno por su cuenta: la lee de ese archivo.
 *      Sin él corta con «The datasource.url property is required in your
 *      Prisma config file».
 *
 *   2. `node_modules` se copiaba con dueño root mientras el contenedor corre
 *      como usuario sin privilegios. La CLI comprueba el motor de migraciones
 *      y necesita escribir ahí —el build corre con `--ignore-scripts`, así que
 *      el motor no queda descargado—, y corta con «Can't write to
 *      .../@prisma/engines».
 *
 * En Render no se notaba porque allá se arranca desde el repo con
 * `start:prod`, donde el archivo sí está y los permisos son los del usuario
 * del servicio. Esto es un defecto de las imágenes, no del despliegue.
 *
 * ── Por qué una comprobación estática y no un arranque de verdad ──────────
 *
 * Construir las tres imágenes y arrancarlas contra un PostgreSQL tarda varios
 * minutos y necesita Docker, que no está en todas las máquinas donde corren
 * las pruebas. Esto no sustituye a ese arranque —se hizo a mano y es lo que
 * destapó los dos fallos— sino que evita que la línea desaparezca sin que
 * nadie se entere.
 *
 * El límite, dicho: comprueba que las dos líneas estén, no que la imagen
 * arranque.
 */

const RAIZ = join(__dirname, '..', '..');
const IMAGENES = ['Dockerfile', 'Dockerfile.alpine', 'Dockerfile.debian'];

/** Las líneas del Dockerfile sin comentarios: un ejemplo comentado no cuenta. */
function instrucciones(contenido: string): string[] {
  return contenido
    .split('\n')
    .map((linea) => linea.trim())
    .filter((linea) => linea.length > 0 && !linea.startsWith('#'));
}

describe('las imagenes de Docker pueden aplicar migraciones', () => {
  it('estan las tres imagenes donde se espera', () => {
    /*
     * El piso de la medición: si los archivos se renombraran, las
     * comprobaciones de abajo recorrerían una lista vacía y pasarían sin
     * mirar nada.
     */
    for (const imagen of IMAGENES) {
      expect(existsSync(join(RAIZ, imagen))).toBe(true);
    }
    expect(existsSync(join(RAIZ, 'prisma.config.ts'))).toBe(true);
  });

  it.each(IMAGENES)('%s copia prisma.config.ts', (imagen) => {
    const lineas = instrucciones(readFileSync(join(RAIZ, imagen), 'utf-8'));

    const copia = lineas.some(
      (linea) => /^COPY\b/.test(linea) && linea.includes('prisma.config.ts'),
    );

    expect(copia).toBe(true);
  });

  it.each(IMAGENES)(
    '%s copia node_modules con dueno sin privilegios',
    (imagen) => {
      const lineas = instrucciones(readFileSync(join(RAIZ, imagen), 'utf-8'));

      const copiaDeModulos = lineas.find(
        (linea) =>
          /^COPY\b/.test(linea) &&
          /\bnode_modules\b/.test(linea) &&
          linea.includes('--from='),
      );

      // Si dejara de copiarse node_modules, la imagen no tendría dependencias:
      // eso se ve enseguida. Lo que no se ve es que se copie con dueño root.
      expect(copiaDeModulos).toBeDefined();
      expect(copiaDeModulos).toMatch(/--chown=/);
    },
  );

  it.each(IMAGENES)('%s instala openssl para Prisma', (imagen) => {
    /*
     * Sin openssl, Prisma suelta tres avisos en cada arranque diciendo que no
     * detecta la versión de libssl y que usa «openssl-1.1.x» por omisión. No
     * impide arrancar, pero un arranque que avisa de que no sabe con qué
     * biblioteca está hablando es un arranque del que no se puede confiar
     * cuando algo vaya mal de verdad.
     */
    const contenido = readFileSync(join(RAIZ, imagen), 'utf-8');
    const lineas = instrucciones(contenido);

    expect(lineas.some((linea) => /openssl/.test(linea))).toBe(true);
  });
});
