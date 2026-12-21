/**
 * Pruebas: indicadores de paginación de clientes
 *
 * Verifica que con 143 clientes en BD:
 *  - `estadisticas.total` = 143 (no 100 ni el tamaño de página)
 *  - `paginacion.totalPaginas` = 2 (ceil(143/100))
 *  - `estadisticas.sinMora / riesgoMedio / altoRiesgo` suman exactamente 143
 *  - Navegar entre páginas NO cambia los indicadores globales
 *  - Con cero clientes, todos los conteos son 0 (no crash)
 */

import { Test, TestingModule } from '@nestjs/testing';
import { ClientsService } from './clients.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { ConfiguracionService } from '../configuracion/configuracion.service';

/** Fábrica de un mock de cliente crudo (lo que devuelve findMany). */
function mockCliente(id: string, diasMoraVencimiento?: Date) {
  return {
    id,
    codigo: `C-${id}`,
    dni: id,
    nombres: 'Test',
    apellidos: 'Cliente',
    telefono: '3001234567',
    correo: null,
    direccion: null,
    referencia: null,
    referencia1Nombre: null,
    referencia1Telefono: null,
    referencia2Nombre: null,
    referencia2Telefono: null,
    nivelRiesgo: 'VERDE',
    puntaje: 90,
    enListaNegra: false,
    estadoAprobacion: 'APROBADO',
    version: 1,
    creadoEn: new Date(),
    actualizadoEn: new Date(),
    eliminadoEn: null,
    asignacionesRuta: [],
    prestamos: diasMoraVencimiento
      ? [
          {
            id: `p-${id}`,
            estado: 'EN_MORA',
            saldoPendiente: 1000,
            frecuenciaPago: 'MENSUAL',
            cuotas: [{ fechaVencimiento: diasMoraVencimiento }],
          },
        ]
      : [],
    pagos: [],
  };
}

