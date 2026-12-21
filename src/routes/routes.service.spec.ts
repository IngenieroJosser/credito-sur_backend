import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { RolUsuario } from '@prisma/client';
import {
  ArgsDePrismaEnMock,
  esFiltroDePrisma,
} from '../common/testing/prisma-mock.types';
import { RoutesService } from './routes.service';
import type { AuditService } from '../audit/audit.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import {
  comoDependencia,
  comoPrisma,
  dependenciaSinUsar,
  type DobleDePrisma,
  type MetodosDeModelo,
} from '../common/testing/dobles';

/**
 * Vista del servicio con los metodos PRIVADOS que estas pruebas espian.
 *
 * `jest.spyOn` exige que la propiedad exista en el TIPO, y estos tres son `private`: de
 * ahi salian los diecisiete `service as any`. Nombrarlos aqui no comprueba que sigan
 * existiendo en el servicio, pero si que una prueba no escriba mal el nombre y termine
 * espiando una propiedad inventada, que con `any` pasaba sin una sola queja.
 */
type MetodosPrivadosEspiados = {
  getDailyVisits: (...args: unknown[]) => Promise<unknown>;
  /*
   * La proyeccion de la jornada de UNA ruta a partir de los datos ya cargados.
   * Es el relevo de `getDailyVisits` como fuente del avance del listado: el
   * listado ya no llama al metodo publico por ruta, proyecta desde la carga por
   * pagina. Se espia aqui por lo mismo que se espiaba aquel.
   */
  proyectarVisitas: (...args: unknown[]) => unknown;
  proyectarRutas: (...args: unknown[]) => Promise<unknown>;
  getCierresPendientesRuta: (...args: unknown[]) => Promise<unknown>;
  getCierresPendientesRutasMap: (...args: unknown[]) => Promise<unknown>;
  notificacionesService: { notifyRolesDeduped: jest.Mock };
};

const conPrivados = (servicio: RoutesService) =>
  servicio as unknown as MetodosPrivadosEspiados;

/**
 * El asidero de prueba: expone `getActivacionHoyRutasMap`, que es `protected` en el
 * servicio, con su firma real (`.bind(this)` la hereda).
 */
class RutasParaPrueba extends RoutesService {
  public readonly activacionDeHoy = this.getActivacionHoyRutasMap.bind(this);
}

const makeService = (prisma: DobleDePrisma) => {
  if (prisma) {
    /**
     * `$queryRaw` por omisión: una lista vacía.
     *
     * `getDailyVisits` lo usa para traer, de una sola consulta, la fecha del
     * último pago y el total pagado de cada crédito de la ruta (antes el
     * frontend se bajaba el historial completo para calcularlos). Ninguna de
     * estas pruebas ejercita esa consulta, y sin el doble las nueve que pasan
     * por `getDailyVisits` revientan con «$queryRaw is not a function».
     *
     * Vacío significa «ningún crédito tiene pagos», que es el valor neutro: los
     * dos campos caen a 0, igual que antes de que existieran. Una prueba que
     * quiera el otro caso pone su propio `$queryRaw`.
     */
    if (!prisma.$queryRaw) {
      prisma.$queryRaw = jest.fn().mockResolvedValue([]);
    }

    /*
     * `$transaction` por omision: ejecuta el callback con el propio doble,
     * igual que las pruebas que lo declaran a mano. Se usa cuando el codigo
     * pasa por una transaccion que la prueba no esta vigilando.
     */
    if (!prisma.$transaction) {
      prisma.$transaction = jest.fn().mockImplementation(
        (callback: (tx: DobleDePrisma) => unknown) => callback(prisma),
      );
    }

    /**
     * Valores neutros para los modelos que consulta la carga por lotes.
     *
     * El listado y la jornada se reescribieron para leer por PAGINA en vez de
     * por ruta (`datos-visitas.ts`, `estadisticas-listado.ts`): una consulta
     * por modelo con `rutaId: { in: ids }`. Eso cambia QUE modelos se tocan, no
     * las cifras, y las pruebas de aqui montan su doble a mano, modelo por
     * modelo. Sin estos valores por omision revientan con «Cannot read
     * properties of undefined (reading 'findMany')», que no dice nada de lo que
     * la prueba vigila.
     *
     * Solo se rellena lo que la prueba NO definio, y con el valor neutro de
     * cada cosa: lista vacia significa «no hay jornada / no hay solicitud / no
     * hay cliente regularizado», que es como se comportaba antes.
     *
     * `ruta.findMany` es el unico que no puede ser una lista fija: en
     * `getDailyVisitsBatch` filtra las rutas que el actor puede ver, y devolver
     * `[]` significaria «no ve ninguna». El neutro de verdad es «todas las
     * pedidas son visibles», que es lo que hacia el codigo anterior al no
     * filtrar. Una prueba de alcance por rol pone su propio doble y manda.
     */
    /**
     * De que ruta es cada fila, que antes era implicito.
     *
     * El codigo viejo consultaba POR ruta: todo lo que devolvia una consulta
     * era de esa ruta, y el doble no tenia que decirlo. La carga por lotes pide
     * una vez con `rutaId: { in: ids }` y luego AGRUPA por `rutaId` (los pagos,
     * por `prestamo.rutaId`), asi que necesita ese campo en cada fila. Sin el,
     * `agrupar` revienta con «Cannot read properties of undefined».
     *
     * Esto no inventa datos: rellena la ruta que la propia consulta pidio,
     * que es exactamente la que el codigo anterior daba por sabida. Si una
     * prueba pone su `rutaId` a mano, se respeta.
     */
    const rutaDelWhere = (args: unknown): string | undefined => {
      const where = (
        args as {
          where?: {
            rutaId?: { in?: unknown } | string;
            prestamo?: { rutaId?: { in?: unknown } | string };
          };
        }
      )?.where;
      for (const candidato of [where?.rutaId, where?.prestamo?.rutaId]) {
        if (typeof candidato === 'string') return candidato;
        const dentro = (candidato as { in?: unknown })?.in;
        /*
         * Solo cuando la consulta pide UNA ruta.
         *
         * Con dos o mas en el mismo `in` no hay forma de saber de cual es cada
         * fila, y rellenar con la primera las mete todas en esa ruta: justo el
         * cruce entre rutas que la prueba del cliente compartido vigila. Ahi la
         * prueba tiene que decir el `rutaId` de cada fila.
         */
        if (
          Array.isArray(dentro) &&
          dentro.length === 1 &&
          typeof dentro[0] === 'string'
        )
          return dentro[0];
      }
      return undefined;
    };

    const conRuta = (
      modelo: 'rutaJornada' | 'asignacionRuta' | 'registroVisita' | 'pago',
    ) => {
      const doble = prisma[modelo];
      const original = doble?.findMany;
      if (!doble || typeof original !== 'function') return;
      doble.findMany = jest.fn(async (args: unknown) => {
        const filas = await original(args);
        const ruta = rutaDelWhere(args);
        if (!ruta || !Array.isArray(filas)) return filas;
        return filas.map((fila: Record<string, unknown>) => {
          if (!fila || typeof fila !== 'object') return fila;
          const copia: Record<string, unknown> = { ...fila };
          if (copia.rutaId === undefined) copia.rutaId = ruta;
          if (modelo === 'pago' && copia.prestamo === undefined)
            copia.prestamo = { rutaId: ruta };
          /*
           * Y la ruta de cada credito del cliente.
           *
           * `datos-visitas.ts` vuelve a filtrar en memoria los creditos de la
           * asignacion con `p.rutaId === rutaId`. En produccion eso sobra pero
           * es correcto: el `include` de Prisma trae todos los escalares, asi
           * que `rutaId` viene. Los datos de prueba no lo traen porque antes
           * nadie lo leia, y sin el ese filtro los descarta TODOS y la visita
           * sale vacia.
           *
           * La consulta ya pide `rutaId: { in: ids }` sobre los creditos: todo
           * el que vuelve es de esa ruta. Rellenarlo no inventa nada.
           */
          if (modelo === 'asignacionRuta') {
            /*
             * Y el cliente, si la fila no lo trae.
             *
             * `AsignacionRuta.clienteId` no es opcional y la consulta siempre
             * hace `include: { cliente: ... }`, asi que una fila sin cliente no
             * puede venir de la base. Algunos datos de prueba lo omiten porque
             * el codigo viejo no bajaba por ahi; el nuevo si
             * (`datos-visitas.ts` lee `a.cliente.prestamos`).
             */
            if (copia.cliente === undefined && copia.clienteId !== undefined) {
              copia.cliente = { id: copia.clienteId, prestamos: [] };
            }
            const cliente = copia.cliente as
              { prestamos?: Array<Record<string, unknown>> } | undefined;
            if (cliente && Array.isArray(cliente.prestamos)) {
              copia.cliente = {
                ...cliente,
                prestamos: cliente.prestamos.map((credito) =>
                  credito && credito.rutaId === undefined
                    ? { ...credito, rutaId: ruta }
                    : credito,
                ),
              };
            }
          }
          return copia;
        });
      });
    };

    const idsPedidos = (args: unknown): string[] => {
      const where = (args as { where?: { id?: { in?: unknown } } })?.where;
      const dentro = where?.id?.in;
      return Array.isArray(dentro) ? (dentro as string[]) : [];
    };

    for (const modelo of [
      'rutaJornada',
      'aprobacion',
      'cliente',
      'registroVisita',
      'pago',
      'asignacionRuta',
      'transaccion',
    ] as const) {
      if (!prisma[modelo]) {
        prisma[modelo] = { findMany: jest.fn().mockResolvedValue([]) };
      } else if (!prisma[modelo].findMany) {
        prisma[modelo].findMany = jest.fn().mockResolvedValue([]);
      }
    }

    for (const modelo of [
      'rutaJornada',
      'asignacionRuta',
      'registroVisita',
      'pago',
    ] as const) {
      conRuta(modelo);
    }

    if (!prisma.ruta) {
      prisma.ruta = {
        findMany: jest.fn((args: unknown) =>
          Promise.resolve(idsPedidos(args).map((id) => ({ id }))),
        ),
      };
    } else if (!prisma.ruta.findMany) {
      prisma.ruta.findMany = jest.fn((args: unknown) =>
        Promise.resolve(idsPedidos(args).map((id) => ({ id }))),
      );
    }
    // `Object.values`: indexar un tipo de claves conocidas con un `string` suelto no se
    // puede comprobar, y aqui solo hay que recorrer los modelos.
    for (const model of Object.values(prisma)) {
      if (model && typeof model === 'object') {
        if (model.findUnique && !model.findFirst) {
          model.findFirst = model.findUnique;
        } else if (model.findFirst && !model.findUnique) {
          model.findUnique = model.findFirst;
        }
      }
    }
  }
  return new RutasParaPrueba(
    comoPrisma(prisma),
    // La auditoria no se ejercita en ninguna de estas pruebas.
    dependenciaSinUsar<AuditService>(),
    comoDependencia<NotificacionesGateway>({
      broadcastRutasActualizadas: jest.fn(),
      broadcastDashboardsActualizados: jest.fn(),
      broadcastJornadasActualizadas: jest.fn(),
    }),
    comoDependencia<NotificacionesService>({
      create: jest.fn().mockResolvedValue({}),
      notifyRolesDeduped: jest.fn().mockResolvedValue(undefined),
    }),
  );
};

