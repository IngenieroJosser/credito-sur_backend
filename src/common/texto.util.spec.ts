import {
  textoDeValor,
  textoRecortado,
  textoComparable,
  repararNombreArchivo,
} from './texto.util';

/**
 * La guarda que evita que un objeto se convierta en "[object Object]".
 *
 * Estaba copiada en siete sitios del backend: el identificador de login, el nombre
 * de usuario, el normalizador de importaciones, el código de ruta, `normalizeUpper`
 * de las reglas de ruta, el `text()` de la plantilla de importables y la validación
 * de alertas. En todos era `String(valor ?? '')` sobre un `unknown`, que es lo que
 * eslint marca con `no-base-to-string`.
 */
describe('textoDeValor', () => {
  it('devuelve el texto tal cual', () => {
    expect(textoDeValor('Ruta Centro')).toBe('Ruta Centro');
  });

  it('acepta numeros: un codigo de una hoja de calculo llega como number', () => {
    expect(textoDeValor(1024)).toBe('1024');
    expect(textoDeValor(0)).toBe('0');
    expect(textoDeValor(-1.5)).toBe('-1.5');
  });

  it('acepta enteros grandes y booleanos', () => {
    expect(textoDeValor(BigInt(90071992547409911n))).toBe('90071992547409911');
    expect(textoDeValor(true)).toBe('true');
    expect(textoDeValor(false)).toBe('false');
  });

  it('null y undefined dan cadena vacia, no "null" ni "undefined"', () => {
    expect(textoDeValor(null)).toBe('');
    expect(textoDeValor(undefined)).toBe('');
  });

  describe('lo que arregla', () => {
    it('un objeto NO se convierte en "[object Object]"', () => {
      // Asi se veia el error: esto es lo que hacia el codigo de antes. El
      // `no-base-to-string` de aqui es justamente lo que se esta demostrando.
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      expect(String({ correo: 'admin' })).toBe('[object Object]');
      expect(textoDeValor({ correo: 'admin' })).toBe('');
    });

    it('un arreglo tampoco se convierte en su lista separada por comas', () => {
      expect(String(['a', 'b'])).toBe('a,b');
      expect(textoDeValor(['a', 'b'])).toBe('');
    });

    it('una funcion tampoco devuelve su codigo fuente', () => {
      expect(textoDeValor(() => 'hola')).toBe('');
    });

    it('un symbol no revienta: `String(symbol)` lanza en algunos contextos', () => {
      expect(textoDeValor(Symbol('x'))).toBe('');
    });
  });
});

describe('textoRecortado', () => {
  it('quita los espacios de los lados', () => {
    expect(textoRecortado('  Ruta Centro  ')).toBe('Ruta Centro');
  });

  it('un valor de solo espacios queda vacio', () => {
    expect(textoRecortado('   ')).toBe('');
  });

  it('un objeto queda vacio, no "[object Object]"', () => {
    expect(textoRecortado({})).toBe('');
  });
});

describe('textoComparable', () => {
  it('pone en mayusculas', () => {
    expect(textoComparable('ruta centro')).toBe('RUTA CENTRO');
  });

  it('quita las tildes: BOGOTA y BOGOTÁ tienen que dar lo mismo', () => {
    expect(textoComparable('Bogotá')).toBe('BOGOTA');
    expect(textoComparable('Bogota')).toBe('BOGOTA');
    expect(textoComparable('Bogotá')).toBe(textoComparable('BOGOTA'));
  });

  it('quita la enie sin romper la letra', () => {
    // La enie se descompone en n + tilde, y al quitar el acento queda la n.
    expect(textoComparable('Muñoz')).toBe('MUNOZ');
  });

  it('recorta y normaliza a la vez', () => {
    expect(textoComparable('  interés simple  ')).toBe('INTERES SIMPLE');
  });

  it('un objeto queda vacio', () => {
    expect(textoComparable({ a: 1 })).toBe('');
  });
});

/**
 * El nombre de un archivo importado llega en UTF-8, pero busboy (detrás de
 * multer) lo lee como latin1 y lo deja como «importaciÃ³n». Aquí se reintenta la
 * lectura latin1→UTF-8 para mostrarlo bien.
 */
describe('repararNombreArchivo', () => {
  it('recupera las tildes de un nombre mal decodificado', () => {
    expect(
      repararNombreArchivo('Credisur importaciÃ³n de producciÃ³n.xlsx'),
    ).toBe('Credisur importación de producción.xlsx');
  });

  it('no toca un nombre que ya venia bien: es idempotente', () => {
    const bien = 'Credisur importación de producción.xlsx';
    expect(repararNombreArchivo(bien)).toBe(bien);
    // Aplicarlo dos veces tampoco lo rompe.
    expect(repararNombreArchivo(repararNombreArchivo(bien))).toBe(bien);
  });

  it('no corrompe un nombre con caracteres fuera de latin1', () => {
    const conEmoji = 'reporte-電器-📦.xlsx';
    expect(repararNombreArchivo(conEmoji)).toBe(conEmoji);
  });

  it('null y undefined dan cadena vacia', () => {
    expect(repararNombreArchivo(null)).toBe('');
    expect(repararNombreArchivo(undefined)).toBe('');
  });
});
