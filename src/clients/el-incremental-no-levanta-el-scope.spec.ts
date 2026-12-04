import { Test, TestingModule } from '@nestjs/testing';
import { AuditService } from '../audit/audit.service';
import { ConfiguracionService } from '../configuracion/configuracion.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { PrismaService } from '../prisma/prisma.service';
import { ClientsService } from './clients.service';

/**
 * La sincronización incremental NO puede levantar el acotado por ruta.
 *
 * ── El defecto ────────────────────────────────────────────────────────────
 *
 * `getAllClients` construye el `where` partiendo de `collectorClientScope`,
 * que para un COBRADOR y para un SUPERVISOR es exactamente un filtro
 * `asignacionesRuta`: el cobrador ve los clientes de su ruta, el supervisor
 * los de las rutas que lleva.
 *
 * La rama incremental —la que usa la copia offline— borraba ese filtro:
 *
 *     delete (where as Record<string, unknown>).asignacionesRuta;
 *
 * El borrado existe por una razón legítima: con `desde` hay que devolver
 * también los clientes BORRADOS, y un cliente borrado ya no tiene asignación
 * activa, así que el filtro lo escondería y el teléfono nunca se enteraría de
 * que hay que quitarlo de su copia. Pero borrarlo entero se lleva por delante
 * la autorización: la consulta pasa a devolver TODOS los clientes de la
 * empresa.
 *
 * Y no es un caso raro: es el camino normal. La primera sincronización es
 * completa y respeta el scope; de la segunda en adelante todas llevan `desde`.
 * O sea que a partir del segundo arranque, la copia local de un cobrador se
 * llenaba con la cartera entera —nombres, documentos, teléfonos y
 * direcciones de clientes que no son suyos—.
 *
 * ── Qué vigila ────────────────────────────────────────────────────────────
 *
 * Que el `where` de la consulta incremental siga llevando `asignacionesRuta`
 * para los dos roles acotados, y que los borrados sigan llegando. Las dos
 * cosas a la vez, porque arreglar una rompiendo la otra ya pasó.
 */