describe('RoutesService role scoping', () => {
  it('incluye obligaciones pendientes de revisión y excluye préstamos rechazados en daily visits', async () => {
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-provisional',
            ordenVisita: 1,
            cliente: {
              id: 'cliente-provisional',
              codigo: 'C-PROV',
              dni: '111',
              nombres: 'Cliente',
              apellidos: 'Provisional',
              telefono: '300',
              direccion: 'Calle 1',
              nivelRiesgo: 'MINIMO',
              prestamos: [
                {
                  id: 'prestamo-pendiente',
                  numeroPrestamo: 'PEND-1',
                  monto: 300_000,
                  saldoPendiente: 300_000,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 3,
                  estado: 'PENDIENTE_APROBACION',
                  estadoAprobacion: 'PENDIENTE',
                  efectoProvisional: { estado: 'PENDIENTE_REVISION' },
                  cuotas: [
                    {
                      id: 'cuota-pendiente',
                      numeroCuota: 1,
                      fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
                      fechaVencimientoProrroga: null,
                      fechaPago: null,
                      monto: 100_000,
                      montoPagado: 0,
                      estado: 'PENDIENTE',
                    },
                  ],
                },
                {
                  id: 'prestamo-rechazado',
                  numeroPrestamo: 'RECH-1',
                  monto: 600_000,
                  saldoPendiente: 600_000,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 3,
                  estado: 'PENDIENTE_APROBACION',
                  estadoAprobacion: 'RECHAZADO',
                  cuotas: [
                    {
                      id: 'cuota-rechazada',
                      numeroCuota: 1,
                      fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
                      fechaVencimientoProrroga: null,
                      fechaPago: null,
                      monto: 200_000,
                      montoPagado: 0,
                      estado: 'PENDIENTE',
                    },
                  ],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-12',
    );

    expect(resultado.resumen.meta).toBe(100_000);
    expect(resultado.resumen.total).toBe(1);
    expect(resultado.obligaciones).toHaveLength(1);
    expect(resultado.obligaciones[0]).toMatchObject({
      prestamoId: 'prestamo-pendiente',
      montoMetaOperativaPendiente: 100_000,
      esProvisional: true,
      estadoAprobacion: 'PENDIENTE',
      estadoEfectoProvisional: 'PENDIENTE_REVISION',
      etiquetaRevision: 'Pendiente de revisión',
    });
    expect(resultado.obligaciones).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ prestamoId: 'prestamo-rechazado' }),
      ]),
    );
  });

  it('rejects a collector requesting assigned credits for another collector', async () => {
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.listarCreditosAsignadosACobrador('cobrador-ajeno', {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(prisma.asignacionRuta.findMany).not.toHaveBeenCalled();
  });

  it('allows supervisors to request assigned credits for a collector', async () => {
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.listarCreditosAsignadosACobrador('cobrador-1', {
        id: 'supervisor-1',
        rol: RolUsuario.SUPERVISOR,
      }),
    ).resolves.toEqual({ cobradorId: 'cobrador-1', total: 0, data: [] });

    expect(prisma.asignacionRuta.findMany).toHaveBeenCalled();
  });

  it('forces route list queries from collectors to their own user id', async () => {
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const service = makeService(prisma);

    await service.findAll(
      { cobradorId: 'cobrador-ajeno', take: 10 },
      {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      },
    );

    expect(prisma.ruta.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eliminadoEn: null,
          cobradorId: 'cobrador-propio',
        }),
      }),
    );
    expect(prisma.ruta.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        eliminadoEn: null,
        cobradorId: 'cobrador-propio',
      }),
    });
  });

  it('forces route list queries from supervisors to assigned routes only', async () => {
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const service = makeService(prisma);

    await service.findAll(
      { supervisorId: 'supervisor-ajeno', take: 10 },
      {
        id: 'supervisor-propio',
        rol: RolUsuario.SUPERVISOR,
      },
    );

    expect(prisma.ruta.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eliminadoEn: null,
          supervisorId: 'supervisor-propio',
        }),
      }),
    );
    expect(prisma.ruta.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        eliminadoEn: null,
        supervisorId: 'supervisor-propio',
      }),
    });
  });

  it('deja que el coordinador vea todas las rutas, sin filtrar por supervisor', async () => {
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const service = makeService(prisma);

    await service.findAll(
      { take: 10 },
      {
        id: 'coordinador-propio',
        rol: RolUsuario.COORDINADOR,
      },
    );

    // Decisión de producto: a diferencia de supervisor y cobrador, el
    // coordinador tiene visibilidad total sobre las rutas.
    const argumentos = prisma.ruta.findMany.mock.calls[0][0];
    expect(argumentos.where).toEqual({ eliminadoEn: null });
    expect(argumentos.where).not.toHaveProperty('supervisorId');
    expect(argumentos.where).not.toHaveProperty('cobradorId');
  });

  it('usa el resumen operativo diario como fuente de verdad para el avance del listado', async () => {
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'ruta-1',
            nombre: 'Ruta Centro',
            codigo: 'RT-1',
            activa: true,
            cobrador: {
              nombres: 'Cobrador',
              apellidos: 'Prueba',
            },
            supervisor: null,
            asignaciones: [
              {
                clienteId: 'cliente-1',
                creadoEn: new Date(),
                cliente: {
                  id: 'cliente-1',
                  nombres: 'Cliente',
                  apellidos: 'Prueba',
                  dni: '123',
                },
              },
            ],
            _count: { asignaciones: 1, gastos: 0 },
          },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([{ clienteId: 'cliente-1' }]),
        count: jest.fn().mockResolvedValue(0),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      prestamo: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // El listado consulta la activacion del dia de todas las rutas de una vez:
      // las cajas de ruta y las transacciones ACTIVACION_RUTA de hoy.
      caja: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      transaccion: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = makeService(prisma);
    jest
      .spyOn(conPrivados(service), 'getCierresPendientesRutasMap')
      .mockResolvedValue(new Map());
    /*
     * Se espia la PROYECCION, no `getDailyVisits`.
     *
     * Antes el listado llamaba a `getDailyVisits` una vez por ruta y esta
     * prueba doblaba ese metodo. El refactor lo quito: ahora proyecta desde la
     * carga por pagina. Doblar la proyeccion mantiene exactamente lo que la
     * prueba vigila —que el avance del listado SALGA del resumen operativo y no
     * de un recuento propio— contra el mecanismo que hay.
     *
     * El fixture trae solo las dos cifras que esta prueba mira: la respuesta
     * real tiene treinta campos y rellenarlos aqui no diria nada.
     */
    jest.spyOn(conPrivados(service), 'proyectarVisitas').mockReturnValue({
      resumen: { recaudoOperativo: 1_043_330, meta: 1_555_331 },
      visitas: [],
    });

    const resultado = await service.findAll({ take: 10 });
    const ruta = resultado.data[0];

    expect(ruta.cobranzaDelDia).toBe(1_043_330);
    expect(ruta.metaDelDia).toBe(1_555_331);
    expect(ruta.avanceDiario).toBe(67.08);
    /*
     * Y no recuenta por su cuenta.
     *
     * ── Por qué cambió el indicio (2026-12-03) ────────────────────────────
     *
     * Aqui se afirmaba que `prestamo.findMany` NUNCA se llamara con
     * `where.clienteId.in`, porque esa era la forma vieja de recontar la meta:
     * pedir los creditos de la ruta por lista de clientes y rehacerla ahi. Dos
     * cifras para la misma ruta segun donde se mirara.
     *
     * El listado ya no pide la jornada con un `include` anidado —el motor de
     * Prisma se comia 2,4 GB armandolo—, sino con cuatro consultas planas, y
     * una de ellas es exactamente `prestamo.findMany` por lista de clientes.
     * O sea que ese indicio ya no distingue RECONTAR de CARGAR, y mantenerlo
     * seria prohibir la carga.
     *
     * Lo que vigila de verdad son las TRES afirmaciones de arriba: las cifras
     * del listado tienen que ser las del resumen operativo doblado, al peso. Un
     * recuento propio daria otro numero y las tres fallarian. El indicio que se
     * conserva es el que sigue siendo inequivoco: pedir el CONTEO de
     * asignaciones no tiene ningun uso legitimo aqui.
     */
    expect(prisma.asignacionRuta.count).not.toHaveBeenCalled();
  });

  it('rechaza un resumen incompleto en vez de presentar una ruta con cifras cero', async () => {
    const prisma = {
      ruta: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'norte', asignaciones: [{ clienteId: 'c1' }] },
          ]),
        count: jest.fn().mockResolvedValue(1),
      },
      caja: { findMany: jest.fn().mockResolvedValue([]) },
      transaccion: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = makeService(prisma);
    jest
      .spyOn(conPrivados(service), 'getCierresPendientesRutasMap')
      .mockResolvedValue(new Map());
    jest
      .spyOn(conPrivados(service), 'proyectarRutas')
      .mockResolvedValue(new Map());
    await expect(service.findAll({ take: 10 })).rejects.toThrow(
      InternalServerErrorException,
    );
    await expect(service.findAll({ take: 10 })).rejects.toThrow(
      'No se pudo calcular el resumen operativo',
    );
  });

  it('consulta las visitas una vez y mantiene la ausencia en su propia ruta', async () => {
    const rutas = ['norte', 'sur'].map((id) => ({
      id,
      activa: true,
      cobrador: { nombres: 'Ana', apellidos: 'Test' },
      asignaciones: [{ clienteId: 'compartido', creadoEn: new Date() }],
    }));
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue(rutas),
        count: jest.fn().mockResolvedValue(2),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([
          {
            /*
             * La ausencia es de «sur», la SEGUNDA ruta, a proposito.
             *
             * Con el registro en «norte» esta prueba pasaba en verde incluso
             * con el agrupado roto: comprobado metiendo el defecto
             * `agrupar(registros, () => ids[0])`, que mete todo en la primera
             * ruta. Como «norte» ES la primera, el resultado coincidia con el
             * correcto y la prueba no veia nada. Poniendolo en la segunda,
             * cualquier fallo de «todo a la primera» se cae.
             */
            rutaId: 'sur',
            clienteId: 'compartido',
            estadoVisita: 'ausente',
          },
        ]),
      },
      pago: { findMany: jest.fn().mockResolvedValue([]) },
      prestamo: { findMany: jest.fn().mockResolvedValue([]) },
      caja: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = makeService(prisma);
    jest
      .spyOn(conPrivados(service), 'getCierresPendientesRutasMap')
      .mockResolvedValue(new Map());
    // Se deja pasar la proyeccion de verdad y solo se CAPTURA con que datos la
    // llaman: lo que se vigila es el reparto por ruta, no lo que proyecta.
    const espiaProyeccion = jest.spyOn(
      conPrivados(service),
      'proyectarVisitas',
    );
    await service.findAll({ take: 2 });
    // Ambas rutas caben en el lote compacto, incluso si comparten un cliente.
    expect(prisma.registroVisita.findMany).toHaveBeenCalledTimes(1);
    expect(
      prisma.registroVisita.findMany.mock.calls.map(([c]) => c.where.rutaId.in),
    ).toEqual([['norte', 'sur']]);
    /*
     * Y la ausencia se queda en SU ruta.
     *
     * Antes esto se veia en los filtros de `prestamo.findMany`: el listado
     * recontaba la meta por ruta con una lista de clientes, y para «norte» esa
     * lista salia vacia —el ausente excluido— y para «sur» traia al compartido.
     * El refactor quito ese recuento: ahora una sola consulta trae los
     * registros de las dos rutas y el codigo los AGRUPA por `rutaId`.
     *
     * Ahi es donde un lote puede cruzar las rutas, asi que la prueba mira justo
     * esa agrupación: la ausencia solo llega a «sur». El cliente debe seguir
     * disponible en «norte».
     */
    const registrosPorRuta = new Map<string, unknown[]>(
      espiaProyeccion.mock.calls.map(([rutaId, , datos]) => [
        String(rutaId),
        (datos as { registrosVisitas?: unknown[] })?.registrosVisitas ?? [],
      ]),
    );

    expect(registrosPorRuta.get('sur')).toEqual([
      expect.objectContaining({
        clienteId: 'compartido',
        estadoVisita: 'ausente',
      }),
    ]);
    expect(registrosPorRuta.get('norte')).toEqual([]);
  });

  it('el tamaño de página interno no toca la paginación pública ni omite rutas', async () => {
    /*
     * La pregunta, planteada al revisar el arreglo de memoria: ¿«una ruta por
     * página» es interno, o cambió el contrato de la API?
     *
     * Es interno. `porPagina` solo parte la lista de rutas que se proyectan
     * dentro de `proyectarRutas`; el `take`/`skip` público sigue viniendo del
     * DTO y `meta` sigue diciendo lo mismo. Esta prueba lo fija, porque es
     * exactamente el tipo de cambio que se cuela sin que nada falle: las
     * tarjetas saldrían bien y la paginación mal.
     *
     * Y lo segundo que fija: que NINGUNA ruta se quede sin proyección. El
     * servicio avisa con `logger.error` cuando una ruta con clientes no
     * vuelve de la proyección; aquí se exige que ese aviso no aparezca.
     */
    const ids = ['r1', 'r2', 'r3'];
    const rutas = ids.map((id, i) => ({
      id,
      activa: true,
      cobrador: { nombres: 'Ana', apellidos: 'Test' },
      asignaciones: Array.from({ length: i === 1 ? 2000 : 3000 }, (_, j) => ({
        clienteId: `cli-${id}-${j}`, creadoEn: new Date(),
      })),
    }));
    const prisma = {
      ruta: {
        findMany: jest.fn().mockResolvedValue(rutas),
        count: jest.fn().mockResolvedValue(37),
      },
      cuota: { groupBy: jest.fn().mockResolvedValue([]) },
      registroVisita: { findMany: jest.fn().mockResolvedValue([]) },
      pago: { findMany: jest.fn().mockResolvedValue([]) },
      prestamo: { findMany: jest.fn().mockResolvedValue([]) },
      caja: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = makeService(prisma);
    jest
      .spyOn(conPrivados(service), 'getCierresPendientesRutasMap')
      .mockResolvedValue(new Map());
    // El logger es privado y no esta en `MetodosPrivadosEspiados`: se espia
    // por el objeto, que es lo que esta prueba necesita observar.
    const avisos = jest
      .spyOn(
        (service as unknown as { logger: { error: (m: string) => void } })
          .logger,
        'error',
      )
      .mockImplementation(() => undefined);

    const respuesta = (await service.findAll({ take: 3, skip: 12 })) as {
      data: { id: string }[];
      meta: { total: number; take: number; skip: number };
    };

    // El contrato público, intacto.
    expect(respuesta.meta).toEqual({ total: 37, take: 3, skip: 12 });
    expect(respuesta.data.map((r) => r.id)).toEqual(ids);
    // Y la consulta pública sigue pidiendo lo que le dijeron, no de una en una.
    expect(prisma.ruta.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3, skip: 12 }),
    );
    expect(
      prisma.registroVisita.findMany.mock.calls.map(([c]) => c.where.rutaId.in),
    ).toEqual([['r1', 'r2'], ['r3']]);
    // Ninguna ruta se quedó sin proyección.
    expect(avisos).not.toHaveBeenCalled();
  });

  it('limits route detail for supervisors to assigned routes only', async () => {
    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.findOne('ruta-ajena', {
        id: 'supervisor-propio',
        rol: RolUsuario.SUPERVISOR,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.ruta.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'ruta-ajena',
          eliminadoEn: null,
          supervisorId: 'supervisor-propio',
        }),
      }),
    );
  });

  it('rejects a collector requesting daily visits for a route they do not own', async () => {
    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.getDailyVisits('ruta-ajena', undefined, {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(prisma.ruta.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'ruta-ajena',
        eliminadoEn: null,
        cobradorId: 'cobrador-propio',
      },
      select: { id: true },
    });
    expect(prisma.asignacionRuta.findMany).not.toHaveBeenCalled();
  });

  it('reconstruye la meta de una jornada cuando un ausente registra pago despues', async () => {
    const fechaPago = new Date('2026-06-03T15:00:00.000Z');
    const fechaCuota = new Date('2026-06-03T12:00:00.000Z');
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-pendiente',
            ordenVisita: 1,
            cliente: {
              id: 'cliente-pendiente',
              codigo: 'C001',
              dni: '111',
              nombres: 'Cliente',
              apellidos: 'Pendiente',
              telefono: '300',
              direccion: 'Calle 1',
              nivelRiesgo: 'MINIMO',
              prestamos: [
                {
                  id: 'prestamo-pendiente',
                  numeroPrestamo: 'P-1',
                  monto: 564_998,
                  saldoPendiente: 564_998,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 1,
                  estado: 'ACTIVO',
                  cuotas: [
                    {
                      id: 'cuota-pendiente-1',
                      numeroCuota: 1,
                      fechaVencimiento: new Date('2026-06-02T12:00:00.000Z'),
                      fechaVencimientoProrroga: null,
                      fechaPago: null,
                      monto: 282_499,
                      montoPagado: 0,
                      estado: 'PENDIENTE',
                    },
                    {
                      id: 'cuota-pendiente-2',
                      numeroCuota: 2,
                      fechaVencimiento: fechaCuota,
                      fechaVencimientoProrroga: null,
                      fechaPago: null,
                      monto: 282_499,
                      montoPagado: 0,
                      estado: 'PENDIENTE',
                    },
                  ],
                },
              ],
            },
          },
          {
            id: 'asig-ausente-pagado',
            ordenVisita: 2,
            cliente: {
              id: 'cliente-ausente-pagado',
              codigo: 'C002',
              dni: '222',
              nombres: 'Cliente',
              apellidos: 'Ausente',
              telefono: '301',
              direccion: 'Calle 2',
              nivelRiesgo: 'MINIMO',
              prestamos: [
                {
                  id: 'prestamo-pagado',
                  numeroPrestamo: 'P-2',
                  monto: 425_335,
                  saldoPendiente: 0,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 1,
                  estado: 'PAGADO',
                  cuotas: [
                    {
                      id: 'cuota-pagada',
                      numeroCuota: 1,
                      fechaVencimiento: fechaCuota,
                      fechaVencimientoProrroga: null,
                      fechaPago,
                      monto: 425_335,
                      montoPagado: 425_335,
                      estado: 'PAGADA',
                    },
                  ],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([
          {
            clienteId: 'cliente-ausente-pagado',
            estadoVisita: 'ausente',
            notas: 'No estaba en casa',
          },
        ]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([
          {
            clienteId: 'cliente-ausente-pagado',
            montoTotal: 425_335,
            fechaPago,
            fechaOperativaRuta: null,
            origenGestion: null,
          },
        ]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-03',
    );

    expect(resultado.resumen.recaudoOperativo).toBe(425_335);
    expect(resultado.resumen.meta).toBe(707_834);
    expect(resultado.resumen.efectividad).toBe(60.1);
    expect(resultado.obligaciones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          prestamoId: 'prestamo-pendiente',
          montoMetaOperativaPendiente: 282_499,
        }),
        // La meta del día no baja porque el cliente haya pagado: el resumen
        // de arriba (707.834) es justamente la suma de estas dos metas.
        expect.objectContaining({
          prestamoId: 'prestamo-pagado',
          montoMetaOperativaPendiente: 425_335,
          recaudadoDelDia: 425_335,
        }),
      ]),
    );
    expect(resultado.visitas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cliente: expect.objectContaining({ id: 'cliente-ausente-pagado' }),
          estadoVisita: 'ausente',
          recaudadoDelDia: 425_335,
        }),
      ]),
    );
  });

  it('mantiene como cuota objetivo historica la cuota cubierta por el pago de la jornada', async () => {
    const fechaConsulta = new Date('2026-06-05T12:00:00.000Z');
    const fechaPago = new Date('2026-06-06T15:00:00.000Z');
    const cuotaPagada = {
      id: 'cuota-3',
      numeroCuota: 3,
      fechaVencimiento: new Date('2026-06-04T12:00:00.000Z'),
      fechaVencimientoProrroga: null,
      fechaPago,
      monto: 916_664,
      montoPagado: 916_664,
      estado: 'PAGADA',
    };
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-juan',
            ordenVisita: 1,
            cliente: {
              id: 'cliente-juan',
              codigo: 'C003',
              dni: '333',
              nombres: 'Juan Camilo',
              apellidos: 'Marrugo',
              telefono: '302',
              direccion: 'Calle 3',
              nivelRiesgo: 'MINIMO',
              prestamos: [
                {
                  id: 'prestamo-juan',
                  numeroPrestamo: 'P-3',
                  monto: 5_500_000,
                  saldoPendiente: 3_666_672,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 12,
                  estado: 'ACTIVO',
                  cuotas: [
                    cuotaPagada,
                    {
                      id: 'cuota-4',
                      numeroCuota: 4,
                      fechaVencimiento: fechaConsulta,
                      fechaVencimientoProrroga: null,
                      fechaPago: null,
                      monto: 458_332,
                      montoPagado: 0,
                      estado: 'PENDIENTE',
                    },
                  ],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([
          {
            clienteId: 'cliente-juan',
            prestamoId: 'prestamo-juan',
            montoTotal: 916_664,
            fechaPago,
            fechaOperativaRuta: '2026-06-05',
            origenGestion: 'CIERRE_PENDIENTE',
            metodoPago: 'EFECTIVO',
            detalles: [
              {
                monto: 916_664,
                cuota: cuotaPagada,
              },
            ],
          },
        ]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-05',
    );

    expect(resultado.visitas[0]).toEqual(
      expect.objectContaining({
        recaudadoDelDia: 916_664,
        cuotaObjetivo: expect.objectContaining({
          id: 'cuota-3',
          numeroCuota: 3,
          saldoExigibleEnFechaOperativa: 0,
          cubiertaPorPagoJornada: true,
        }),
        cuotaObjetivoId: 'cuota-3',
      }),
    );
  });

  it('mantiene saldo y acciones disponibles cuando el pago regularizado es parcial', async () => {
    const fechaConsulta = new Date('2026-06-08T12:00:00.000Z');
    const fechaPago = new Date('2026-06-11T15:00:00.000Z');
    const cuotaParcial = {
      id: 'cuota-6',
      numeroCuota: 6,
      fechaVencimiento: fechaConsulta,
      fechaVencimientoProrroga: null,
      fechaPago: null,
      monto: 458_332,
      montoPagado: 20_000,
      estado: 'PARCIAL',
    };
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-juan',
            ordenVisita: 1,
            cliente: {
              id: 'cliente-juan',
              codigo: 'C003',
              dni: '333',
              nombres: 'Juan Camilo',
              apellidos: 'Marrugo',
              telefono: '302',
              direccion: 'Calle 3',
              nivelRiesgo: 'MINIMO',
              prestamos: [
                {
                  id: 'prestamo-juan',
                  numeroPrestamo: 'P-3',
                  monto: 5_500_000,
                  saldoPendiente: 3_188_340,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 12,
                  estado: 'ACTIVO',
                  cuotas: [cuotaParcial],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([
          {
            clienteId: 'cliente-juan',
            prestamoId: 'prestamo-juan',
            montoTotal: 20_000,
            fechaPago,
            fechaOperativaRuta: '2026-06-08',
            origenGestion: 'CIERRE_PENDIENTE',
            metodoPago: 'EFECTIVO',
            detalles: [
              {
                monto: 20_000,
                cuota: cuotaParcial,
              },
            ],
          },
        ]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-08',
    );

    expect(resultado.resumen.recaudoOperativo).toBe(20_000);
    expect(resultado.resumen.meta).toBe(458_332);
    expect(resultado.visitas[0]).toEqual(
      expect.objectContaining({
        recaudadoDelDia: 20_000,
        cuotaObjetivo: expect.objectContaining({
          id: 'cuota-6',
          numeroCuota: 6,
          saldoExigibleEnFechaOperativa: 438_332,
          cubiertaPorPagoJornada: false,
          puedePagar: true,
          puedeReprogramar: true,
          motivoBloqueoPago: null,
        }),
      }),
    );
  });

  it('mantiene la cuota reprogramada de la jornada aunque el préstamo ya apunte a otra cuota', async () => {
    const cuotaPagadaAnterior = {
      id: 'cuota-7',
      numeroCuota: 7,
      fechaVencimiento: new Date('2026-06-09T12:00:00.000Z'),
      fechaVencimientoProrroga: null,
      fechaPago: new Date('2026-06-10T16:00:00.000Z'),
      monto: 43_333,
      montoPagado: 43_333,
      estado: 'PAGADA',
    };
    const cuotaReprogramada = {
      id: 'cuota-8',
      numeroCuota: 8,
      fechaVencimiento: new Date('2026-06-10T12:00:00.000Z'),
      fechaVencimientoProrroga: new Date('2026-06-11T12:00:00.000Z'),
      fechaPago: null,
      monto: 43_333,
      montoPagado: 0,
      estado: 'PRORROGADA',
    };
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-epifanio',
            ordenVisita: 4,
            cliente: {
              id: 'cliente-epifanio',
              codigo: 'C002',
              dni: '222',
              nombres: 'Epifanio',
              apellidos: 'Mena',
              telefono: '311',
              direccion: 'Barrio Playita',
              nivelRiesgo: 'MINIMO',
              prestamos: [
                {
                  id: 'prestamo-epifanio',
                  numeroPrestamo: 'ART-000002',
                  monto: 2_600_000,
                  saldoPendiente: 2_296_669,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 60,
                  estado: 'ACTIVO',
                  cuotas: [cuotaPagadaAnterior, cuotaReprogramada],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([
          {
            rutaId: 'ruta-1',
            clienteId: 'cliente-epifanio',
            prestamoId: 'prestamo-epifanio',
            cobradorId: 'cobrador-1',
            fechaVisita: '2026-06-10',
            estadoVisita: 'reprogramado',
            notas:
              'Reprogramación solicitada desde cierre pendiente: Reprogramación solicitada',
          },
        ]),
      },
      aprobacion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'aprobacion-epifanio',
            referenciaId: 'cuota-8',
            estado: 'PENDIENTE',
            creadoEn: new Date('2026-06-11T08:32:00.000Z'),
            datosSolicitud: {
              prestamoId: 'prestamo-epifanio',
              cuotaId: 'cuota-8',
              clienteId: 'cliente-epifanio',
              numeroCuota: 8,
              fechaOperativaRuta: '2026-06-10',
              fechaVencimientoOriginal: '2026-06-10T12:00:00.000-05:00',
              nuevaFecha: '2026-06-11',
              montoCuota: 43_333,
            },
          },
        ]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-10',
    );

    expect(resultado.resumen.visitados).toBe(1);
    expect(prisma.aprobacion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tipoAprobacion: 'REPROGRAMACION_CUOTA',
          estado: { in: ['PENDIENTE', 'APROBADO'] },
        }),
      }),
    );
    expect(resultado.visitas[0]).toEqual(
      expect.objectContaining({
        estadoVisita: 'reprogramado',
        cuotaObjetivo: expect.objectContaining({
          id: 'cuota-8',
          numeroCuota: 8,
          esCuotaReprogramadaJornada: true,
          nuevaFechaReprogramada: '2026-06-11',
          saldoExigibleEnFechaOperativa: 0,
          motivoBloqueoPago:
            'La cuota fue reprogramada desde esta jornada pendiente.',
        }),
        cuotaObjetivoId: 'cuota-8',
      }),
    );
  });

  it('muestra como reprogramado un cliente de ruta actual aunque la cuota ya se haya movido al futuro', async () => {
    const cuotaReprogramada = {
      id: 'cuota-8',
      numeroCuota: 8,
      fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
      fechaVencimientoProrroga: new Date('2026-06-13T12:00:00.000Z'),
      fechaPago: null,
      monto: 86_666,
      montoPagado: 0,
      estado: 'PRORROGADA',
    };
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-epifanio',
            ordenVisita: 4,
            cliente: {
              id: 'cliente-epifanio',
              codigo: 'C002',
              dni: '222',
              nombres: 'Epifanio',
              apellidos: 'Mena',
              telefono: '311',
              direccion: 'Barrio Playita',
              nivelRiesgo: 'LEVE',
              prestamos: [
                {
                  id: 'prestamo-epifanio',
                  numeroPrestamo: 'ART-000002',
                  monto: 2_600_000,
                  saldoPendiente: 2_296_669,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 60,
                  estado: 'ACTIVO',
                  cuotas: [cuotaReprogramada],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      aprobacion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'aprobacion-epifanio',
            referenciaId: 'cuota-8',
            estado: 'APROBADO',
            creadoEn: new Date('2026-06-12T15:00:00.000Z'),
            datosSolicitud: {
              prestamoId: 'prestamo-epifanio',
              cuotaId: 'cuota-8',
              clienteId: 'cliente-epifanio',
              numeroCuota: 8,
              fechaGestionOriginal: '2026-06-12',
              fechaVencimientoOriginal: '2026-06-12T12:00:00.000-05:00',
              nuevaFecha: '2026-06-13',
              motivo: 'Cliente pidió pagar mañana',
              montoCuota: 86_666,
            },
          },
        ]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-12',
    );

    expect(resultado.totalVisitas).toBe(1);
    expect(resultado.resumen.meta).toBe(0);
    expect(resultado.resumen.visitados).toBe(1);
    expect(resultado.visitas[0]).toEqual(
      expect.objectContaining({
        estadoVisita: 'reprogramado',
        cuotaObjetivo: expect.objectContaining({
          id: 'cuota-8',
          numeroCuota: 8,
          saldoExigibleEnFechaOperativa: 0,
          esCuotaReprogramadaJornada: true,
          nuevaFechaReprogramada: '2026-06-13',
        }),
      }),
    );
  });

  it('no propaga una reprogramación a otros créditos activos del mismo cliente', async () => {
    const cuotaCreditoViejo = {
      id: 'cuota-vieja-8',
      numeroCuota: 8,
      fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
      fechaVencimientoProrroga: null,
      fechaPago: null,
      monto: 86_666,
      montoPagado: 0,
      estado: 'VENCIDA',
    };
    const cuotaCreditoNuevo = {
      id: 'cuota-nueva-1',
      numeroCuota: 1,
      fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
      fechaVencimientoProrroga: null,
      fechaPago: null,
      monto: 33_333,
      montoPagado: 0,
      estado: 'PENDIENTE',
    };
    const prisma = {
      asignacionRuta: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'asig-epifanio',
            ordenVisita: 4,
            cliente: {
              id: 'cliente-epifanio',
              codigo: 'C002',
              dni: '222',
              nombres: 'Epifanio',
              apellidos: 'Mena',
              telefono: '311',
              direccion: 'Barrio Playita',
              nivelRiesgo: 'LEVE',
              prestamos: [
                {
                  id: 'prestamo-viejo',
                  numeroPrestamo: 'ART-000002',
                  monto: 2_600_000,
                  saldoPendiente: 2_296_669,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 60,
                  estado: 'ACTIVO',
                  cuotas: [cuotaCreditoViejo],
                },
                {
                  id: 'prestamo-nuevo',
                  numeroPrestamo: 'ART-000003',
                  monto: 2_000_000,
                  saldoPendiente: 2_000_000,
                  frecuenciaPago: 'DIARIO',
                  cantidadCuotas: 60,
                  estado: 'ACTIVO',
                  cuotas: [cuotaCreditoNuevo],
                },
              ],
            },
          },
        ]),
      },
      registroVisita: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `cargarVisitas` suma el total de la deuda con un `groupBy` cuando el
      // listado trae las cuotas acotadas por fecha. Aqui no se mira esa
      // cifra: el doble solo tiene que existir.
      cuota: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      aprobacion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'aprobacion-epifanio-viejo',
            referenciaId: 'cuota-vieja-8',
            estado: 'APROBADO',
            creadoEn: new Date('2026-06-12T15:00:00.000Z'),
            datosSolicitud: {
              prestamoId: 'prestamo-viejo',
              cuotaId: 'cuota-vieja-8',
              clienteId: 'cliente-epifanio',
              numeroCuota: 8,
              fechaGestionOriginal: '2026-06-12',
              fechaVencimientoOriginal: '2026-06-12T12:00:00.000-05:00',
              nuevaFecha: '2026-06-13',
              motivo: 'Cliente pidió pagar mañana',
              montoCuota: 86_666,
            },
          },
        ]),
      },
      pago: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      cliente: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      gasto: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
      },
    };

    const resultado = await makeService(prisma).getDailyVisits(
      'ruta-1',
      '2026-06-12',
    );

    expect(resultado.totalVisitas).toBe(2);
    expect(resultado.resumen.meta).toBe(33_333);
    expect(resultado.resumen.visitados).toBe(1);
    expect(resultado.visitas).toHaveLength(1);
    expect(resultado.obligaciones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          prestamoId: 'prestamo-viejo',
          estadoGestion: 'REPROGRAMADO',
          montoMetaOperativaPendiente: 0,
        }),
        expect.objectContaining({
          prestamoId: 'prestamo-nuevo',
          estadoGestion: 'PENDIENTE',
          montoMetaOperativaPendiente: 33_333,
        }),
      ]),
    );
    expect(resultado.visitas[0]).toEqual(
      expect.objectContaining({
        prestamoObjetivoId: 'prestamo-nuevo',
        estadoVisita: null,
        cuotaObjetivo: expect.objectContaining({
          id: 'cuota-nueva-1',
          saldoExigibleEnFechaOperativa: 33_333,
        }),
      }),
    );
    expect(resultado.visitas[0].prestamos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'prestamo-viejo',
          montoMetaOperativaPendiente: 0,
          cuotaObjetivo: expect.objectContaining({
            id: 'cuota-vieja-8',
            esCuotaReprogramadaJornada: true,
          }),
        }),
        expect.objectContaining({
          id: 'prestamo-nuevo',
          montoMetaOperativaPendiente: 33_333,
          cuotaObjetivo: expect.objectContaining({
            id: 'cuota-nueva-1',
          }),
        }),
      ]),
    );
  });

  it('rejects a collector checking activation for a route they do not own', async () => {
    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      caja: {
        findFirst: jest.fn(),
      },
      transaccion: {
        findFirst: jest.fn(),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.getRutaActivadaHoy('ruta-ajena', {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(prisma.ruta.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'ruta-ajena',
        eliminadoEn: null,
        cobradorId: 'cobrador-propio',
      },
      select: { id: true },
    });
    expect(prisma.caja.findFirst).not.toHaveBeenCalled();
    expect(prisma.transaccion.findFirst).not.toHaveBeenCalled();
  });

  it('bloquea la caja y revalida activación dentro de la transacción al activar ruta', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      transaccion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'activacion-existente',
          fechaTransaccion: new Date('2026-06-01T12:00:00.000Z'),
          tipoReferencia: 'ACTIVACION_RUTA',
        }),
        create: jest.fn().mockResolvedValue({ id: 'activacion-nueva' }),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({ id: 'jornada-1' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({ id: 'aud-1' }),
      },
    };
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobradorId: 'cobrador-1',
          })
          .mockResolvedValueOnce({
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: {
              id: 'cobrador-1',
              nombres: 'Cobrador',
              apellidos: 'Uno',
            },
            cajas: [{ id: 'caja-ruta-1' }],
          }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({ id: 'caja-ruta-1' }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'activacion-fuera' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn().mockImplementation((input) => {
        if (typeof input === 'function') {
          return input(tx);
        }
        return Promise.all(input);
      }),
    };

    await makeService(prisma).activarRutaHoy('ruta-1', { id: 'admin-1' });

    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.transaccion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          cajaId: 'caja-ruta-1',
        }),
      }),
    );
    expect(tx.transaccion.create).not.toHaveBeenCalled();
    expect(tx.rutaJornada.updateMany).toHaveBeenCalledWith({
      where: {
        rutaId: 'ruta-1',
        estado: 'ABIERTA',
        fechaOperativa: { lt: '2026-06-01' },
      },
      data: { estado: 'PENDIENTE_CIERRE' },
    });
    expect(tx.rutaJornada.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          rutaId_fechaOperativa: {
            rutaId: 'ruta-1',
            fechaOperativa: '2026-06-01',
          },
        },
      }),
    );
    expect(prisma.transaccion.create).not.toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('crea activaciones con idempotencyKey por fecha operativa Bogota', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T04:15:00.000Z'));

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'activacion-nueva',
          fechaTransaccion: new Date('2026-06-12T04:15:00.000Z'),
          tipoReferencia: 'ACTIVACION_RUTA',
        }),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({ id: 'jornada-1' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({ id: 'aud-1' }),
      },
    };
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobradorId: 'cobrador-1',
          })
          .mockResolvedValueOnce({
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: {
              id: 'cobrador-1',
              nombres: 'Cobrador',
              apellidos: 'Uno',
            },
            cajas: [{ id: 'caja-ruta-1' }],
          }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({ id: 'caja-ruta-1' }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };

    await makeService(prisma).activarRutaHoy('ruta-1', { id: 'admin-1' });

    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          idempotencyKey: 'ACTIVACION_RUTA:ruta-1:2026-06-11',
        }),
      }),
    );

    jest.useRealTimers();
  });

  it('un cobrador no puede activar la jornada de una ruta ajena', async () => {
    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      caja: {
        findFirst: jest.fn(),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.activarRutaHoy('ruta-ajena', {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(prisma.ruta.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'ruta-ajena',
        eliminadoEn: null,
        cobradorId: 'cobrador-propio',
      },
      select: { id: true },
    });
    expect(prisma.caja.findFirst).not.toHaveBeenCalled();
  });

  it('un cobrador si puede activar la jornada de su propia ruta', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T04:15:00.000Z'));

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'activacion-cobrador',
          fechaTransaccion: new Date('2026-06-12T04:15:00.000Z'),
          tipoReferencia: 'ACTIVACION_RUTA',
        }),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({ id: 'jornada-1' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({ id: 'aud-1' }),
      },
    };
    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          nombre: 'Ruta 1',
          cobradorId: 'cobrador-1',
          cobrador: {
            id: 'cobrador-1',
            nombres: 'Cobrador',
            apellidos: 'Uno',
          },
          cajas: [{ id: 'caja-ruta-1' }],
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({ id: 'caja-ruta-1' }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };

    const resultado = await makeService(prisma).activarRutaHoy('ruta-1', {
      id: 'cobrador-1',
      rol: RolUsuario.COBRADOR,
    });

    expect(resultado.activadaHoy).toBe(true);
    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          idempotencyKey: 'ACTIVACION_RUTA:ruta-1:2026-06-11',
        }),
      }),
    );

    jest.useRealTimers();
  });

  it('detecta activaciones antiguas sin RutaJornada como cierres pendientes', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-04T12:00:00.000Z'));

    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          nombre: 'Ruta 1',
          cobrador: { id: 'cobrador-1', nombres: 'Cobrador', apellidos: 'Uno' },
          cajas: [{ id: 'caja-ruta-1' }],
        }),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]),
      },
      transaccion: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'activacion-yesterday',
              fechaTransaccion: new Date('2026-06-03T14:00:00.000Z'),
            },
          ]),
      },
    };

    const cierre = await makeService(prisma).getCierrePendienteRutaPublic(
      'ruta-1',
      { id: 'admin-1', rol: RolUsuario.ADMIN },
    );

    expect(cierre).toEqual(
      expect.objectContaining({
        pendienteCierre: true,
        fechaOperativa: '2026-06-03',
        activacionId: 'activacion-yesterday',
        origenDeteccion: 'TRANSACCION_ACTIVACION_LEGACY',
      }),
    );

    jest.useRealTimers();
  });

  it('cierra una jornada regularizada detectada desde activación legacy sin RutaJornada', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-04T12:00:00.000Z'));

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      rutaJornada: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'jornada-legacy',
          rutaId: 'ruta-1',
          cajaId: 'caja-ruta-1',
          fechaOperativa: '2026-06-03',
          estado: 'PENDIENTE_CIERRE',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'ruta-1', nombre: 'Ruta 1' })
          .mockResolvedValueOnce({
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: {
              id: 'cobrador-1',
              nombres: 'Cobrador',
              apellidos: 'Uno',
            },
            cajas: [{ id: 'caja-ruta-1' }],
          })
          .mockResolvedValueOnce({
            id: 'ruta-1',
            nombre: 'Ruta 1',
            cobrador: {
              id: 'cobrador-1',
              nombres: 'Cobrador',
              apellidos: 'Uno',
            },
            cajas: [{ id: 'caja-ruta-1' }],
          }),
      },
      rutaJornada: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]),
      },
      transaccion: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'activacion-legacy',
              fechaTransaccion: new Date('2026-06-03T14:00:00.000Z'),
            },
          ])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]),
      },
      notificacion: {
        create: jest.fn().mockResolvedValue({}),
      },
      usuario: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({
          id: 'admin-1',
          nombres: 'Admin',
          apellidos: 'Uno',
          rol: RolUsuario.ADMIN,
        }),
      },
      $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
    };
    const service = makeService(prisma);
    jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
      resumen: {
        meta: 100000,
        recaudo: 100000,
        recaudoOperativo: 100000,
        gastos: 15000,
        recaudoEfectivo: 60000,
        recaudoTransferencia: 40000,
        netoEfectivoRuta: 45000,
      },
      visitas: [
        {
          recaudadoDelDia: 100000,
          estadoVisita: null,
        },
      ],
    });

    await expect(
      service.cerrarJornadaRegularizada(
        'ruta-1',
        '2026-06-03',
        'Jornada regularizada',
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        success: true,
        jornadaId: 'jornada-legacy',
        fechaOperativa: '2026-06-03',
      }),
    );

    expect(tx.rutaJornada.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        rutaId: 'ruta-1',
        cajaId: 'caja-ruta-1',
        fechaOperativa: '2026-06-03',
        estado: 'PENDIENTE_CIERRE',
        activacionTransaccionId: 'activacion-legacy',
      }),
    });
    expect(tx.rutaJornada.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'jornada-legacy',
        estado: 'PENDIENTE_CIERRE',
      },
      data: expect.objectContaining({
        estado: 'REGULARIZADA',
        cierreTransaccionId: null,
        regularizadaPorId: 'admin-1',
      }),
    });
    expect(
      conPrivados(service).notificacionesService.notifyRolesDeduped,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          tipoEvento: 'JORNADA_PENDIENTE_CERRADA',
          clientesGestionados: 1,
          clientesPagaron: 1,
          recaudoEfectivo: 60000,
          recaudoTransferencia: 40000,
          gastosRuta: 15000,
          netoEfectivoRuta: 45000,
          clientesPagaronDetalle: [
            expect.objectContaining({
              nombreCliente: 'Cliente sin nombre',
              estadoGestion: 'PAGO_REGISTRADO',
              recaudado: 100000,
            }),
          ],
        }),
      }),
    );

    jest.useRealTimers();
  });

  describe('cerrarJornadaRegularizada', () => {
    it('permite regularizar jornada pendiente sin arqueo', async () => {
      const prisma = {
        ruta: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ruta-1', nombre: 'Ruta 1' }),
        },
        rutaJornada: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'jornada-1',
            rutaId: 'ruta-1',
            cajaId: 'caja-ruta-1',
            fechaOperativa: '2026-06-13',
            estado: 'PENDIENTE_CIERRE',
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        arqueoCaja: {
          findUnique: jest.fn().mockResolvedValue(null), // Sin arqueo
        },
        usuario: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'admin-1',
            nombres: 'Admin',
            apellidos: 'Uno',
            correo: 'admin@test.com',
          }),
        },
        $transaction: jest.fn().mockImplementation((callback) => {
          const tx = {
            rutaJornada: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'jornada-1',
                rutaId: 'ruta-1',
                cajaId: 'caja-ruta-1',
                fechaOperativa: '2026-06-13',
                estado: 'PENDIENTE_CIERRE',
              }),
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            arqueoCaja: {
              findUnique: jest.fn().mockResolvedValue(null),
            },
            usuario: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'admin-1',
                nombres: 'Admin',
                apellidos: 'Uno',
                correo: 'admin@test.com',
              }),
            },
          };
          return callback(tx);
        }),
      };

      const service = makeService(prisma);
      jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
        resumen: { meta: 100000, recaudo: 100000, recaudoOperativo: 100000 },
        visitas: [],
      });
      jest
        .spyOn(conPrivados(service), 'getCierresPendientesRuta')
        .mockResolvedValue([]);

      await expect(
        service.cerrarJornadaRegularizada(
          'ruta-1',
          '2026-06-13',
          'Jornada regularizada',
          { id: 'admin-1', rol: RolUsuario.ADMIN },
        ),
      ).resolves.toEqual(
        expect.objectContaining({
          jornadaId: 'jornada-1',
        }),
      );
    });

    it('no permite regularizar jornada ya cerrada o regularizada', async () => {
      const prisma = {
        ruta: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ruta-1', nombre: 'Ruta 1' }),
        },
        $transaction: jest.fn().mockImplementation((callback) => {
          const tx = {
            rutaJornada: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'jornada-1',
                estado: 'REGULARIZADA',
              }),
            },
          };
          return callback(tx);
        }),
      };

      const service = makeService(prisma);
      jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
        resumen: { meta: 100000, recaudo: 100000 },
        visitas: [],
      });
      jest
        .spyOn(conPrivados(service), 'getCierresPendientesRuta')
        .mockResolvedValue([]);

      await expect(
        service.cerrarJornadaRegularizada(
          'ruta-1',
          '2026-06-13',
          'Jornada regularizada',
          { id: 'admin-1', rol: RolUsuario.ADMIN },
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('exige observación cuando hay pendientes, ausencias o descuadre', async () => {
      const prisma = {
        ruta: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ruta-1', nombre: 'Ruta 1' }),
        },
        $transaction: jest.fn().mockImplementation((callback) => {
          const tx = {
            rutaJornada: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'jornada-1',
                estado: 'PENDIENTE_CIERRE',
              }),
            },
          };
          return callback(tx);
        }),
      };

      const service = makeService(prisma);
      jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
        resumen: { meta: 100000, recaudo: 50000, recaudoOperativo: 50000 }, // Descuadre
        visitas: [{ estadoGestion: 'PENDIENTE' }],
      });
      jest
        .spyOn(conPrivados(service), 'getCierresPendientesRuta')
        .mockResolvedValue([]);

      await expect(
        service.cerrarJornadaRegularizada(
          'ruta-1',
          '2026-06-13',
          undefined, // Sin observación
          { id: 'admin-1', rol: RolUsuario.ADMIN },
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('no exige observación cuando la jornada está limpia', async () => {
      const prisma = {
        ruta: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ruta-1', nombre: 'Ruta 1' }),
        },
        rutaJornada: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'jornada-1',
            estado: 'PENDIENTE_CIERRE',
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        usuario: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'admin-1',
            nombres: 'Admin',
            apellidos: 'Uno',
            correo: 'admin@test.com',
          }),
        },
        $transaction: jest.fn().mockImplementation((callback) => {
          const tx = {
            rutaJornada: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'jornada-1',
                estado: 'PENDIENTE_CIERRE',
              }),
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            usuario: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'admin-1',
                nombres: 'Admin',
                apellidos: 'Uno',
                correo: 'admin@test.com',
              }),
            },
          };
          return callback(tx);
        }),
      };

      const service = makeService(prisma);
      jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
        resumen: { meta: 100000, recaudo: 100000, recaudoOperativo: 100000 },
        visitas: [],
      });
      jest
        .spyOn(conPrivados(service), 'getCierresPendientesRuta')
        .mockResolvedValue([]);

      await expect(
        service.cerrarJornadaRegularizada(
          'ruta-1',
          '2026-06-13',
          undefined, // Sin observación, pero jornada está limpia
          { id: 'admin-1', rol: RolUsuario.ADMIN },
        ),
      ).resolves.toEqual(
        expect.objectContaining({
          jornadaId: 'jornada-1',
        }),
      );
    });

    it('no crea transacción financiera al regularizar', async () => {
      const prisma = {
        ruta: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ruta-1', nombre: 'Ruta 1' }),
        },
        rutaJornada: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'jornada-1',
            estado: 'PENDIENTE_CIERRE',
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        transaccion: {
          create: jest.fn().mockResolvedValue({}),
        },
        usuario: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'admin-1',
            nombres: 'Admin',
            apellidos: 'Uno',
            correo: 'admin@test.com',
          }),
        },
        $transaction: jest.fn().mockImplementation((callback) => {
          const tx = {
            rutaJornada: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'jornada-1',
                estado: 'PENDIENTE_CIERRE',
              }),
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            transaccion: {
              create: jest.fn().mockResolvedValue({}),
            },
            usuario: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'admin-1',
                nombres: 'Admin',
                apellidos: 'Uno',
                correo: 'admin@test.com',
              }),
            },
          };
          return callback(tx);
        }),
      };

      const service = makeService(prisma);
      jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
        resumen: { meta: 100000, recaudo: 100000 },
        visitas: [],
      });
      jest
        .spyOn(conPrivados(service), 'getCierresPendientesRuta')
        .mockResolvedValue([]);

      await service.cerrarJornadaRegularizada(
        'ruta-1',
        '2026-06-13',
        'Jornada regularizada',
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      // Verificar que no se creó transacción financiera
      expect(prisma.transaccion?.create).not.toHaveBeenCalled();
    });

    it('no crea JournalEntry al regularizar', async () => {
      const prisma = {
        ruta: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ruta-1', nombre: 'Ruta 1' }),
        },
        rutaJornada: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'jornada-1',
            estado: 'PENDIENTE_CIERRE',
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        journalEntry: {
          create: jest.fn().mockResolvedValue({}),
        },
        usuario: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'admin-1',
            nombres: 'Admin',
            apellidos: 'Uno',
            correo: 'admin@test.com',
          }),
        },
        $transaction: jest.fn().mockImplementation((callback) => {
          const tx = {
            rutaJornada: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'jornada-1',
                estado: 'PENDIENTE_CIERRE',
              }),
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            journalEntry: {
              create: jest.fn().mockResolvedValue({}),
            },
            usuario: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'admin-1',
                nombres: 'Admin',
                apellidos: 'Uno',
                correo: 'admin@test.com',
              }),
            },
          };
          return callback(tx);
        }),
      };

      const service = makeService(prisma);
      jest.spyOn(conPrivados(service), 'getDailyVisits').mockResolvedValue({
        resumen: { meta: 100000, recaudo: 100000 },
        visitas: [],
      });
      jest
        .spyOn(conPrivados(service), 'getCierresPendientesRuta')
        .mockResolvedValue([]);

      await service.cerrarJornadaRegularizada(
        'ruta-1',
        '2026-06-13',
        'Jornada regularizada',
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      // Verificar que no se creó JournalEntry
      expect(prisma.journalEntry?.create).not.toHaveBeenCalled();
    });
  });

  it('bloquea activar ruta en domingo antes de consultar base de datos', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-31T12:00:00.000Z'));

    const prisma = {
      ruta: {
        findFirst: jest.fn(),
      },
      caja: {
        findFirst: jest.fn(),
      },
    };

    await expect(
      makeService(prisma).activarRutaHoy('ruta-1', { id: 'admin-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.ruta.findFirst).not.toHaveBeenCalled();
    expect(prisma.caja.findFirst).not.toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('reporta ruta no operable en domingo aunque exista caja de ruta', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-31T12:00:00.000Z'));

    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'ruta-1' }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({ id: 'caja-ruta-1' }),
      },
      transaccion: {
        findFirst: jest.fn(),
      },
    };

    await expect(
      makeService(prisma).getRutaActivadaHoy('ruta-1'),
    ).resolves.toEqual(
      expect.objectContaining({
        rutaId: 'ruta-1',
        activadaHoy: false,
        operableHoy: false,
        diaNoLaboral: true,
      }),
    );

    expect(prisma.transaccion.findFirst).not.toHaveBeenCalled();

    jest.useRealTimers();
  });

  // ── Rutas por crédito ────────────────────────────────────────────────────
  // La ruta la lleva el crédito, no el cliente: un cliente puede tener el
  // crédito A en una ruta y el B en otra, y varios créditos en la misma.
  // Estas pruebas usan una base falsa en memoria en lugar de comprobar
  // llamadas, porque lo que importa es en qué rutas acaba el cliente.
  const baseFalsa = (opciones: {
    prestamos: Array<{ id: string; clienteId: string; rutaId: string | null }>;
    asignaciones?: Array<{
      id: string;
      rutaId: string;
      clienteId: string;
      activa: boolean;
    }>;
    rutas?: Array<{ id: string; cobradorId: string }>;
  }) => {
    const prestamos = opciones.prestamos.map((p) => ({ ...p }));
    // El tipo se declara porque el doble de `create` mete una fila armada con el `data`
    // que le pasa el servicio, y eso no cabe en el tipo que TypeScript infiere de las
    // filas sembradas. `Record<string, unknown>` dice lo que de verdad es un doble: una
    // fila con los campos conocidos mas lo que Prisma le manden.
    type AsignacionFalsa = {
      id?: string;
      rutaId?: string;
      clienteId?: string;
      cobradorId?: string;
      ordenVisita?: number;
      activa?: boolean;
      creadoEn?: Date;
    } & Record<string, unknown>;

    const asignaciones: AsignacionFalsa[] = (opciones.asignaciones || []).map(
      (a) => ({
        ...a,
        cobradorId: 'cobrador-x',
        ordenVisita: 1,
        creadoEn: new Date(),
      }),
    );
    const rutas = opciones.rutas || [
      { id: 'ruta-a', cobradorId: 'cobrador-a' },
      { id: 'ruta-b', cobradorId: 'cobrador-b' },
    ];

    const cumple = (
      fila: Record<string, unknown>,
      where: Record<string, unknown> = {},
    ): boolean =>
      Object.entries(where).every(([campo, valor]) => {
        // Un campo ausente en el falso equivale a null, como en la base.
        const actual = fila[campo] ?? null;
        // `esFiltroDePrisma` separa el operador del dato. Con `any` esa diferencia no se
        // comprobaba en ningun sitio: un `{ in: 'x' }` sin arreglo reventaba en ejecucion.
        if (esFiltroDePrisma(valor)) {
          if ('not' in valor) return actual !== (valor.not ?? null);
          if ('in' in valor) return (valor.in ?? []).includes(actual);
        }
        return actual === (valor ?? null);
      });

    let siguienteId = 1;

    const tx: {
      prestamo: MetodosDeModelo;
      asignacionRuta: MetodosDeModelo;
      ruta: MetodosDeModelo;
      cliente: MetodosDeModelo;
      pago: MetodosDeModelo;
    } = {
      cliente: { update: jest.fn().mockResolvedValue({}) },
      pago: { updateMany: jest.fn() },
      prestamo: {
        findMany: jest.fn(async ({ where, distinct }: ArgsDePrismaEnMock) => {
          let filas = prestamos.filter((p) => cumple(p, where));
          if (distinct?.includes('rutaId')) {
            const vistos = new Set();
            filas = filas.filter((p) =>
              vistos.has(p.rutaId) ? false : vistos.add(p.rutaId),
            );
          }
          return filas.map((p) => ({ ...p }));
        }),
        update: jest.fn(async ({ where, data }: ArgsDePrismaEnMock) => {
          // La guarda es nueva: `fila as any` dejaba pasar un `Object.assign(undefined)`,
          // que revienta en ejecucion si una prueba pide actualizar un id que no sembro.
          const fila = prestamos.find((p) => p.id === where?.id);
          if (fila) Object.assign(fila, data);
          return { ...fila };
        }),
        updateMany: jest.fn(async ({ where, data }: ArgsDePrismaEnMock) => {
          const filas = prestamos.filter((p) => cumple(p, where));
          filas.forEach((p) => Object.assign(p, data));
          return { count: filas.length };
        }),
      },
      asignacionRuta: {
        findMany: jest.fn(async ({ where }: ArgsDePrismaEnMock = {}) =>
          asignaciones.filter((a) => cumple(a, where)).map((a) => ({ ...a })),
        ),
        findFirst: jest.fn(
          async ({ where, include }: ArgsDePrismaEnMock = {}) => {
            const fila = asignaciones.find((a) => cumple(a, where));
            if (!fila) return null;
            // Prisma resuelve `include` igual en findFirst que en
            // findFirstOrThrow. Este doble solo lo hacía en el segundo, así que
            // al cambiar la llamada la relación llegaba vacía y parecía un fallo
            // del servicio cuando era del falso.
            return include?.cliente
              ? { ...fila, cliente: { id: fila.clienteId } }
              : { ...fila };
          },
        ),
        findFirstOrThrow: jest.fn(
          async ({ where }: ArgsDePrismaEnMock = {}) => {
            const fila = asignaciones.find((a) => cumple(a, where));
            if (!fila) throw new Error('no encontrada');
            return { ...fila, cliente: { id: fila.clienteId } };
          },
        ),
        update: jest.fn(async ({ where, data }: ArgsDePrismaEnMock) => {
          const fila = asignaciones.find((a) => a.id === where?.id);
          if (fila) Object.assign(fila, data);
          return { ...fila };
        }),
        updateMany: jest.fn(async ({ where, data }: ArgsDePrismaEnMock) => {
          const filas = asignaciones.filter((a) => cumple(a, where));
          filas.forEach((a) => Object.assign(a, data));
          return { count: filas.length };
        }),
        aggregate: jest.fn(async () => ({ _max: { ordenVisita: 1 } })),
        create: jest.fn(async ({ data }: ArgsDePrismaEnMock) => {
          const fila: AsignacionFalsa = {
            id: `asignacion-${siguienteId++}`,
            creadoEn: new Date(),
            ...data,
          };
          asignaciones.push(fila);
          return { ...fila, cliente: { id: fila.clienteId } };
        }),
      },
      ruta: {
        findUnique: jest.fn(async ({ where }: ArgsDePrismaEnMock) => {
          const fila = rutas.find((r) => r.id === where?.id);
          return fila ? { ...fila } : null;
        }),
      },
    };

    return {
      tx,
      prestamos,
      asignaciones,
      rutasActivasDe: (clienteId: string) =>
        asignaciones
          .filter((a) => a.clienteId === clienteId && a.activa)
          .map((a) => a.rutaId)
          .sort(),
    };
  };

  it('al mover un crédito el cliente queda activo en las dos rutas', async () => {
    const falsa = baseFalsa({
      prestamos: [
        { id: 'prestamo-1', clienteId: 'cliente-1', rutaId: 'ruta-a' },
        { id: 'prestamo-2', clienteId: 'cliente-1', rutaId: 'ruta-a' },
      ],
      asignaciones: [
        {
          id: 'asignacion-a',
          rutaId: 'ruta-a',
          clienteId: 'cliente-1',
          activa: true,
        },
      ],
    });

    const prisma = {
      prestamo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-2',
          clienteId: 'cliente-1',
          frecuenciaPago: 'DIARIO',
          estado: 'ACTIVO',
        }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-b',
          nombre: 'Ruta B',
          cobradorId: 'cobrador-b',
          activa: true,
        }),
      },
      cliente: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ nombres: 'Ana', apellidos: 'Perez' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(falsa.tx)),
    };

    await makeService(prisma).moveLoan('prestamo-2', 'ruta-b');

    // El crédito movido cambia de ruta; el otro se queda donde estaba.
    expect(falsa.prestamos.find((p) => p.id === 'prestamo-2')?.rutaId).toBe(
      'ruta-b',
    );
    expect(falsa.prestamos.find((p) => p.id === 'prestamo-1')?.rutaId).toBe(
      'ruta-a',
    );

    // Y el cliente sigue en la ruta de origen, porque le queda un crédito ahí.
    expect(falsa.rutasActivasDe('cliente-1')).toEqual(['ruta-a', 'ruta-b']);
  });

  it('al mover el último crédito de una ruta el cliente sale de ella', async () => {
    const falsa = baseFalsa({
      prestamos: [
        { id: 'prestamo-1', clienteId: 'cliente-1', rutaId: 'ruta-a' },
      ],
      asignaciones: [
        {
          id: 'asignacion-a',
          rutaId: 'ruta-a',
          clienteId: 'cliente-1',
          activa: true,
        },
      ],
    });

    const prisma = {
      prestamo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          clienteId: 'cliente-1',
          frecuenciaPago: 'DIARIO',
          estado: 'ACTIVO',
        }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-b',
          nombre: 'Ruta B',
          cobradorId: 'cobrador-b',
          activa: true,
        }),
      },
      cliente: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ nombres: 'Ana', apellidos: 'Perez' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(falsa.tx)),
    };

    await makeService(prisma).moveLoan('prestamo-1', 'ruta-b');

    expect(falsa.rutasActivasDe('cliente-1')).toEqual(['ruta-b']);
  });

  it('no deja mover un crédito a una ruta inactiva', async () => {
    const prisma = {
      prestamo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          clienteId: 'cliente-1',
          frecuenciaPago: 'DIARIO',
          estado: 'ACTIVO',
          rutaId: 'ruta-a',
        }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-b',
          nombre: 'Ruta B',
          cobradorId: 'cobrador-b',
          activa: false,
        }),
      },
    };

    // Misma regla que moveClient: una ruta apagada no tiene jornada ni caja,
    // asi que el credito quedaria fuera de toda cobranza.
    await expect(
      makeService(prisma).moveLoan('prestamo-1', 'ruta-b'),
    ).rejects.toThrow('no está activa');
  });

  it('asignar un cliente a una ruta mueve todos sus créditos a esa ruta', async () => {
    const falsa = baseFalsa({
      prestamos: [
        { id: 'prestamo-1', clienteId: 'cliente-1', rutaId: 'ruta-a' },
        { id: 'prestamo-2', clienteId: 'cliente-1', rutaId: 'ruta-b' },
      ],
      asignaciones: [
        {
          id: 'asignacion-a',
          rutaId: 'ruta-a',
          clienteId: 'cliente-1',
          activa: true,
        },
        {
          id: 'asignacion-b',
          rutaId: 'ruta-b',
          clienteId: 'cliente-1',
          activa: true,
        },
      ],
    });

    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-b',
          nombre: 'Ruta B',
          cobradorId: 'cobrador-b',
        }),
      },
      cliente: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Ana',
          apellidos: 'Perez',
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(falsa.tx)),
    };

    await makeService(prisma).assignClient(
      'ruta-b',
      'cliente-1',
      'cobrador-equivocado',
    );

    expect(falsa.prestamos.every((p) => p.rutaId === 'ruta-b')).toBe(true);
    expect(falsa.rutasActivasDe('cliente-1')).toEqual(['ruta-b']);
  });

  it('asigna clientes usando el cobrador real de la ruta aunque el body traiga otro cobradorId', async () => {
    const falsa = baseFalsa({
      prestamos: [{ id: 'prestamo-1', clienteId: 'cliente-1', rutaId: null }],
    });

    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-b',
          nombre: 'Ruta B',
          cobradorId: 'cobrador-b',
        }),
      },
      cliente: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Ana',
          apellidos: 'Perez',
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(falsa.tx)),
    };

    await makeService(prisma).assignClient(
      'ruta-b',
      'cliente-1',
      'cobrador-equivocado',
    );

    const asignacion = falsa.asignaciones.find(
      (a) => a.clienteId === 'cliente-1' && a.activa,
    );
    expect(asignacion?.rutaId).toBe('ruta-b');
    expect(asignacion?.cobradorId).toBe('cobrador-b');
  });

  it('un cliente sin créditos no se puede asignar, y lo dice con la verdad', async () => {
    // Encontrado simulando una jornada completa: el coordinador crea un
    // cliente y lo manda a una ruta. Como las asignaciones se derivan de los
    // créditos (ver sincronizar-asignaciones.ts), un cliente recién creado no
    // genera ninguna, y el `findFirstOrThrow` que había aquí lanzaba el P2025
    // de Prisma. El filtro global lo traducía a "El registro que intenta
    // modificar ya no existe. Puede que alguien lo haya eliminado mientras
    // usted trabajaba", con el cliente perfectamente vivo en la base: el
    // coordinador se quedaba buscando un borrado que nunca ocurrió.
    const falsa = baseFalsa({ prestamos: [] });

    const prisma = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-b',
          nombre: 'Ruta B',
          cobradorId: 'cobrador-b',
        }),
      },
      cliente: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'cliente-sin-creditos',
          nombres: 'Ana',
          apellidos: 'Perez',
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(falsa.tx)),
    };

    const intento = makeService(prisma).assignClient(
      'ruta-b',
      'cliente-sin-creditos',
      'cobrador-b',
    );

    await expect(intento).rejects.toThrow(BadRequestException);
    // Lo que de verdad importa: que el motivo no invente un borrado.
    await expect(intento).rejects.toThrow(/no tiene ningún crédito/i);
    await expect(intento).rejects.not.toThrow(/ya no existe|eliminado/i);
  });
  it('al mover un cliente solo se llevan los créditos de la ruta de origen', async () => {
    const falsa = baseFalsa({
      prestamos: [
        { id: 'prestamo-1', clienteId: 'cliente-1', rutaId: 'ruta-a' },
        { id: 'prestamo-2', clienteId: 'cliente-1', rutaId: 'ruta-c' },
      ],
      asignaciones: [
        {
          id: 'asignacion-a',
          rutaId: 'ruta-a',
          clienteId: 'cliente-1',
          activa: true,
        },
        {
          id: 'asignacion-c',
          rutaId: 'ruta-c',
          clienteId: 'cliente-1',
          activa: true,
        },
      ],
      rutas: [
        { id: 'ruta-a', cobradorId: 'cobrador-a' },
        { id: 'ruta-b', cobradorId: 'cobrador-b' },
        { id: 'ruta-c', cobradorId: 'cobrador-c' },
      ],
    });

    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) =>
            Promise.resolve({
              id: where?.id,
              nombre: `Ruta ${typeof where?.id === 'string' ? where.id : ''}`,
              cobradorId: where?.id === 'ruta-b' ? 'cobrador-b' : 'cobrador-a',
              activa: true,
            }),
          ),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'asignacion-a' }),
      },
      cliente: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ nombres: 'Ana', apellidos: 'Perez' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(falsa.tx)),
      asignacionRutaReorder: jest.fn(),
    };

    const servicio = makeService(prisma);
    servicio.reorderAssignments = jest.fn();

    await servicio.moveClient('cliente-1', 'ruta-a', 'ruta-b');

    expect(falsa.prestamos.find((p) => p.id === 'prestamo-1')?.rutaId).toBe(
      'ruta-b',
    );
    expect(falsa.prestamos.find((p) => p.id === 'prestamo-2')?.rutaId).toBe(
      'ruta-c',
    );
    expect(falsa.rutasActivasDe('cliente-1')).toEqual(['ruta-b', 'ruta-c']);
    expect(falsa.tx.pago.updateMany).not.toHaveBeenCalled();
    expect(falsa.tx.cliente.update).toHaveBeenCalledWith({
      where: { id: 'cliente-1', eliminadoEn: null },
      data: { version: { increment: 1 }, estadoSincronizacion: 'PENDIENTE' },
    });
  });

  it('al cambiar el cobrador de una ruta sincroniza asignaciones activas y responsable de caja', async () => {
    const tx = {
      ruta: {
        update: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          codigo: 'R-1',
          nombre: 'Ruta 1',
          cobradorId: 'cobrador-nuevo',
          cobrador: {
            id: 'cobrador-nuevo',
            nombres: 'Nuevo',
            apellidos: 'Cobrador',
          },
          supervisor: null,
        }),
      },
      asignacionRuta: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      caja: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      ruta: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          codigo: 'R-1',
          nombre: 'Ruta 1',
          cobradorId: 'cobrador-anterior',
        }),
        update: jest.fn(),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cobrador-nuevo' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    await makeService(prisma).update('ruta-1', {
      cobradorId: 'cobrador-nuevo',
    });

    expect(tx.ruta.update).toHaveBeenCalled();
    expect(tx.asignacionRuta.updateMany).toHaveBeenCalledWith({
      where: { rutaId: 'ruta-1', activa: true },
      data: { cobradorId: 'cobrador-nuevo' },
    });
    expect(tx.caja.updateMany).toHaveBeenCalledWith({
      where: { rutaId: 'ruta-1', tipo: 'RUTA', activa: true },
      data: { responsableId: 'cobrador-nuevo' },
    });
  });
});

