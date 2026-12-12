import { LoansService } from './loans.service';
import {
  comoPrisma,
  dependenciaSinUsar,
  type DobleDePrisma,
  type MetodosDeModelo,
} from '../common/testing/dobles';

/**
 * El delta de créditos va ordenado por `actualizadoEn` ASCENDENTE.
 *
 * ── Por qué el orden es parte del contrato ────────────────────────────────
 *
 * La copia sin conexión pagina por CURSOR: pide `?desde=<última marca
 * recibida>` y avanza sin `skip`. Eso solo funciona si lo que devuelve el
 * servidor es un PREFIJO del delta ordenado por esa misma marca.
 *
 * Con el orden del listado para pantalla —`creadoEn desc`— no lo es: la marca
 * más alta de una página intermedia no dice nada sobre lo que falta, así que
 * un cursor sacado de ahí se salta filas. Y paginar con `skip` sobre un
 * conjunto que cambia mientras se descarga se las salta igual.
 *
 * ── Qué se arregló con esto ───────────────────────────────────────────────
 *
 * La descarga de créditos se quedaba en 100 de 8.000, medido contra el backend
 * real: el controlador recorta el límite a 100 y el cliente pedía 200, así que
 * el bucle «corta si la página trae menos de lo pedido» cortaba siempre en la
 * primera. Con el cursor son 100 lotes y los 8.000.
 *
 * Esta prueba vigila la mitad del servidor: que el orden cambie SOLO con
 * `desde`, para que la pantalla siga viendo lo más reciente primero.
 */
class PrestamosParaPrueba extends LoansService {}

describe('el delta de creditos va ordenado para el cursor', () => {
  /** Captura el `orderBy` con el que se consultó el listado. */
  function montar() {
    const llamadas: Record<string, unknown>[] = [];
    const prestamo: MetodosDeModelo = {
      findMany: jest
        .fn()
        .mockImplementation((args: Record<string, unknown>) => {
          llamadas.push(args);
          return Promise.resolve([]);
        }),
      count: jest.fn().mockResolvedValue(0),
      aggregate: jest.fn().mockResolvedValue({ _sum: {}, _count: { id: 0 } }),
      groupBy: jest.fn().mockResolvedValue([]),
    };
    const vacio: MetodosDeModelo = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      aggregate: jest.fn().mockResolvedValue({ _sum: {}, _count: { id: 0 } }),
      groupBy: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    };
    const doble: DobleDePrisma = {
      prestamo,
      cuota: vacio,
      cliente: vacio,
      pago: vacio,
      ruta: vacio,
      usuario: vacio,
      producto: vacio,
      $queryRaw: jest.fn().mockResolvedValue([]),
    };

    const servicio = new PrestamosParaPrueba(
      comoPrisma(doble),
      dependenciaSinUsar(),
      dependenciaSinUsar(),
      dependenciaSinUsar(),
      dependenciaSinUsar(),
      dependenciaSinUsar(),
      dependenciaSinUsar(),
    );
    /** El `orderBy` del listado: la llamada que lleva `take`. */
    const ordenDelListado = () => {
      const paginada = llamadas.find((a) => 'take' in a);
      return paginada?.orderBy as Record<string, string> | undefined;
    };
    return { servicio, ordenDelListado };
  }

  const actor = { id: 'adm-1', rol: 'ADMIN' } as never;

  it('PISO: sin «desde», el listado sigue ordenado por creadoEn desc', async () => {
    /*
     * El contraste. Si el orden cambiara siempre, la pantalla de créditos
     * pasaría a mostrar primero los más antiguos y nadie lo habría pedido.
     */
    const { servicio, ordenDelListado } = montar();

    await servicio.getAllLoans({ limit: 100, page: 1 }, actor);

    expect(ordenDelListado()).toEqual([{ creadoEn: 'desc' }, { id: 'asc' }]);
  });

  it('con «desde», va por actualizadoEn ascendente', async () => {
    const { servicio, ordenDelListado } = montar();

    await servicio.getAllLoans(
      { limit: 100, page: 1, desde: '2026-01-01T00:00:00.000Z' },
      actor,
    );

    expect(ordenDelListado()).toEqual({ actualizadoEn: 'asc' });
  });

  it('un «desde» que no es fecha no cambia el orden', async () => {
    /*
     * `new Date('vaya')` da `Invalid Date`, y filtrar por eso devolvería
     * cero filas. El servicio ya lo trata como «sin desde»; el orden tiene
     * que ir con esa misma decisión, no por su cuenta.
     */
    const { servicio, ordenDelListado } = montar();

    await servicio.getAllLoans({ limit: 100, page: 1, desde: 'vaya' }, actor);

    expect(ordenDelListado()).toEqual([{ creadoEn: 'desc' }, { id: 'asc' }]);
  });
});
