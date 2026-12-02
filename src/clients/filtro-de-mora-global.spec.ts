import { Test, TestingModule } from '@nestjs/testing';
import { ClientsService } from './clients.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { ConfiguracionService } from '../configuracion/configuracion.service';

/**
 * El filtro por banda de mora se evalúa en el servidor y ANTES de paginar.
 *
 * ── Lo que pasaba ─────────────────────────────────────────────────────────
 *
 * El backend no tenía este criterio. El navegador lo aplicaba sobre la página
 * ya cargada —100 clientes—, así que un cliente crítico en la posición 101 no
 * aparecía nunca al filtrar por «Crítico». Mientras tanto la tarjeta de
 * indicadores SÍ lo contaba, porque esa se calcula en SQL sobre el scope
 * completo: la tarjeta decía una cifra y la lista enseñaba otra.
 *
 * ── Qué vigila ───────────────────────────────────────────────────────────
 *
 * Que el filtro llegue al `where` de la consulta paginada, que use el mismo
 * fragmento SQL que los conteos, que el cliente 101 aparezca, y que las
 * cuatro cifras sigan separadas: total global, total filtrado, estadísticas
 * globales y registros de la página.
 */
describe('el filtro por banda de mora es global', () => {
  let service: ClientsService;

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

  /** Un cliente crudo, como lo devuelve `findMany` con sus relaciones. */
  function clienteCrudo(id: string, vencimiento?: Date) {
    return {
      id,
      codigo: `C-${id}`,
      dni: id,
      nombres: 'Cliente',
      apellidos: id,
      telefono: '3001234567',
      correo: null,
      direccion: null,
      nivelRiesgo: 'VERDE',
      puntaje: 90,
      enListaNegra: false,
      estadoAprobacion: 'APROBADO',
      version: 1,
      creadoEn: new Date(),
      actualizadoEn: new Date(),
      eliminadoEn: null,
      asignacionesRuta: [],
      prestamos: vencimiento
        ? [
            {
              id: `p-${id}`,
              estado: 'EN_MORA',
              saldoPendiente: 1000,
              frecuenciaPago: 'MENSUAL',
              cuotas: [{ fechaVencimiento: vencimiento }],
            },
          ]
        : [],
      pagos: [],
    };
  }

  /**
   * 143 clientes en el scope; el único crítico es el **número 101**, o sea el
   * primero que la página de 100 no alcanza.
   */
  /** 40 días de atraso: banda crítica sin ambigüedad. */
  const hace40Dias = new Date(Date.now() - 40 * 86_400_000);

  function montarEscenario(opciones: { conFiltro: boolean }) {
    const TOTAL = 143;
    const ids = Array.from({ length: TOTAL }, (_, i) => ({
      id: String(i + 1),
    }));

    const elCritico = clienteCrudo('101', hace40Dias);

    /*
     * La consulta de la página APLICA el `where`, igual que lo haría Postgres.
     *
     * Antes este mock devolvía al cliente 101 pase lo que pase, y la prueba de
     * «el crítico de la posición 101 aparece» pasaba incluso con el filtro
     * desactivado a mano: no medía nada, solo comprobaba que el servicio
     * devolviera lo que el mock le había dado. Comprobado al revés quitando
     * `where.id` del servicio: con el mock viejo seguía en verde.
     *
     * Ahora el mock filtra por `where.id.in` y pagina con `skip`/`take`, que
     * es lo mínimo para que el filtro tenga que llegar de verdad a la
     * consulta.
     */
    const todos = new Map(
      ids.map((x) => [x.id, x.id === '101' ? elCritico : clienteCrudo(x.id)]),
    );

    prisma.cliente.findMany
      // 1) ids del scope completo
      .mockResolvedValueOnce(ids)
      // 2) la página
      .mockImplementationOnce(
        (args: {
          where?: { id?: { in?: string[] } };
          skip?: number;
          take?: number;
        }) => {
          const permitidos = args?.where?.id?.in;
          const candidatos = permitidos
            ? permitidos.map((id) => todos.get(id)).filter(Boolean)
            : [...todos.values()];
          const desde = args?.skip ?? 0;
          const cuantos = args?.take ?? candidatos.length;
          return Promise.resolve(candidatos.slice(desde, desde + cuantos));
        },
      );

    prisma.cliente.count
      .mockResolvedValueOnce(opciones.conFiltro ? 1 : TOTAL) // totalFiltrado
      .mockResolvedValueOnce(TOTAL) // totalGlobal
      .mockResolvedValueOnce(80) // buenComportamiento
      .mockResolvedValueOnce(20); // enRiesgo

    prisma.cliente.aggregate.mockResolvedValue({ _avg: { puntaje: 85 } });

    /*
     * El mock de `$queryRaw` responde según LO QUE SE PREGUNTA, no según el
     * orden de las llamadas.
     *
     * Por orden no servía: el servicio hace cuatro consultas crudas distintas
     * —ids de la banda, conteos por banda, cuota impaga más antigua por
     * crédito y último pago por cliente— y el orden cambia según haya filtro
     * o no. Un `mockResolvedValueOnce` encadenado le daba a la consulta de
     * cuotas la respuesta de otra, y el cliente crítico salía con 0 días de
     * mora: la prueba fallaba por el montaje, no por el código.
     */
    prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
      const texto = textoDeConsulta(args[0]);

      if (texto.includes('sin_mora')) {
        return Promise.resolve([
          {
            sin_mora: BigInt(90),
            riesgo_medio: BigInt(30),
            alto_riesgo: BigInt(23),
          },
        ]);
      }
      if (texto.includes('SELECT "clienteId"')) {
        return Promise.resolve([{ clienteId: '101' }]);
      }
      if (texto.includes('FROM cuotas')) {
        // La cuota impaga más antigua del crédito del cliente crítico.
        return Promise.resolve(
          opciones.conFiltro
            ? [{ prestamoId: 'p-101', fechaVencimiento: hace40Dias }]
            : [],
        );
      }
      return Promise.resolve([]);
    });
  }

  /**
   * El texto de una consulta cruda, venga como plantilla etiquetada o como
   * `Prisma.sql`.
   *
   * `$queryRaw` se llama de las dos formas en este servicio: con plantilla
   * —donde el primer argumento es el arreglo de trozos— y con un objeto
   * `Prisma.Sql`, que trae el texto en `.strings` o `.sql`.
   */
  function textoDeConsulta(primerArgumento: unknown): string {
    if (Array.isArray(primerArgumento)) return primerArgumento.join(' ');
    const sql = primerArgumento as { strings?: string[]; sql?: string };
    if (Array.isArray(sql?.strings)) return sql.strings.join(' ');
    return String(sql?.sql ?? '');
  }

  async function pedir(filtros: Parameters<typeof service.getAllClients>[0]) {
    const r = await service.getAllClients(filtros);
    if (!('estadisticas' in r))
      throw new Error('Se esperaba modo no incremental');
    return r;
  }

  it('sin filtro, el cliente 101 NO cabe en la pagina: ese era el defecto', async () => {
    montarEscenario({ conFiltro: false });

    const r = await pedir({});

    /*
     * El piso de la prueba siguiente. Si el 101 entrara en la primera página,
     * filtrar o no filtrar daría lo mismo y la comprobación de abajo pasaría
     * sin medir nada.
     */
    expect(r.clientes).toHaveLength(100);
    expect(r.clientes.map((c) => c.id)).not.toContain('101');
  });

  it('el cliente critico de la posicion 101 aparece al filtrar', async () => {
    montarEscenario({ conFiltro: true });

    const r = await pedir({ bandaMora: 'critico' });

    /*
     * Este es el caso del defecto. El navegador filtraba sobre los 100 que
     * había recibido y este cliente no estaba entre ellos: la pantalla decía
     * «Crítico» y enseñaba una lista vacía, mientras la tarjeta de
     * indicadores lo contaba.
     */
    expect(r.clientes.map((c) => c.id)).toEqual(['101']);
  });

  it('el filtro se traduce a una restriccion por id en el where de la pagina', async () => {
    montarEscenario({ conFiltro: true });

    await pedir({ bandaMora: 'critico' });

    // La segunda llamada a findMany es la de la página.
    const argsPagina = prisma.cliente.findMany.mock.calls[1][0];
    expect(argsPagina.where.id).toEqual({ in: ['101'] });

    // Y va con la paginación, no después: `take` y `skip` siguen ahí.
    expect(argsPagina.take).toBe(100);
    expect(argsPagina.skip).toBe(0);
  });

  it('las cuatro cifras siguen separadas', async () => {
    montarEscenario({ conFiltro: true });

    const r = await pedir({ bandaMora: 'critico' });

    /*
     * El total FILTRADO corresponde a lo que se está viendo; el total GLOBAL y
     * las estadísticas son del scope completo y NO se mueven con el filtro.
     * Mezclarlos es lo que hacía que la tarjeta y la lista discreparan.
     */
    expect(r.paginacion.total).toBe(1); // filtrado
    expect(r.estadisticas.total).toBe(143); // global
    expect(r.estadisticas.altoRiesgo).toBe(23); // global
    expect(r.clientes).toHaveLength(1); // la página
  });

  it('sin filtro no se pide la consulta de la banda', async () => {
    montarEscenario({ conFiltro: false });

    await pedir({});

    /*
     * El piso de la medición: si la consulta de la banda corriera siempre,
     * cada listado pagaría un SQL extra sobre toda la cartera. Con 143
     * clientes no se nota; con cinco mil, sí.
     */
    const argsPagina = prisma.cliente.findMany.mock.calls[1][0];
    expect(argsPagina.where.id).toBeUndefined();
    // Solo la consulta de estadísticas.
    expect(prisma.$queryRaw.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('una banda desconocida no deja la lista vacia', async () => {
    montarEscenario({ conFiltro: false });

    const r = await pedir({ bandaMora: 'ESTO_NO_EXISTE' });

    /*
     * Una lista vacía se lee como «no hay clientes en ese estado», que es
     * indistinguible de la verdad. Ante una clave que no se reconoce, mejor
     * no filtrar y dejar constancia en el log.
     */
    const argsPagina = prisma.cliente.findMany.mock.calls[1][0];
    expect(argsPagina.where.id).toBeUndefined();
    expect(r.clientes.length).toBeGreaterThan(0);
  });

  it('el listado devuelve la banda ya clasificada', async () => {
    montarEscenario({ conFiltro: true });

    const r = await pedir({ bandaMora: 'critico' });
    const cliente = r.clientes[0] as {
      diasMora: number | null;
      nivelMora: string | null;
      bandaMora: string | null;
    };

    /*
     * Para que el frontend no vuelva a elegir umbrales: tenía su propio
     * `calcularNivelMora` con los cortes escritos a mano, y el SQL de las
     * tarjetas los tenía otra vez.
     */
    expect(cliente.diasMora).toBeGreaterThanOrEqual(8);
    expect(cliente.nivelMora).toBe('critico');
    expect(cliente.bandaMora).toBe('altoRiesgo');
  });

  it('un cliente sin creditos da cero, y ese cero es verdad', async () => {
    montarEscenario({ conFiltro: false });

    const r = await pedir({});
    const sinCreditos = r.clientes[0] as {
      diasMora: number | null;
      nivelMora: string | null;
      bandaMora: string | null;
    };

    /*
     * Aquí el cero NO es un hueco disfrazado: un cliente sin créditos no
     * puede estar en mora. Lo dice `calcularDiasMoraCliente`, que distingue
     * los dos casos a propósito —`null` cuando la relación no vino, cero
     * cuando no hay nada que deber— y esa distinción es la que impide pintar
     * en verde a un cliente del que no se sabe nada.
     *
     * El caso del `null` se comprueba sobre la clasificación directamente, en
     * `clasificacion-de-mora.spec.ts`: aquí no se puede provocar, porque el
     * servicio siempre rellena la relación.
     */
    expect(sinCreditos.diasMora).toBe(0);
    expect(sinCreditos.nivelMora).toBe('minimo');
    expect(sinCreditos.bandaMora).toBe('sinMora');
  });
});