describe('El credito objetivo de una visita', () => {
  /**
   * Un cliente con dos creditos donde el PRIMERO ya quedo cubierto por el pago
   * del dia: su cuota sigue siendo operativa (PARCIAL, vencida hoy) pero con
   * saldo exigible 0, porque lo pagado iguala el monto. El segundo si debe.
   *
   * De `prestamoObjetivoId` y `cuotaObjetivoId` cuelga lo que el cobrador paga o
   * reprograma desde la pantalla de ruta, asi que elegir el cubierto y no el que
   * debe no es un detalle.
   */
  const prismaConDosCreditos = () => ({
    asignacionRuta: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'asig-1',
          ordenVisita: 1,
          cliente: {
            id: 'cliente-1',
            codigo: 'C-1',
            dni: '111',
            nombres: 'Ana',
            apellidos: 'Rojas',
            telefono: '300',
            direccion: 'Calle 1',
            nivelRiesgo: 'MINIMO',
            prestamos: [
              {
                id: 'prestamo-cubierto',
                numeroPrestamo: 'CUB-1',
                monto: 300_000,
                saldoPendiente: 200_000,
                frecuenciaPago: 'DIARIO',
                cantidadCuotas: 3,
                estado: 'ACTIVO',
                estadoAprobacion: 'APROBADO',
                cuotas: [
                  {
                    id: 'cuota-cubierta',
                    numeroCuota: 1,
                    fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
                    fechaVencimientoProrroga: null,
                    fechaPago: null,
                    monto: 100_000,
                    // Lo pagado iguala el monto: saldo exigible 0.
                    montoPagado: 100_000,
                    estado: 'PARCIAL',
                  },
                ],
              },
              {
                id: 'prestamo-debe',
                numeroPrestamo: 'DEB-1',
                monto: 150_000,
                saldoPendiente: 150_000,
                frecuenciaPago: 'DIARIO',
                cantidadCuotas: 3,
                estado: 'ACTIVO',
                estadoAprobacion: 'APROBADO',
                cuotas: [
                  {
                    id: 'cuota-debe',
                    numeroCuota: 1,
                    fechaVencimiento: new Date('2026-06-12T12:00:00.000Z'),
                    fechaVencimientoProrroga: null,
                    fechaPago: null,
                    monto: 50_000,
                    montoPagado: 0,
                    estado: 'PENDIENTE',
                  },
                ],
              },
            ],
          },
        },
      ]),
    },
    registroVisita: { findMany: jest.fn().mockResolvedValue([]) },
    pago: { findMany: jest.fn().mockResolvedValue([]) },
    cliente: { findMany: jest.fn().mockResolvedValue([]) },
    gasto: { aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }) },
  });

  it('los dos creditos entran como candidatos', async () => {
    // Si esto falla, el caso no esta llegando al codigo que elige y la prueba de
    // abajo no probaria nada.
    const resultado = await makeService(prismaConDosCreditos()).getDailyVisits(
      'ruta-1',
      '2026-06-12',
    );

    expect(resultado.visitas).toHaveLength(1);
    expect(
      resultado.visitas[0].prestamos.map((p: { id: string }) => p.id),
    ).toEqual(['prestamo-cubierto', 'prestamo-debe']);
  });

  it('se elige el credito que todavia debe, no el ya cubierto', async () => {
    const resultado = await makeService(prismaConDosCreditos()).getDailyVisits(
      'ruta-1',
      '2026-06-12',
    );

    expect(resultado.visitas[0].prestamoObjetivoId).toBe('prestamo-debe');
    expect(resultado.visitas[0].cuotaObjetivoId).toBe('cuota-debe');
  });
});

