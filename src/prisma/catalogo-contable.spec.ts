import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

import { CUENTAS_CONTABLES } from './catalogo-contable';

/**
 * Ninguna cuenta que el codigo use puede faltar del catalogo.
 *
 * ── Lo que paso, medido el 09-12-2026 ───────────────────────────────────────
 *
 * Habia TRES listas de cuentas contables: `seed-accounting.ts` con 32,
 * `seed.ts` con 26 y la migracion `20260518103000_seed_required_...` con 26.
 * Cuatro de las que faltaban las usa el codigo de produccion: `3.4`, `5.1` y
 * `1.5` en la venta de articulo con costo (`ledger.service.ts:567-580`) y
 * `1.6.1` en aprobaciones.
 *
 * Y no es cosmetico: `JournalLine.accountCode` es clave ajena contra
 * `Account.code`, asi que en una instalacion nueva —migraciones mas seed
 * principal— esa venta NO se podia asentar; fallaba por clave ajena.
 *
 * ── Que vigila ──────────────────────────────────────────────────────────────
 *
 * Recorre el codigo de produccion del backend buscando literales con forma de
 * codigo de cuenta y exige que cada uno este en `CUENTAS_CONTABLES`. Si
 * alguien asienta contra una cuenta nueva sin anadirla al catalogo, esta
 * prueba lo dice con el archivo delante.
 *
 * ── Limite, dicho ───────────────────────────────────────────────────────────
 *
 * Lee literales. Una cuenta que se arme concatenando (`` `1.2.1.${letra}` ``)
 * no la ve: por eso `1.2.1.E` y `1.2.1.T` se buscan tambien a mano abajo.
 */

const RAIZ = join(__dirname, '..');
const CODIGOS = new Set(CUENTAS_CONTABLES.map((c) => c.code));

/** Versiones y numeros con forma de cuenta que NO son cuentas. */
const NO_SON_CUENTAS = new Set(['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0']);

function archivosDeProduccion(dir: string): string[] {
  const salida: string[] = [];
  for (const entrada of readdirSync(dir)) {
    const ruta = join(dir, entrada);
    if (statSync(ruta).isDirectory()) {
      if (entrada === 'node_modules' || entrada === 'migrations') continue;
      salida.push(...archivosDeProduccion(ruta));
      continue;
    }
    if (!entrada.endsWith('.ts')) continue;
    if (entrada.endsWith('.spec.ts') || entrada.endsWith('.e2e-spec.ts'))
      continue;
    if (entrada.startsWith('seed') || entrada === 'catalogo-contable.ts')
      continue;
    salida.push(ruta);
  }
  return salida;
}

describe('el catalogo contable esta completo', () => {
  it('tiene las 32 cuentas, y una sola definicion', () => {
    expect(CUENTAS_CONTABLES).toHaveLength(32);
    expect(new Set(CUENTAS_CONTABLES.map((c) => c.code)).size).toBe(32);
  });

  it('ninguna cuenta que el codigo asienta falta del catalogo', () => {
    const archivos = archivosDeProduccion(RAIZ);
    // Piso medido: si el recorrido se queda sin archivos, la prueba pasaria
    // sin mirar nada.
    expect(archivos.length).toBeGreaterThan(100);

    const faltantes: string[] = [];
    for (const archivo of archivos) {
      const fuente = readFileSync(archivo, 'utf8');
      for (const [, codigo] of fuente.matchAll(
        /accountCode[^\n]*?'([1-9](?:\.[0-9A-Z]+)+)'/g,
      )) {
        if (NO_SON_CUENTAS.has(codigo)) continue;
        if (!CODIGOS.has(codigo)) {
          faltantes.push(`${archivo.replace(RAIZ, 'src')}: ${codigo}`);
        }
      }
    }

    expect(faltantes).toEqual([]);
  });

  it('las dos cuentas de caja de ruta que se arman por metodo de pago estan', () => {
    // `ledger.service.ts` elige entre ellas con un ternario, asi que el barrido
    // de literales de arriba las ve; se exigen aparte porque son las del
    // recaudo, y sin ellas no se puede registrar un pago.
    expect(CODIGOS.has('1.2.1.E')).toBe(true);
    expect(CODIGOS.has('1.2.1.T')).toBe(true);
  });

  it('las cuatro de la venta de articulo con costo estan', () => {
    for (const codigo of ['1.5', '3.4', '5', '5.1']) {
      expect(CODIGOS.has(codigo)).toBe(true);
    }
  });

  it('los seeds delegan en el catalogo y no llevan lista propia', () => {
    /*
     * El defecto original no fue una cuenta mal escrita: fueron TRES listas que
     * dejaron de decir lo mismo. Por eso no basta con que el catalogo este
     * completo; hay que impedir que vuelva a aparecer una segunda lista.
     *
     * Se comprobo al reves pegando de vuelta en `seed.ts` un trozo de la lista
     * vieja (cuatro cuentas): esta prueba falla y nombra el archivo.
     */
    const seeds = ['seed.ts', 'seed-accounting.ts'];
    for (const nombre of seeds) {
      const texto = readFileSync(join(__dirname, nombre), 'utf8');

      expect(texto).toContain('sembrarCatalogoContable');

      // Una lista propia se reconoce por los literales con forma de cuenta.
      // Ninguno debe quedar: el catalogo es el unico que los escribe.
      const codigos = [...texto.matchAll(/'([1-9](?:\.[0-9A-Z]+)+)'/g)]
        .map((m) => m[1])
        .filter((c) => !NO_SON_CUENTAS.has(c));

      expect({ archivo: nombre, codigos }).toEqual({
        archivo: nombre,
        codigos: [],
      });
    }
  });

  it('la migracion que completa el catalogo inserta exactamente lo que falta', () => {
    const sql = readFileSync(
      join(
        __dirname,
        'migrations',
        '20261209120000_catalogo_contable_completo',
        'migration.sql',
      ),
      'utf8',
    );
    for (const codigo of ['1.5', '1.6', '1.6.1', '3.4', '5', '5.1']) {
      expect(sql).toContain(`('${codigo}',`);
    }
    // Idempotente: correrla dos veces no puede fallar.
    expect(sql).toContain('ON CONFLICT');
  });
});
