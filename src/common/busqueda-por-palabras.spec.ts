import {
  normalizarParaBusqueda,
  tokensDeBusqueda,
  tokensNormalizadosDeBusqueda,
} from './busqueda-por-palabras';

describe('búsqueda por palabras — tokens', () => {
  it('parte por espacios y descarta vacíos', () => {
    expect(tokensDeBusqueda('  Rivas   Jesús ')).toEqual(['Rivas', 'Jesús']);
    expect(tokensDeBusqueda('   ')).toEqual([]);
  });
});

describe('normalizarParaBusqueda — igual que busquedaNorm en Postgres', () => {
  it('minúsculas, sin tildes y espacios colapsados', () => {
    expect(normalizarParaBusqueda('  Jesús   Yair ')).toBe('jesus yair');
    expect(normalizarParaBusqueda('Encarnación')).toBe('encarnacion');
    expect(normalizarParaBusqueda('Pingüino Ñuñez')).toBe('pinguino nunez');
  });
});

describe('tokensNormalizadosDeBusqueda', () => {
  it('normaliza cada palabra y conserva el orden', () => {
    expect(tokensNormalizadosDeBusqueda('  Rivas   Jesús ')).toEqual([
      'rivas',
      'jesus',
    ]);
    expect(tokensNormalizadosDeBusqueda('María José')).toEqual([
      'maria',
      'jose',
    ]);
  });

  it('descarta palabras vacías o desmedidas y acota la cantidad', () => {
    expect(tokensNormalizadosDeBusqueda('   ')).toEqual([]);
    const muchas = Array.from({ length: 12 }, (_, i) => `p${i}`).join(' ');
    expect(tokensNormalizadosDeBusqueda(muchas)).toHaveLength(8);
    expect(
      tokensNormalizadosDeBusqueda('x'.repeat(101)),
    ).toEqual([]);
  });
});