/**
 * Que rutas estan pendientes de activar hoy.
 *
 * El listado de rutas tenia una pestaña "Pendientes" que filtraba por
 * `estado === 'PENDIENTE_ACTIVACION'`, un estado que NO existe: `estado` lo deriva
 * el backend de `activa`, asi que solo vale ACTIVA o INACTIVA. La pestaña nunca
 * podia coincidir con nada.
 *
 * La activacion del dia si existe, pero solo se consultaba ruta por ruta
 * (`GET /routes/:id/activacion-hoy`). Ahora el listado la trae para todas de una
 * vez, en un campo aparte: `estado` sigue diciendo solo si la ruta esta
 * habilitada, porque hay pantallas que cuentan `estado === 'ACTIVA'` como KPI.
 */
describe('activacion del dia en el listado de rutas', () => {
  const HOY_UTC = new Date('2026-06-11T15:00:00Z'); // jueves en Bogota
  const DOMINGO_UTC = new Date('2026-06-14T15:00:00Z');

  const prismaConCajas = (transacciones: Array<{ cajaId: string }>) => ({
    caja: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'caja-1', rutaId: 'ruta-1' },
        { id: 'caja-2', rutaId: 'ruta-2' },
      ]),
    },
    transaccion: {
      findMany: jest.fn().mockResolvedValue(transacciones),
    },
  });

  it('marca activada solo la ruta que tiene la transaccion de activacion de hoy', async () => {
    jest.useFakeTimers().setSystemTime(HOY_UTC);
    const prisma = prismaConCajas([{ cajaId: 'caja-1' }]);
    const service = makeService(prisma);

    const { activadas, diaNoLaboral } = await service.activacionDeHoy([
      'ruta-1',
      'ruta-2',
    ]);

    expect(activadas.has('ruta-1')).toBe(true);
    expect(activadas.has('ruta-2')).toBe(false);
    expect(diaNoLaboral).toBe(false);
    jest.useRealTimers();
  });

  it('busca las activaciones por referencia y dentro del dia, en una sola consulta', async () => {
    jest.useFakeTimers().setSystemTime(HOY_UTC);
    const prisma = prismaConCajas([]);
    const service = makeService(prisma);

    await service.activacionDeHoy(['ruta-1', 'ruta-2']);

    expect(prisma.transaccion.findMany).toHaveBeenCalledTimes(1);
    const where = prisma.transaccion.findMany.mock.calls[0][0].where;
    expect(where.tipoReferencia).toBe('ACTIVACION_RUTA');
    expect(where.cajaId).toEqual({ in: ['caja-1', 'caja-2'] });
    expect(where.fechaTransaccion.gte).toBeInstanceOf(Date);
    expect(where.fechaTransaccion.lt).toBeInstanceOf(Date);
    jest.useRealTimers();
  });

  it('en domingo no pregunta a la base: no hay jornada operativa', async () => {
    jest.useFakeTimers().setSystemTime(DOMINGO_UTC);
    const prisma = prismaConCajas([{ cajaId: 'caja-1' }]);
    const service = makeService(prisma);

    const { activadas, diaNoLaboral } = await service.activacionDeHoy([
      'ruta-1',
    ]);

    expect(diaNoLaboral).toBe(true);
    expect(activadas.size).toBe(0);
    expect(prisma.caja.findMany).not.toHaveBeenCalled();
    expect(prisma.transaccion.findMany).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('sin rutas no consulta nada', async () => {
    jest.useFakeTimers().setSystemTime(HOY_UTC);
    const prisma = prismaConCajas([]);
    const service = makeService(prisma);

    const { activadas } = await service.activacionDeHoy([]);

    expect(activadas.size).toBe(0);
    expect(prisma.caja.findMany).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('una ruta sin caja de ruta no queda marcada como activada', async () => {
    // Sin caja no se puede activar: `activarRutaHoy` lanza NotFound. Aqui solo
    // importa que no se invente una activacion.
    jest.useFakeTimers().setSystemTime(HOY_UTC);
    const prisma = {
      caja: { findMany: jest.fn().mockResolvedValue([]) },
      transaccion: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = makeService(prisma);

    const { activadas } = await service.activacionDeHoy(['ruta-1']);

    expect(activadas.size).toBe(0);
    expect(prisma.transaccion.findMany).not.toHaveBeenCalled();
    jest.useRealTimers();
  });
});

describe('getDailyVisitsBatch', () => {
  /**
   * El listado de rutas pedia `POST /routes/daily-visits/batch` desde
   * `obtenerVisitasDelDiaEnLote`, y ese endpoint NO existia. Medido contra el
   * backend en marcha antes de arreglarlo:
   *
   *     POST /routes/daily-visits/batch -> 404
   *     GET  /routes/:id/daily-visits   -> 401 (existe; lo frena el guard)
   *
   * Asi que `fetchDailySummaries` se cortaba ahi y las tarjetas del listado se
   * quedaban con las cifras del LISTADO mientras el detalle mostraba las
   * operativas: la misma ruta con dos metas segun donde se mirara.
   */
  /**
   * ── Por que estas cuatro pruebas se reescribieron (2026-11-19) ────────────
   *
   * Espiaban `getDailyVisits` y afirmaban que el lote lo llamaba UNA VEZ POR
   * RUTA, con su fecha y su actor. El refactor del listado elimina esa llamada
   * a proposito: ahora `getDailyVisitsBatch` resuelve que rutas ve el actor en
   * UNA consulta y proyecta la jornada desde una carga por pagina
   * (`proyectarRutas` -> `cargarVisitas`). Afirmar la llamada por ruta era
   * afirmar justo lo que se vino a quitar.
   *
   * La intencion de cada una se conserva y se afirma contra el mecanismo nuevo.
   * Lo que NO se conserva es el espia: con el puesto, estas pruebas pasaban en
   * verde sin tocar el codigo que de verdad arma la jornada.
   */
  const servicioParaLote = (
    visibles: string[],
    extra: Record<string, unknown> = {},
  ) => {
    const rutaFindMany = jest
      .fn()
      .mockResolvedValue(visibles.map((id) => ({ id })));
    const prisma = { ruta: { findMany: rutaFindMany }, ...extra };
    return { service: makeService(prisma), rutaFindMany, prisma };
  };

  it('devuelve un mapa de rutaId a la jornada de cada ruta', async () => {
    const { service } = servicioParaLote(['ruta-1', 'ruta-2']);

    const mapa = await service.getDailyVisitsBatch(
      ['ruta-1', 'ruta-2'],
      '2026-11-12',
    );

    expect(Object.keys(mapa).sort()).toEqual(['ruta-1', 'ruta-2']);
    // Cada entrada es la proyeccion de ESA ruta, no un objeto cualquiera: si el
    // lote devolviera la misma para todas, esto no lo cazaria, y por eso la
    // prueba de la ausencia compartida vigila que no se cruce.
    for (const rutaId of ['ruta-1', 'ruta-2']) {
      expect(mapa[rutaId]).toHaveProperty('visitas');
      expect(mapa[rutaId]).toHaveProperty('resumen');
    }
  });

  it('no cruza los registros de una ruta con los de otra', async () => {
    /*
     * ── El agrupado por ruta, en el camino que de verdad agrupa (2026-12-02) ─
     *
     * La costura es esta: `cargarVisitas` trae los registros de varias rutas en
     * UNA consulta y luego los reparte por `rutaId`. El listado dejo de ejercer
     * ese reparto de verdad -ahora carga una ruta por pagina para no agotar el
     * heap-, asi que la unica llamada que sigue pidiendo 50 rutas de golpe es
     * esta: `getDailyVisitsBatch`, cuyos ids ya vienen acotados a lo que el
     * actor puede ver.
     *
     * Comprobada al reves, metiendo `agrupar(registros, () => ids[0])`
     * -«todo a la primera ruta»- en `datos-visitas.ts`: la ausencia de
     * «ruta-2» aparece tambien en «ruta-1» y esta prueba falla.
     *
     * De paso, lo medido corrige lo que supuse: la prueba del listado
     * (`consulta las visitas una vez...`) TAMBIEN sigue cazando ese defecto,
     * aunque vaya de una ruta por pagina, porque su doble devuelve la misma
     * fila en las dos paginas y respeta el `rutaId` escrito a mano. No se
     * quito nada de alli.
     */
    const registroVisita = {
      findMany: jest.fn().mockResolvedValue([
        {
          // La ausencia es de la SEGUNDA ruta a proposito: si fuera de la
          // primera, «todo a la primera» daria el resultado correcto por
          // casualidad.
          rutaId: 'ruta-2',
          clienteId: 'compartido',
          estadoVisita: 'ausente',
        },
      ]),
    };
    const { service } = servicioParaLote(['ruta-1', 'ruta-2'], {
      registroVisita,
    });
    const espiaProyeccion = jest.spyOn(
      conPrivados(service),
      'proyectarVisitas',
    );

    await service.getDailyVisitsBatch(['ruta-1', 'ruta-2'], '2026-11-12');

    // Una sola consulta para las dos rutas: el lote NO va de una en una.
    expect(registroVisita.findMany).toHaveBeenCalledTimes(1);
    const registrosPorRuta = new Map<string, unknown[]>(
      espiaProyeccion.mock.calls.map(([rutaId, , datos]) => [
        String(rutaId),
        (datos as { registrosVisitas?: unknown[] })?.registrosVisitas ?? [],
      ]),
    );

    expect(registrosPorRuta.get('ruta-2')).toEqual([
      expect.objectContaining({
        clienteId: 'compartido',
        estadoVisita: 'ausente',
      }),
    ]);
    expect(registrosPorRuta.get('ruta-1')).toEqual([]);
  });

  it('aplica el alcance del actor en la consulta, no despues', async () => {
    // Antes esto se comprobaba viendo que el actor se PASABA a cada ruta, y
    // dentro cada `getDailyVisits` lo volvia a comprobar. Ahora el alcance va
    // en el `where`: la ruta ajena no llega ni a aparecer.
    const { service, rutaFindMany } = servicioParaLote(['ruta-1']);

    await service.getDailyVisitsBatch(['ruta-1'], '2026-11-12', {
      id: 'cob-1',
      rol: RolUsuario.COBRADOR,
    });

    expect(rutaFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ['ruta-1'] },
          eliminadoEn: null,
          cobradorId: 'cob-1',
        }),
      }),
    );
  });

  it('y usa la fecha que le dan, no la de hoy', async () => {
    const registroVisita = { findMany: jest.fn().mockResolvedValue([]) };
    const { service } = servicioParaLote(['ruta-1'], { registroVisita });

    await service.getDailyVisitsBatch(['ruta-1'], '2026-11-12');

    expect(registroVisita.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ fechaVisita: '2026-11-12' }),
      }),
    );
  });

  it('una ruta que el actor no puede ver no tumba el lote: solo no aparece', async () => {
    /*
     * La intencion es la misma y el mecanismo nuevo la cumple MEJOR: antes
     * `getDailyVisits` lanzaba `ForbiddenException` por la ruta ajena y el lote
     * tenia que atrapar el fallo una por una —si eso propagaba, un cobrador con
     * varias rutas no veia NINGUNA—. Ahora el alcance va en la consulta: la
     * ruta ajena no vuelve, asi que no hay nada que atrapar.
     */
    const { service } = servicioParaLote(['ruta-propia']);

    const mapa = await service.getDailyVisitsBatch(
      ['ruta-propia', 'ruta-ajena'],
      '2026-11-12',
      { id: 'cob-1', rol: RolUsuario.COBRADOR },
    );

    expect(Object.keys(mapa)).toEqual(['ruta-propia']);
  });

  it('no consulta dos veces la misma ruta repetida, ni con espacios', async () => {
    const { service, rutaFindMany } = servicioParaLote(['ruta-1']);

    const mapa = await service.getDailyVisitsBatch(
      ['ruta-1', 'ruta-1', ' ruta-1 '],
      '2026-11-12',
    );

    // Una sola consulta y un solo id dentro: el recorte y el deduplicado pasan
    // antes de preguntar.
    expect(rutaFindMany).toHaveBeenCalledTimes(1);
    expect(rutaFindMany.mock.calls[0][0].where.id).toEqual({ in: ['ruta-1'] });
    expect(Object.keys(mapa)).toEqual(['ruta-1']);
  });

  it('con la lista vacia no consulta nada y devuelve un mapa vacio', async () => {
    const { service, rutaFindMany } = servicioParaLote([]);

    const mapa = await service.getDailyVisitsBatch([], '2026-11-12');

    expect(mapa).toEqual({});
    // Sin rutas no se pregunta: un `in: []` traeria todas las del sistema.
    expect(rutaFindMany).not.toHaveBeenCalled();
  });
});