describe('getAllClients — estadísticas con 143 clientes', () => {
  let service: ClientsService;

  /** El mock de Prisma que se configura por prueba. */
  const prisma = {
    cliente: {
      count: jest.fn(),
      aggregate: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    aprobacion: { findFirst: jest.fn(), create: jest.fn() },
    multimedia: { updateMany: jest.fn(), createMany: jest.fn() },
    asignacionRuta: {
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      aggregate: jest.fn(),
      create: jest.fn(),
    },
    prestamo: { updateMany: jest.fn(), findMany: jest.fn() },
    pago: { findMany: jest.fn() },
    transaccion: { findMany: jest.fn() },
    ruta: { findUnique: jest.fn() },
    usuario: { findFirst: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  };

  prisma.$transaction.mockImplementation(
    (cb: (tx: typeof prisma) => unknown) => cb(prisma),
  );

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClientsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: {} },
        { provide: NotificacionesService, useValue: {} },
        {
          provide: NotificacionesGateway,
          useValue: {
            broadcastClientesActualizados: jest.fn(),
            broadcastDashboardsActualizados: jest.fn(),
          },
        },
        { provide: ConfiguracionService, useValue: {} },
      ],
    }).compile();

    service = module.get<ClientsService>(ClientsService);
    jest.clearAllMocks();
  });

  /**
   * Configura el mock de Prisma para simular N=143 clientes.
   *
   * - `findMany` para obtener IDs del scope: devuelve array de {id}
   * - `findMany` para la página: devuelve los primeros `pageSize` clientes mock
   * - `count` para total: 143
   * - `count` para buenComportamiento: 80
   * - `count` para enRiesgo: 20
   * - `aggregate` para scorePromedio: { _avg: { puntaje: 85 } }
   * - `$queryRaw` para estadísticasMora: { sin_mora: 90n, riesgo_medio: 30n, alto_riesgo: 23n }
   * - Consultas de cuotas y pagos: vacías (ningún cliente tiene mora en este mock básico)
   */
  function setupMock143(pageSize = 100) {
    const TOTAL = 143;
    // IDs del scope completo
    const idsCompletos = Array.from({ length: TOTAL }, (_, i) => ({ id: String(i + 1) }));
    // Página de clientes (primeros pageSize)
    const clientesPagina = idsCompletos
      .slice(0, pageSize)
      .map((x) => mockCliente(x.id));

    // findMany se llama en este orden en el service:
    //  1. Para obtener idsDelScope (select: {id:true})
    //  2. Para la página (include: {...})
    prisma.cliente.findMany
      .mockResolvedValueOnce(idsCompletos)   // 1. scope IDs
      .mockResolvedValueOnce(clientesPagina) // 2. página

    // counts y aggregate (en Promise.all). Orden de las llamadas al count:
    //  1. totalFiltrado (where de la página — sin filtros = 143)
    //  2. totalGlobal   (scope del usuario = 143)
    //  3. buenComportamiento (VERDE + puntaje>=80)
    //  4. enRiesgo (ROJO o LISTA_NEGRA)
    prisma.cliente.count
      .mockResolvedValueOnce(TOTAL) // totalFiltrado
      .mockResolvedValueOnce(TOTAL) // totalGlobal
      .mockResolvedValueOnce(80)    // buenComportamiento
      .mockResolvedValueOnce(20);   // enRiesgo

    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 85 } });

    // $queryRaw: estadísticasMora con valores que suman 143
    prisma.$queryRaw.mockResolvedValueOnce([
      { sin_mora: BigInt(90), riesgo_medio: BigInt(30), alto_riesgo: BigInt(23) },
    ]);

    // Cuotas y pagos: ninguno (clientes mock sin mora para estas consultas secundarias)
    prisma.$queryRaw.mockResolvedValue([]);
  }

  /**
   * Helper: obtiene el resultado del modo no-incremental (con `estadisticas` y `paginacion`).
   * getAllClients devuelve un union type; el modo incremental no tiene `estadisticas`.
   */
  async function getResult(filters: Parameters<typeof service.getAllClients>[0], actor?: Parameters<typeof service.getAllClients>[1]) {
    const r = await service.getAllClients(filters, actor);
    if (!('estadisticas' in r)) throw new Error('Se esperaba respuesta con estadísticas (modo no incremental)');
    return r;
  }

  it('total = 143 independientemente del tamaño de página (100)', async () => {
    setupMock143(100);
    const result = await getResult({ page: 1, limit: 100 });

    expect(result.estadisticas.total).toBe(143);
    expect(result.clientes).toHaveLength(100);
  });

  it('paginacion.total = 143, totalPaginas = 2', async () => {
    setupMock143(100);
    const result = await getResult({ page: 1, limit: 100 });

    expect(result.paginacion.total).toBe(143);
    expect(result.paginacion.totalPaginas).toBe(2);
    expect(result.paginacion.limite).toBe(100);
  });

  it('estadísticas de mora vienen del SQL, no de la página', async () => {
    setupMock143(100);
    const result = await getResult({ page: 1, limit: 100 });

    // Estos tres valores vienen del $queryRaw, que cuenta 143 clientes
    expect(result.estadisticas.sinMora).toBe(90);
    expect(result.estadisticas.riesgoMedio).toBe(30);
    expect(result.estadisticas.altoRiesgo).toBe(23);
    // Verificar que suman el total (90+30+23 = 143)
    expect(
      (result.estadisticas.sinMora ?? 0) +
      (result.estadisticas.riesgoMedio ?? 0) +
      (result.estadisticas.altoRiesgo ?? 0),
    ).toBe(143);
  });

  it('página 2 devuelve 43 clientes pero los indicadores NO cambian', async () => {
    // Configurar para página 2 (43 clientes)
    const TOTAL = 143;
    const idsCompletos = Array.from({ length: TOTAL }, (_, i) => ({ id: String(i + 1) }));
    const clientesPag2 = idsCompletos.slice(100, 143).map((x) => mockCliente(x.id));

    prisma.cliente.findMany
      .mockResolvedValueOnce(idsCompletos)   // scope IDs (mismo universo)
      .mockResolvedValueOnce(clientesPag2);  // página 2

    prisma.cliente.count
      .mockResolvedValueOnce(TOTAL)  // totalFiltrado
      .mockResolvedValueOnce(TOTAL)  // totalGlobal
      .mockResolvedValueOnce(80)
      .mockResolvedValueOnce(20);
    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 85 } });
    prisma.$queryRaw.mockResolvedValue([
      { sin_mora: BigInt(90), riesgo_medio: BigInt(30), alto_riesgo: BigInt(23) },
    ]);

    const result = await getResult({ page: 2, limit: 100 });

    // La página tiene 43 clientes
    expect(result.clientes).toHaveLength(43);
    // Los indicadores son los mismos que en página 1
    expect(result.estadisticas.total).toBe(143);
    expect(result.estadisticas.sinMora).toBe(90);
    expect(result.estadisticas.riesgoMedio).toBe(30);
    expect(result.estadisticas.altoRiesgo).toBe(23);
  });

  it('con 0 clientes, todos los conteos son 0 sin crash', async () => {
    prisma.cliente.findMany
      .mockResolvedValueOnce([]) // scope IDs vacío
      .mockResolvedValueOnce([]); // página vacía

    prisma.cliente.count
      .mockResolvedValueOnce(0)  // totalFiltrado
      .mockResolvedValueOnce(0)  // totalGlobal
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);
    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: null } });
    // Con idsDelScope vacío, el service no llama $queryRaw (usa el fallback)

    const result = await getResult({ page: 1, limit: 100 });

    expect(result.estadisticas.total).toBe(0);
    expect(result.estadisticas.sinMora).toBe(0);
    expect(result.estadisticas.riesgoMedio).toBe(0);
    expect(result.estadisticas.altoRiesgo).toBe(0);
    expect(result.clientes).toHaveLength(0);
  });

  it('con filtros: paginacion.total es el filtrado, estadisticas.total el global', async () => {
    // Simular una búsqueda que matchea 1 cliente de los 143
    const _match = [{ id: '42' }]
    prisma.cliente.findMany
      .mockResolvedValueOnce(Array.from({ length: 143 }, (_, i) => ({ id: String(i + 1) }))) // scope IDs
      .mockResolvedValueOnce([mockCliente('42')]); // página: 1 resultado del filtro

    prisma.cliente.count
      .mockResolvedValueOnce(1)    // totalFiltrado (where con search)
      .mockResolvedValueOnce(143)  // totalGlobal (scope)
      .mockResolvedValueOnce(80)
      .mockResolvedValueOnce(20);
    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 85 } });
    prisma.$queryRaw.mockResolvedValue([
      { sin_mora: BigInt(90), riesgo_medio: BigInt(30), alto_riesgo: BigInt(23) },
    ]);

    const result = await getResult({ search: 'Cliente42', page: 1, limit: 100 });

    // El total de resultados filtrados (lo que ve el usuario)
    expect(result.paginacion.total).toBe(1);
    expect(result.paginacion.totalPaginas).toBe(1);
    expect(result.clientes).toHaveLength(1);
    // El total global (las tarjetas de indicadores)
    expect(result.estadisticas.total).toBe(143);
    // Las estadísticas de mora siguen siendo del scope completo
    expect(result.estadisticas.sinMora).toBe(90);
    expect(result.estadisticas.riesgoMedio).toBe(30);
    expect(result.estadisticas.altoRiesgo).toBe(23);
  });

  it('filtra por estadoAprobacion en SQL y antes de paginar', async () => {
    const pendiente = { ...mockCliente('101'), estadoAprobacion: 'PENDIENTE' };

    prisma.cliente.findMany
      .mockResolvedValueOnce(Array.from({ length: 143 }, (_, i) => ({ id: String(i + 1) }))) // scope IDs
      .mockResolvedValueOnce([pendiente]); // página: 1 pendiente del filtro

    prisma.cliente.count
      .mockResolvedValueOnce(1)    // totalFiltrado (where con estadoAprobacion)
      .mockResolvedValueOnce(143)  // totalGlobal (scope)
      .mockResolvedValueOnce(80)
      .mockResolvedValueOnce(20);
    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 85 } });
    prisma.$queryRaw.mockResolvedValue([
      { sin_mora: BigInt(90), riesgo_medio: BigInt(30), alto_riesgo: BigInt(23) },
    ]);

    const result = await getResult({
      estadoAprobacion: 'PENDIENTE',
      page: 2,
      limit: 8,
    });

    const argsPagina = prisma.cliente.findMany.mock.calls[1][0];
    expect(argsPagina.where.estadoAprobacion).toBe('PENDIENTE');
    expect(argsPagina.take).toBe(8);
    expect(argsPagina.skip).toBe(8);
    expect(prisma.cliente.count.mock.calls[0][0].where.estadoAprobacion).toBe(
      'PENDIENTE',
    );
    expect(result.paginacion).toEqual({
      total: 1,
      pagina: 2,
      limite: 8,
      totalPaginas: 1,
    });
    // Las tarjetas siguen siendo del scope completo, no del filtro.
    expect(result.estadisticas.total).toBe(143);
  });

  it('ignora un estadoAprobacion inválido sin vaciar la lista', async () => {
    prisma.cliente.findMany
      .mockResolvedValueOnce([{ id: '1' }])
      .mockResolvedValueOnce([mockCliente('1')]);
    prisma.cliente.count
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 85 } });
    prisma.$queryRaw.mockResolvedValue([
      { sin_mora: BigInt(1), riesgo_medio: BigInt(0), alto_riesgo: BigInt(0) },
    ]);

    await getResult({ estadoAprobacion: 'NO_EXISTE' });

    const argsPagina = prisma.cliente.findMany.mock.calls[1][0];
    expect(argsPagina.where.estadoAprobacion).toBeUndefined();
  });

  it('scope de cobrador aísla clientes a su ruta', async () => {
    const idsCobrador = [{ id: '1' }, { id: '2' }, { id: '3' }];
    const clientesCobrador = idsCobrador.map((x) => mockCliente(x.id));

    prisma.cliente.findMany
      .mockResolvedValueOnce(idsCobrador)     // scope IDs del cobrador (3 clientes)
      .mockResolvedValueOnce(clientesCobrador); // página

    prisma.cliente.count
      .mockResolvedValueOnce(3)  // totalFiltrado
      .mockResolvedValueOnce(3)  // totalGlobal
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(0);
    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 92 } });
    prisma.$queryRaw.mockResolvedValue([
      { sin_mora: BigInt(3), riesgo_medio: BigInt(0), alto_riesgo: BigInt(0) },
    ]);

    const actor = { id: 'cobrador-1', rol: 'COBRADOR' as const };
    const result = await getResult({ page: 1, limit: 100 }, actor);

    expect(result.estadisticas.total).toBe(3);
    expect(result.clientes).toHaveLength(3);
    // sinMora + riesgoMedio + altoRiesgo = 3 (todos sus clientes)
    expect(
      (result.estadisticas.sinMora ?? 0) +
      (result.estadisticas.riesgoMedio ?? 0) +
      (result.estadisticas.altoRiesgo ?? 0),
    ).toBe(3);
  });
});
