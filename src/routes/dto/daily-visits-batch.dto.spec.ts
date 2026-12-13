import { validateSync } from 'class-validator';
import { mensajesEnEspanol } from '../../common/mensajes-de-validacion';
import { DailyVisitsBatchDto } from './daily-visits-batch.dto';

describe('Consulta de visitas por rutas', () => {
  const ruta = '00000000-0000-4000-8000-000000000001';
  const validar = (rutaIds: unknown) => mensajesEnEspanol(
    validateSync(Object.assign(new DailyVisitsBatchDto(), { rutaIds })),
  );

  it('acepta listas de UUID v4 y rechaza un solo identificador incorrecto', () => {
    expect(validar([ruta])).toEqual([]);
    expect(validar([ruta, 'ruta-test-001'])).toEqual([
      'No se pudo identificar una de las rutas. Actualiza la lista e inténtalo de nuevo.',
    ]);
  });

  it('mantiene los límites y no expone propiedades internas', () => {
    for (const invalido of [ruta, [], Array(101).fill(ruta), null]) {
      const mensajes = validar(invalido);
      expect(mensajes.length).toBeGreaterThan(0);
      expect(mensajes.join(' ')).not.toMatch(/rutaIds|each value|must|should/);
    }
  });
});
