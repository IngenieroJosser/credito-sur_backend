import { comoDependencia } from './common/testing/dobles';

/**
 * El entorno tiene que poder identificarse, y en producción tiene que negarse.
 *
 * ── Por qué hace falta ────────────────────────────────────────────────────
 *
 * Las pruebas de extremo a extremo registran pagos, cierran rutas y recolectan
 * dinero contra la API de verdad. Lo único que las separaba de producción era
 * el aspecto de la URL, y eso no demuestra nada: una dirección privada de LAN
 * tiene el mismo aspecto en el portátil de quien programa que en el servidor de
 * contingencia de la oficina, que habla con la base de verdad.
 *
 * Así que la comprobación se invierte: el servidor dice quién es, y sólo si
 * alguien lo declaró a mano con `CREDISUR_ENTORNO=pruebas`. En producción esa
 * variable no existe, así que el campo sale `null` y la suite se niega a
 * correr. El valor por omisión es el seguro, que es la única manera de que una
 * guarda sobreviva a un despliegue nuevo.
 *
 * Las constantes del controlador se leen al IMPORTAR el módulo, así que cada
 * caso tiene que volver a importarlo con el entorno ya puesto. Si no, la
 * prueba mediría el entorno del primer `require` y pasaría siempre.
 */

type Health = {
  entorno: string | null;
  baseDeDatos: string | null;
};

function healthCon(entorno: Record<string, string | undefined>): Health {
  const guardado = { ...process.env };
  Object.assign(process.env, entorno);
  for (const [clave, valor] of Object.entries(entorno)) {
    if (valor === undefined) delete process.env[clave];
  }

  let salida: Health;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { HealthController } = require('./health.controller') as {
      HealthController: new (m: unknown) => { check: () => Health };
    };
    const metricas = comoDependencia<{ snapshot: () => object }>({
      snapshot: jest.fn(() => ({})),
    });
    salida = new HealthController(metricas).check();
  });

  process.env = guardado;
  // @ts-expect-error asignada dentro de isolateModules, que es sincrono
  return salida;
}

describe('el entorno se identifica solo cuando alguien lo declara', () => {
  it('sin la variable, no dice nada: ese es el caso de produccion', () => {
    const salida = healthCon({
      CREDISUR_ENTORNO: undefined,
      DATABASE_URL: 'postgresql://usuario:clave@base.produccion.com/credisur',
    });

    expect(salida.entorno).toBeNull();
    // Y tampoco el nombre de la base: en produccion no se regala nada.
    expect(salida.baseDeDatos).toBeNull();
  });

  it('declarado como pruebas, lo dice y enseña contra que base trabaja', () => {
    const salida = healthCon({
      CREDISUR_ENTORNO: 'pruebas',
      DATABASE_URL:
        'postgresql://postgres:postgres@127.0.0.1:5434/credito_sur_test?schema=public',
    });

    expect(salida.entorno).toBe('pruebas');
    expect(salida.baseDeDatos).toBe('credito_sur_test');
  });

  it('normaliza el valor, para que PRUEBAS y «pruebas » sirvan igual', () => {
    expect(healthCon({ CREDISUR_ENTORNO: '  PRUEBAS  ' }).entorno).toBe(
      'pruebas',
    );
  });

  it('una cadena vacia no cuenta como declaracion', () => {
    /*
     * `CREDISUR_ENTORNO=` en un archivo de entorno es facil de dejar a medias,
     * y tiene que valer lo mismo que no ponerlo.
     */
    expect(healthCon({ CREDISUR_ENTORNO: '   ' }).entorno).toBeNull();
  });

  it('nunca expone credenciales ni host, solo el nombre de la base', () => {
    const salida = healthCon({
      CREDISUR_ENTORNO: 'pruebas',
      DATABASE_URL:
        'postgresql://usuario:contrasena-secreta@10.0.0.9:5432/base_de_pruebas',
    });

    expect(salida.baseDeDatos).toBe('base_de_pruebas');
    const texto = JSON.stringify(salida);
    expect(texto).not.toContain('contrasena-secreta');
    expect(texto).not.toContain('usuario');
    expect(texto).not.toContain('10.0.0.9');
  });

  it('una DATABASE_URL ilegible no revienta el health', () => {
    /*
     * El health es lo que mira quien esta de guardia: no puede caerse por un
     * dato mal escrito. Preferible `null` que una excepcion.
     */
    const salida = healthCon({
      CREDISUR_ENTORNO: 'pruebas',
      DATABASE_URL: 'esto no es una url',
    });

    expect(salida.entorno).toBe('pruebas');
    expect(salida.baseDeDatos).toBeNull();
  });
});
