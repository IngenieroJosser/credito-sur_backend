import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * El login no dice «contraseña incorrecta» cuando no pudo comprobarla.
 *
 * ── Los cinco casos, y por qué importan separados ────────────────────────
 *
 *   401  Credenciales inválidas .... la contraseña está mal. SE COMPROBÓ.
 *   429  Rate limiting ............. demasiados intentos desde esa IP.
 *   503  Saturación temporal ....... el cupo de argon2 no pudo atender.
 *   500  Error interno ............. el hash guardado o la biblioteca fallan.
 *   —    Petición cancelada ........ el cliente ya se fue; no hay a quién
 *                                    contestar.
 *
 * Los tres últimos salían como **401** porque un `.catch(() => false)` y un
 * `catch {}` vacíos se los tragaban. Medido en el contenedor de Render con 16
 * inicios de sesión a la vez: siete fueron rechazados por saturación y los
 * dieciséis respondieron 401. A siete personas con la contraseña correcta se
 * les decía que la tenían mal.
 *
 * Y el daño era doble: el guardia de `rate-limit` devuelve el cupo cuando la
 * respuesta sale bien, pero un 401 cuenta como intento fallido. Así que la
 * saturación del servidor gastaba el cupo de autenticación de la oficina
 * —diez por minuto y por IP, y la oficina entera sale por una sola— y podía
 * dejarla bloqueada de verdad.
 *
 * ── Por qué una comprobación del texto y no solo de comportamiento ───────
 *
 * El comportamiento ya lo cubren `auth.service.spec.ts` —que un 503 y un
 * fallo interno suban en vez de volverse `null`— y
 * `argon2-peticion-abandonada.spec.ts`. Lo que esto vigila es que no vuelva a
 * aparecer un `catch` vacío en el camino de la credencial: eso no se ve en
 * ninguna prueba de comportamiento hasta que alguien lo nota en producción,
 * que es exactamente lo que pasó.
 *
 * El límite, dicho: mira el texto del archivo. Un `catch` que se trague el
 * error de otra forma —reasignando una variable, por ejemplo— no aparece.
 */

const AUTH_SERVICE = join(__dirname, 'auth.service.ts');

/**
 * Quitar comentarios antes de mirar.
 *
 * Sin esto, esta misma centinela se señalaba a sí misma: los comentarios de
 * `validarUsuario` CITAN el código viejo —«aquí había un `.catch(() => false)`
 * y un `catch {}`»— para explicar qué se arregló, y la expresión los contaba
 * como si siguieran ahí. Es el mismo tropiezo que ya costó una corrección en
 * otra centinela de este proyecto.
 */
function sinComentarios(codigo: string): string {
  return codigo
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * El trozo del archivo donde se comprueba la credencial.
 *
 * Acaba en la definición del filtro, no en `async login(`: el filtro está en
 * medio y meterlo dentro hacía que su propia definición contara como un uso.
 */
function cuerpoDeValidarUsuario(): string {
  const fuente = readFileSync(AUTH_SERVICE, 'utf-8');
  const inicio = fuente.indexOf('async validarUsuario(');
  expect(inicio).toBeGreaterThan(-1);

  const fin = fuente.indexOf('private static salvoSiNoSePudoProcesar', inicio);
  expect(fin).toBeGreaterThan(inicio);
  return sinComentarios(fuente.slice(inicio, fin));
}

describe('el login no miente sobre por que fallo', () => {
  it('la centinela esta leyendo el codigo de verdad', () => {
    const cuerpo = cuerpoDeValidarUsuario();

    /*
     * Dos pisos. Si el método se renombrara o la expresión dejara de
     * encajar, lo de abajo pasaría sin haber mirado nada.
     */
    expect(cuerpo.length).toBeGreaterThan(400);
    expect(cuerpo).toContain('verificarHash');

    /*
     * Y que quitar comentarios no se haya comido el código: si
     * `sinComentarios` se pasara de ambicioso, el cuerpo quedaría vacío y
     * todas las comprobaciones de abajo pasarían sin mirar nada.
     */
    expect(cuerpo).toContain('HASH_SENUELO');
    expect(cuerpo).not.toContain('──');
  });

  it('no hay ningun catch vacio en el camino de la credencial', () => {
    const cuerpo = cuerpoDeValidarUsuario();

    /*
     * Las dos formas que había, tal cual estaban:
     *
     *   .catch(() => false)      en el hash señuelo
     *   catch { }                alrededor del bucle
     *
     * La segunda es la peligrosa: un `catch` sin cuerpo convierte CUALQUIER
     * fallo en «contraseña incorrecta», incluido el 503 de saturación.
     */
    const catchVacio = /catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/[^\n]*\s*)*\}/;
    expect(catchVacio.test(cuerpo)).toBe(false);

    const catchQueDevuelveFalso =
      /\.catch\(\s*\(\s*\)\s*=>\s*(?:false|null)\s*\)/;
    expect(catchQueDevuelveFalso.test(cuerpo)).toBe(false);
  });

  it('todo fallo del hash pasa por el mismo filtro', () => {
    const cuerpo = cuerpoDeValidarUsuario();

    /*
     * Los dos sitios que pueden fallar —el hash señuelo y el real— tienen que
     * pasar por `salvoSiNoSePudoProcesar`. Que haya DOS no es casual: es la
     * defensa contra enumeración por tiempo, y si solo uno filtrara, el código
     * de respuesta diría cuáles cuentas existen.
     */
    const apariciones = cuerpo.match(/salvoSiNoSePudoProcesar/g) ?? [];
    expect(apariciones.length).toBe(2);
  });

  it('el filtro distingue los casos, no los agrupa', () => {
    const fuente = readFileSync(AUTH_SERVICE, 'utf-8');
    const inicio = fuente.indexOf('private static salvoSiNoSePudoProcesar');
    expect(inicio).toBeGreaterThan(-1);
    const filtro = fuente.slice(inicio, inicio + 1800);

    // Saturación: sube tal cual.
    expect(filtro).toContain('ServiceUnavailableException');
    // Cliente que se fue: tampoco es una credencial mala.
    expect(filtro).toContain('esPeticionAbandonada');
    // Cualquier otro fallo: error interno, no 401.
    expect(filtro).toContain('InternalServerErrorException');
  });

  it('el senuelo sigue ahi: el coste es el mismo exista o no la cuenta', () => {
    const cuerpo = cuerpoDeValidarUsuario();

    /*
     * La defensa contra enumeración por tiempo. Sin el señuelo, un usuario que
     * no existe se contesta al instante (~0,3 s) y uno que sí existe tarda lo
     * que cueste el hash: esa diferencia delata qué cuentas hay, aunque el
     * mensaje sea idéntico. Ninguno de los cambios de arriba la puede quitar.
     */
    expect(cuerpo).toContain('HASH_SENUELO');
  });
});
