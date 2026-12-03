import * as fs from 'fs';
import * as path from 'path';
import { getBogotaDayKey, getBogotaWeekday } from './date-utils';

/**
 * Que calcular una fecha de Bogotá siga costando microsegundos.
 *
 * ── Lo que pasó ─────────────────────────────────────────────────────────────
 *
 * `new Intl.DateTimeFormat(...)` es de lo más caro que hay en JavaScript: carga
 * los datos de la zona y del idioma desde ICU. Estaba dentro de las funciones
 * de `date-utils`, así que se construía uno nuevo en CADA llamada.
 *
 * Medido con 20.000 llamadas:
 *
 *     formateador nuevo cada vez: 1.237 ms  (61,9 µs por llamada)
 *     reutilizando uno solo     :    95 ms  ( 4,8 µs por llamada)
 *
 * Trece veces. Y estas funciones son el reloj de todo el backend: la mora, los
 * reportes, los cierres de ruta y el listado de clientes.
 *
 * Donde más dolía: el panel llamaba a `getBogotaDayKey` dentro de un bucle
 * anidado —una vez por cada día del período y por cada cuota— y con 5.024
 * clientes eso eran 1,9 millones de llamadas. A 62 µs son casi dos minutos, y
 * el panel no respondía. A 4,8 µs son 9 segundos, y con el precálculo de la
 * clave fuera del bucle bajó a 1,25 s.
 *
 * ── Qué vigila esta prueba ──────────────────────────────────────────────────
 *
 * Dos cosas, y las dos son necesarias:
 *
 *  1. Que el código no vuelva a construir un formateador dentro de una
 *     función. Se lee el archivo: los formateadores tienen que estar en el
 *     ámbito del módulo.
 *  2. Que el coste real por llamada siga siendo bajo. Lo primero sin lo
 *     segundo se puede burlar de muchas formas; lo segundo sin lo primero no
 *     explica por qué falla.
 *
 * El umbral de tiempo es generoso a propósito —30 µs frente a los 4,8 medidos—
 * porque esta prueba corre en máquinas distintas y junto a otras suites. Lo que
 * tiene que atrapar es la diferencia de trece veces, no una de dos.
 */

const ARCHIVO = path.join(__dirname, 'date-utils.ts');

