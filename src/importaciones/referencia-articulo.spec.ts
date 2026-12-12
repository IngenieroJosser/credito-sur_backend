import { indexarReferenciasArticulo } from './referencia-articulo';

describe('Referencias históricas de artículos', () => {
  it('prefiere el código exacto, conserva ceros y no elige entre colisiones', () => {
    const resolver = indexarReferenciasArticulo(['00042', '42', '00081', '00081', 'A-09']);
    expect(resolver('42')).toEqual({ codigo: '42', ambiguo: false });
    expect(resolver('00042')).toEqual({ codigo: '00042', ambiguo: false });
    expect(resolver('042')).toEqual({ codigo: '042', ambiguo: true });
    expect(resolver('81')).toEqual({ codigo: '00081', ambiguo: false });
    expect(resolver('A-9')).toEqual({ codigo: 'A-9', ambiguo: false });
  });
});
