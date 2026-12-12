import * as fs from 'fs';
import * as path from 'path';
import {
  dibujarMarcaDeAgua,
  fmtCopExport,
  fmtFechaExport,
  rellenoSolido,
  rutaDelLogoCorporativo,
} from './maquinaria-export';

/**
 * El defecto que originó este archivo.
 *
 * `getLogoPath` estaba copiada en trece plantillas de exportación. Doce
 * buscaban el logo en `dist/assets` y luego en `src/assets`. La del reporte de
 * gastos buscaba en `public/` y `assets/`, carpetas que no existen en este
 * repositorio, así que devolvía `null` siempre y ese reporte era el único que
 * se imprimía sin logo ni marca de agua.
 *
 * Nadie lo vio porque la función se llamaba igual en los trece sitios.
 */

describe('la ruta del logo corporativo', () => {
  it('encuentra el logo donde el repositorio lo tiene de verdad', () => {
    const ruta = rutaDelLogoCorporativo();
    expect(ruta).not.toBeNull();
    expect(fs.existsSync(ruta!)).toBe(true);
    expect(ruta!.replace(/\\/g, '/')).toMatch(/(dist|src)\/assets\/logo\.png$/);
  });

  it('no busca en public ni en assets, que es donde miraba la copia rota', () => {
    /*
     * Esta es la comprobación al revés: si alguien vuelve a poner esas rutas,
     * la prueba tiene que caerse. Y se apoya en un hecho del repositorio, no
     * en una opinión: esas carpetas no existen.
     */
    expect(fs.existsSync(path.join(process.cwd(), 'public'))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), 'assets'))).toBe(false);
    // `dist/assets` SI es la carpeta correcta; lo que no puede aparecer en la
    // ruta es `public`, que es donde miraba la copia rota.
    expect(rutaDelLogoCorporativo()).not.toMatch(/[/\\]public[/\\]/);
  });
});

describe('la marca de agua', () => {
  function lienzo(ancho = 792, alto = 612) {
    const llamadas: Array<{
      x: number;
      y: number;
      ancho: number;
      ruta: string;
    }> = [];
    const opacidades: number[] = [];
    return {
      llamadas,
      opacidades,
      doc: {
        page: { width: ancho, height: alto },
        save: jest.fn(),
        restore: jest.fn(),
        opacity: jest.fn((v: number) => opacidades.push(v)),
        image: jest.fn(
          (ruta: string, x: number, y: number, o: { width: number }) =>
            llamadas.push({ ruta, x, y, ancho: o.width }),
        ),
      },
    };
  }

  it('centra el logo y usa el 8 % y 300 px de los reportes', () => {
    const { doc, llamadas, opacidades } = lienzo(792, 612);
    dibujarMarcaDeAgua(doc);
    expect(opacidades).toEqual([0.08]);
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0].ancho).toBe(300);
    expect(llamadas[0].x).toBe((792 - 300) / 2);
    expect(llamadas[0].y).toBe((612 - 300) / 2);
    expect(doc.save).toHaveBeenCalledTimes(1);
    expect(doc.restore).toHaveBeenCalledTimes(1);
  });

  it('el contrato puede pedir 5 % y 280 px, que es su diferencia real', () => {
    const { doc, llamadas, opacidades } = lienzo(612, 792);
    dibujarMarcaDeAgua(doc, { opacidad: 0.05, ancho: 280 });
    expect(opacidades).toEqual([0.05]);
    expect(llamadas[0].ancho).toBe(280);
    expect(llamadas[0].x).toBe((612 - 280) / 2);
  });

  it('acepta un tamaño de pagina dado a mano', () => {
    const { doc, llamadas } = lienzo(1, 1);
    dibujarMarcaDeAgua(doc, { anchoDePagina: 612, altoDePagina: 792 });
    expect(llamadas[0].x).toBe((612 - 300) / 2);
    expect(llamadas[0].y).toBe((792 - 300) / 2);
  });

  it('si el logo no se puede dibujar, el reporte sale igual', () => {
    /*
     * Es decorativa. Que PDFKit falle -el documento ya cerrado, la imagen
     * ilegible- no puede tumbar un reporte que por lo demas esta completo.
     */
    const { doc } = lienzo();
    doc.image.mockImplementation(() => {
      throw new Error('el documento ya se cerro');
    });
    expect(() => dibujarMarcaDeAgua(doc)).not.toThrow();
  });
});

describe('los formateadores', () => {
  it('la fecha sale en hora de Bogota', () => {
    // 2026-03-05 a las 02:30 UTC son todavia el 4 en Bogota, y
    // `formatBogotaFecha` no rellena con ceros.
    expect(fmtFechaExport(new Date('2026-03-05T02:30:00Z'))).toBe('4/3/2026');
  });

  it('un texto que no es fecha se imprime tal cual, no como «Invalid Date»', () => {
    expect(fmtFechaExport('sin dato')).toBe('sin dato');
  });

  it('un valor vacio da vacio', () => {
    expect(fmtFechaExport('')).toBe('');
  });

  it('el importe lleva separadores de Colombia y ningun centavo', () => {
    expect(fmtCopExport(1234567)).toBe('$1.234.567');
    expect(fmtCopExport(0)).toBe('$0');
  });

  it('un importe ausente se imprime como cero, no como NaN', () => {
    expect(fmtCopExport(undefined as unknown as number)).toBe('$0');
  });

  it('el relleno de ExcelJS lleva los cuatro niveles que la libreria pide', () => {
    expect(rellenoSolido('FF1A5F8A')).toEqual({
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1A5F8A' },
    });
  });
});