describe('las fechas de Bogotá no construyen un formateador por llamada', () => {
  it('los formateadores viven en el ámbito del módulo, no dentro de las funciones', () => {
    const fuente = fs.readFileSync(ARCHIVO, 'utf8');

    // Las líneas que construyen un formateador, sin comentarios.
    const lineas = fuente
      .split('\n')
      .map((linea, i) => ({ texto: linea, numero: i + 1 }))
      .filter(
        ({ texto }) =>
          texto.includes('new Intl.DateTimeFormat') &&
          !texto.trimStart().startsWith('*') &&
          !texto.trimStart().startsWith('//'),
      );

    // Una construcción en el ámbito del módulo empieza en la columna 0, como
    // `const FMT_... = new Intl.DateTimeFormat(`. Si está indentada, está
    // dentro de una función.
    const dentroDeFuncion = lineas
      .filter(({ texto }) => /^\s+/.test(texto))
      .map(({ numero, texto }) => `date-utils.ts:${numero} -> ${texto.trim()}`);

    const informe = dentroDeFuncion.length
      ? [
          'Estos formateadores se construyen dentro de una función, así que se',
          'crean otra vez en cada llamada. Son 62 µs por llamada en vez de 4,8:',
          '',
          ...dentroDeFuncion.map((d) => `  - ${d}`),
          '',
          'Súbelos a una constante del módulo. Son inmutables y sin estado, así',
          'que compartirlos entre peticiones es seguro.',
        ].join('\n')
      : 'ninguno';

    expect(informe).toBe('ninguno');
    // Y que de verdad haya formateadores en el módulo: si alguien los borrara,
    // la comprobación de arriba pasaría sin medir nada.
    expect(lineas.length).toBeGreaterThan(2);
  });

  it('una llamada cuesta microsegundos, no decenas', () => {
    const fecha = new Date('2026-11-11T15:30:00-05:00');
    const VECES = 5000;

    // Una pasada en vacío antes de medir: la primera llamada paga la carga de
    // ICU y mediría el arranque, no el coste por llamada.
    getBogotaDayKey(fecha);
    getBogotaWeekday(fecha);

    const inicio = process.hrtime.bigint();
    for (let i = 0; i < VECES; i++) {
      getBogotaDayKey(fecha);
    }
    const microsegundosPorLlamada =
      Number(process.hrtime.bigint() - inicio) / 1000 / VECES;

    // 30 µs es el umbral: lo medido es 4,8 y lo que se persigue son los 62 de
    // construir el formateador cada vez.
    expect(
      `µs por llamada bajo el umbral: ${microsegundosPorLlamada < 30}`,
    ).toBe('µs por llamada bajo el umbral: true');
  });

  it('cachear el formateador no cambió lo que devuelve', () => {
    // Un formateador compartido no guarda estado entre llamadas, pero eso hay
    // que comprobarlo, no suponerlo: dos llamadas seguidas con fechas
    // distintas tienen que dar resultados distintos y correctos.
    const unDia = new Date('2026-11-11T15:30:00-05:00');
    const otroDia = new Date('2026-12-25T08:00:00-05:00');

    expect(getBogotaDayKey(unDia)).toBe('2026-11-11');
    expect(getBogotaDayKey(otroDia)).toBe('2026-12-25');
    // Y de vuelta, para descartar que la segunda llamada contaminara algo.
    expect(getBogotaDayKey(unDia)).toBe('2026-11-11');

    // 11 de noviembre de 2026 es miércoles; 25 de diciembre, viernes.
    expect(getBogotaWeekday(unDia)).toBe(3);
    expect(getBogotaWeekday(otroDia)).toBe(5);
    expect(getBogotaWeekday(unDia)).toBe(3);
  });
});

/**
 * ── Y que la centinela mire TODO el backend (2026-12-03) ──────────────────
 *
 * La de arriba solo leia `date-utils.ts`. Mientras tanto
 * `src/routes/ruta-operational-rules.ts` tenia su propia copia de
 * `toBogotaDayKey` con el formateador construido DENTRO, y se llama desde el
 * comparador de un `sort` sobre las cuotas de cada credito: unas 100.000 veces
 * por ruta del listado.
 *
 * Lo que costaba, medido con 100.000 llamadas:
 *
 *     construido en cada llamada    7.176 ms    RSS +1.569 MB   heap +20 MB
 *     reutilizado                     105 ms    RSS     +0 MB   heap  +5 MB
 *
 * Esa memoria es de ICU, o sea NATIVA: no esta en el heap de JS, no la ve
 * `heapUsed` y no la recoge el GC. Por eso `GET /routes` mataba el contenedor
 * con el heap quieto en 200 MB, y por eso subir `--max-old-space-size` no
 * cambiaba nada. Medido en el contenedor: +1.050 MB por ruta proyectada.
 *
 * La leccion no es el arreglo, es el alcance: una centinela que mira un solo
 * archivo no vigila una regla, vigila un archivo.
 */