describe('el incremental no levanta el acotado por ruta', () => {
  let service: ClientsService;
  /** Los `where` con los que se llamó a `findMany`, en orden. */
  let wheres: Record<string, unknown>[];

  const prisma = {
    cliente: {
      count: jest.fn(),
      aggregate: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    aprobacion: { findFirst: jest.fn() },
    asignacionRuta: { findFirst: jest.fn(), aggregate: jest.fn() },
    prestamo: { findMany: jest.fn() },
    pago: { findMany: jest.fn() },
    transaccion: { findMany: jest.fn() },
    ruta: { findUnique: jest.fn() },
    usuario: { findFirst: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClientsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: {} },
        { provide: NotificacionesService, useValue: {} },
        { provide: NotificacionesGateway, useValue: {} },
        { provide: ConfiguracionService, useValue: {} },
      ],
    }).compile();

    service = module.get<ClientsService>(ClientsService);
    jest.clearAllMocks();

    wheres = [];
    prisma.cliente.findMany.mockImplementation(
      (args: { where?: Record<string, unknown> }) => {
        wheres.push(args?.where ?? {});
        return Promise.resolve([]);
      },
    );
    prisma.cliente.count.mockResolvedValue(0);
    prisma.cliente.aggregate.mockResolvedValue({ _count: { id: 0 } });
    prisma.$queryRaw.mockResolvedValue([]);
  });

  const cobrador = { id: 'cob-1', rol: 'COBRADOR' } as const;
  const supervisor = { id: 'sup-1', rol: 'SUPERVISOR' } as const;

  /** El `where` de la consulta paginada de clientes. */
  const whereDeLaConsulta = () => wheres[wheres.length - 1] ?? {};

  it('pagina el delta compuesto sin offset ni ampliar el alcance de clientes vivos', async () => {
    const desde = '2026-01-01T00:00:00.000Z';
    const hasta = '2026-01-02T00:00:00.000Z';
    const filtros = { desde, hasta, cursorId: 'ultimo', page: 3, forCredit: true };
    const respuesta = await service.getAllClients(filtros, cobrador);

    expect(respuesta).toMatchObject({ deltaClientes: { hasta } });
    expect(prisma.cliente.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        orderBy: [{ actualizadoEn: 'asc' }, { id: 'asc' }],
        skip: undefined,
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            expect.objectContaining({ actualizadoEn: { lte: new Date(hasta) } }),
          ]),
        }),
      }),
    );
    expect(JSON.stringify(whereDeLaConsulta())).toContain('cob-1');
  });

  it('recupera IDs faltantes con el alcance vigente, sin depender del cursor', async () => {
    const filtros = { ids: 'cli-1,cli-2', forCredit: true };
    await service.getAllClients(filtros, cobrador);
    expect(whereDeLaConsulta()).toMatchObject({
      id: { in: ['cli-1', 'cli-2'] },
      eliminadoEn: null,
      asignacionesRuta: { some: { activa: true } },
    });
    expect(JSON.stringify(whereDeLaConsulta())).toContain('cob-1');
  });

  it('PISO: sin «desde», el cobrador va acotado a su ruta', async () => {
    /*
     * Si esto fallara, el scope no estaría puesto para empezar y la
     * comprobación siguiente no mediría el levantamiento, sino su ausencia.
     */
    await service.getAllClients({}, cobrador);

    expect(whereDeLaConsulta()).toHaveProperty('asignacionesRuta');
  });

  it('con «desde», el cobrador SIGUE acotado a su ruta', async () => {
    await service.getAllClients(
      { desde: '2026-01-01T00:00:00.000Z' },
      cobrador,
    );

    const where = whereDeLaConsulta();

    /*
     * Esta es la comprobación del defecto. Con el `delete` puesto, `where` no
     * tiene `asignacionesRuta` y la consulta devuelve la cartera completa.
     */
    expect(where).toHaveProperty('asignacionesRuta');
  });

  it('con «desde», el supervisor SIGUE acotado a sus rutas', async () => {
    await service.getAllClients(
      { desde: '2026-01-01T00:00:00.000Z' },
      supervisor,
    );

    expect(whereDeLaConsulta()).toHaveProperty('asignacionesRuta');
  });

  it('y los borrados siguen llegando, que es para lo que existía el borrado', async () => {
    /*
     * La otra mitad. El acotado no puede volver tapando los borrados: un
     * cliente eliminado en el servidor tiene que llegar al teléfono para que
     * lo quite de su copia, y eliminado ya no tiene asignación activa.
     *
     * Por eso lo que se comprueba es que el criterio de «cambiado o borrado
     * después de esa hora» esté presente y que `eliminadoEn: null` NO esté:
     * ese es el filtro que escondería los borrados.
     */
    await service.getAllClients(
      { desde: '2026-01-01T00:00:00.000Z' },
      cobrador,
    );

    const where = whereDeLaConsulta();

    expect(where.eliminadoEn).toBeUndefined();
    expect(JSON.stringify(where)).toContain('eliminadoEn');
  });

  it('el delta trae la ruta, plana, que es lo que arma la jornada sin señal', async () => {
    /*
     * La pantalla del cobrador sin conexión filtra su copia local por
     * `rutaId`. Si el delta no lo trae, cada cliente que llega por un delta
     * se guarda sin ruta y desaparece de la jornada.
     *
     * Y tiene que venir PLANO: el listado completo lo devuelve así, y dos
     * formas para el mismo campo segun el endpoint es el error que ya costó
     * varias pantallas leyendo el campo del otro sitio.
     */
    prisma.cliente.findMany.mockImplementationOnce(
      (args: {
        where?: Record<string, unknown>;
        select?: Record<string, unknown>;
      }) => {
        wheres.push(args?.where ?? {});
        expect(args?.select).toHaveProperty('asignacionesRuta');
        return Promise.resolve([
          {
            id: 'c-1',
            codigo: 'C1',
            dni: '1',
            nombres: 'Ana',
            apellidos: 'Pérez',
            telefono: '3001234567',
            direccion: null,
            correo: null,
            nivelRiesgo: 'VERDE',
            eliminadoEn: null,
            actualizadoEn: new Date(),
            asignacionesRuta: [{ rutaId: 'ruta-9' }],
          },
        ]);
      },
    );

    const r = await service.getAllClients(
      { desde: '2026-01-01T00:00:00.000Z' },
      cobrador,
    );

    const fila = (r as { clientes: Record<string, unknown>[] }).clientes[0];
    expect(fila.rutaId).toBe('ruta-9');
    expect(fila).not.toHaveProperty('asignacionesRuta');
  });

  it('sin asignación activa, la ruta va en null y no en 0 ni en cadena vacía', async () => {
    /*
     * Un cliente movido a otra ruta llega al delta por el acotado relajado,
     * y su asignación con este cobrador ya no está activa. Eso tiene que
     * decir «ya no es de tu ruta», y la forma de decirlo es `null`.
     */
    prisma.cliente.findMany.mockImplementationOnce(() =>
      Promise.resolve([
        {
          id: 'c-2',
          codigo: 'C2',
          dni: '2',
          nombres: 'Luis',
          apellidos: 'Gómez',
          telefono: '3001112222',
          direccion: null,
          correo: null,
          nivelRiesgo: 'VERDE',
          eliminadoEn: null,
          actualizadoEn: new Date(),
          asignacionesRuta: [],
        },
      ]),
    );

    const r = await service.getAllClients(
      { desde: '2026-01-01T00:00:00.000Z' },
      cobrador,
    );

    expect(
      (r as { clientes: Record<string, unknown>[] }).clientes[0].rutaId,
    ).toBeNull();
  });

  it('un administrador no queda acotado por esto', async () => {
    /*
     * El contraste: el acotado es de los dos roles de calle, no de todos. Si
     * el arreglo acotara también al admin, su copia offline se quedaría
     * vacía y el fallo se vería como «no hay clientes».
     */
    await service.getAllClients(
      { desde: '2026-01-01T00:00:00.000Z' },
      { id: 'adm-1', rol: 'ADMIN' },
    );

    expect(whereDeLaConsulta().asignacionesRuta).toBeUndefined();
  });
});