describe('auditoría de gestiones de visita', () => {
  const actorAdmin = { id: 'admin-1', rol: RolUsuario.ADMIN };

  const txDeVisita = (anterior: unknown, auditoriaCreate: jest.Mock) => ({
    registroVisita: {
      findUnique: jest.fn().mockResolvedValue(anterior),
      upsert: jest.fn().mockResolvedValue({
        id: 'visita-1',
        notas: 'nota nueva',
        fechaVisita: '2026-12-10',
      }),
    },
    registroAuditoria: { create: auditoriaCreate },
  });

  it('audita la transición de estado con valores anterior y nuevo', async () => {
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    const tx = txDeVisita(
      {
        id: 'visita-1',
        estadoVisita: 'ausente',
        notas: 'no estaba',
        registradoPorId: 'cob-1',
      },
      auditoriaCreate,
    );
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'asig-1' }),
      },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };

    await makeService(prisma).registrarVisita(
      'ruta-1',
      'cliente-1',
      'pagado',
      'vino a pagar',
      actorAdmin,
      '2026-12-10',
    );

    expect(auditoriaCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        usuarioId: 'admin-1',
        rolUsuario: RolUsuario.ADMIN,
        accion: 'VISITA_REGISTRADA',
        entidad: 'RegistroVisita',
        entidadId: 'visita-1',
        valoresAnteriores: expect.objectContaining({
          estadoVisita: 'ausente',
        }),
        valoresNuevos: expect.objectContaining({ estadoVisita: 'pagado' }),
      }),
    });
  });

  it('rechaza un estado de visita que el sistema no conoce', async () => {
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
      },
    };

    await expect(
      makeService(prisma).registrarVisita(
        'ruta-1',
        'cliente-1',
        'estado-inventado',
        'nota',
        actorAdmin,
      ),
    ).rejects.toThrow(/estado de visita/i);
  });

  it('rechaza la visita de un cliente que no pertenece a la ruta', async () => {
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
      },
      asignacionRuta: { findFirst: jest.fn().mockResolvedValue(null) },
      prestamo: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    await expect(
      makeService(prisma).registrarVisita(
        'ruta-1',
        'cliente-ajeno',
        'ausente',
        'no estaba',
        actorAdmin,
      ),
    ).rejects.toThrow(/no pertenece a esta ruta/i);
  });

  it('acepta la visita si el cliente tiene un crédito en la ruta aunque falte la asignación', async () => {
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    const tx = txDeVisita(null, auditoriaCreate);
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
      },
      asignacionRuta: { findFirst: jest.fn().mockResolvedValue(null) },
      prestamo: {
        findFirst: jest.fn().mockResolvedValue({ id: 'prestamo-1' }),
      },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };

    const visita = await makeService(prisma).registrarVisita(
      'ruta-1',
      'cliente-1',
      'ausente',
      'no estaba',
      actorAdmin,
      '2026-12-10',
    );

    expect(visita.id).toBe('visita-1');
    expect(tx.registroVisita.upsert).toHaveBeenCalled();
  });

  it('no audita cuando el upsert no cambia el estado', async () => {
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    const tx = txDeVisita(
      {
        id: 'visita-1',
        estadoVisita: 'pagado',
        notas: 'ya estaba',
        registradoPorId: 'cob-1',
      },
      auditoriaCreate,
    );
    const prisma = {
      ruta: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cob-1' }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'asig-1' }),
      },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };

    await makeService(prisma).registrarVisita(
      'ruta-1',
      'cliente-1',
      'pagado',
      'reintento',
      actorAdmin,
      '2026-12-10',
    );

    expect(auditoriaCreate).not.toHaveBeenCalled();
  });

  it('anular una ausencia conserva la gestión previa en Auditorías', async () => {
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    const tx = {
      registroVisita: { delete: jest.fn().mockResolvedValue({}) },
      registroAuditoria: { create: auditoriaCreate },
    };
    const prisma = {
      registroVisita: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'visita-1',
          estadoVisita: 'ausente',
          notas: 'no contesto',
        }),
      },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };

    await makeService(prisma).anularVisitaAusencia(
      'ruta-1',
      'cliente-1',
      '2026-12-10',
      actorAdmin,
    );

    expect(tx.registroVisita.delete).toHaveBeenCalledWith({
      where: { id: 'visita-1' },
    });
    expect(auditoriaCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        usuarioId: 'admin-1',
        accion: 'ANULAR_AUSENCIA',
        entidad: 'RegistroVisita',
        entidadId: 'visita-1',
        valoresAnteriores: expect.objectContaining({
          estadoVisita: 'ausente',
          notas: 'no contesto',
        }),
      }),
    });
  });

  it('no anula una visita que no esta marcada como ausente', async () => {
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    const prisma = {
      registroVisita: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'visita-1',
          estadoVisita: 'pagado',
        }),
      },
      $transaction: jest.fn(),
    };

    await expect(
      makeService(prisma).anularVisitaAusencia(
        'ruta-1',
        'cliente-1',
        '2026-12-10',
        actorAdmin,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(auditoriaCreate).not.toHaveBeenCalled();
  });
});