describe('ningun formateador se construye por llamada en todo el backend', () => {
  /**
   * Los sitios donde construirlo en cada llamada NO cambia ningun resultado,
   * con las llamadas CONTADAS. Si uno de estos entra alguna vez en un bucle,
   * hay que sacarlo de aqui y subirlo al modulo.
   *
   * Contado leyendo los sitios de llamada, no una traza de produccion: eso es
   * el limite de esta medicion.
   */
  const CONSENTIDOS: Record<string, string> = {
    'src/payments/payments.service.ts':
      'isDomingoBogota: 1 llamada por registro de pago',
    'src/routes/routes.service.ts':
      'isDomingoBogota: 4 sitios de llamada, 1 vez cada uno por peticion',
    'src/dashboard/dashboard.service.ts':
      'getRecentActivityAmount: 5 por peticion del panel (take: 5)',
    'src/templates/exports/clientes.template.ts':
      '_COP: no se llama desde ningun sitio; su unica aparicion es su definicion',
  };

  const RAIZ = path.join(__dirname, '..');

  function archivosTs(dir: string, salida: string[] = []): string[] {
    for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
      const completo = path.join(dir, entrada.name);
      if (entrada.isDirectory()) {
        if (entrada.name === 'node_modules' || entrada.name === 'migrations')
          continue;
        archivosTs(completo, salida);
      } else if (
        entrada.name.endsWith('.ts') &&
        !entrada.name.endsWith('.spec.ts')
      ) {
        salida.push(completo);
      }
    }
    return salida;
  }

  it('todos los formateadores viven en el ambito del modulo', () => {
    const archivos = archivosTs(RAIZ);
    const culpables: string[] = [];

    for (const completo of archivos) {
      const relativo = path
        .relative(path.join(RAIZ, '..'), completo)
        .split(path.sep)
        .join('/');
      const fuente = fs.readFileSync(completo, 'utf8');

      fuente.split('\n').forEach((texto, i) => {
        const limpia = texto.trimStart();
        if (limpia.startsWith('*') || limpia.startsWith('//')) return;
        if (!/new Intl\.(DateTimeFormat|NumberFormat)\(/.test(texto)) return;
        // Indentado = dentro de una funcion. En el ambito del modulo empieza
        // en la columna 0, como `const FMT_... = new Intl.DateTimeFormat(`.
        if (!/^\s+/.test(texto)) return;
        if (relativo in CONSENTIDOS) return;
        culpables.push(`${relativo}:${i + 1} -> ${limpia}`);
      });
    }

    const informe = culpables.length
      ? [
          'Estos formateadores se construyen dentro de una funcion. Si el sitio',
          'se llama en un bucle son 7.176 ms y 1.569 MB de memoria NATIVA por',
          'cada 100.000 llamadas, y esa memoria no la ve `heapUsed`:',
          '',
          ...culpables.map((c) => `  - ${c}`),
          '',
          'Subelo a una constante del modulo. Si de verdad se llama una o dos',
          'veces por peticion, CUENTA las llamadas y anadelo a CONSENTIDOS con',
          'esa cuenta escrita.',
        ].join('\n')
      : 'ninguno';

    expect(informe).toBe('ninguno');
  });

  it('la centinela de verdad recorre el backend, no dos archivos', () => {
    /*
     * El piso medido. Sin esto, un `archivosTs` que devolviera una lista corta
     * -o vacia- daria cero culpables y la prueba pasaria sin mirar nada, que es
     * exactamente como esta regla se escapo de `date-utils.ts`.
     */
    const archivos = archivosTs(RAIZ);
    expect(archivos.length).toBeGreaterThan(200);
    const conFormateador = archivos.filter((f) =>
      /new Intl\.(DateTimeFormat|NumberFormat)\(/.test(
        fs.readFileSync(f, 'utf8'),
      ),
    );
    expect(conFormateador.length).toBeGreaterThanOrEqual(5);
  });

  it('los sitios consentidos siguen existiendo', () => {
    /*
     * Una lista de excepciones que nombra archivos que ya no tienen el defecto
     * esconde los que si lo tienen: cada entrada tiene que seguir siendo
     * verdad, o sobra.
     */
    for (const [relativo, porque] of Object.entries(CONSENTIDOS)) {
      const completo = path.join(RAIZ, '..', relativo);
      expect(fs.existsSync(completo)).toBe(true);
      const fuente = fs.readFileSync(completo, 'utf8');
      const tiene = fuente
        .split('\n')
        .some(
          (t) =>
            /new Intl\.(DateTimeFormat|NumberFormat)\(/.test(t) &&
            /^\s+/.test(t) &&
            !t.trimStart().startsWith('*'),
        );
      expect(`${relativo}: ${tiene} (${porque})`).toBe(
        `${relativo}: true (${porque})`,
      );
    }
  });
});
