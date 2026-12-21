import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  EstadoAprobacion,
  FrecuenciaPago,
  EstadoPrestamo,
  EstadoCuota,
  RolUsuario,
  TipoAmortizacion,
  TipoTransaccion,
} from '@prisma/client';
import { TipoPrestamoDto } from './dto/create-loan.dto';
import { ArgsDePrismaEnMock } from '../common/testing/prisma-mock.types';
import { LoansService } from './loans.service';
import * as ContratoArticulo from '../templates/exports/contrato-credito-articulo.template';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { AuditService } from '../audit/audit.service';
import type { PushService } from '../push/push.service';
import type { ConfiguracionService } from '../configuracion/configuracion.service';
import type { LedgerService } from '../accounting/ledger.service';
import {
  comoDependencia,
  comoPrisma,
  comoTransaccion,
  exigir,
  type DobleDePrisma,
  type MetodosDeModelo,
} from '../common/testing/dobles';

const mockNotifications = {
  create: jest.fn().mockResolvedValue(undefined),
  notifyApprovers: jest.fn().mockResolvedValue(undefined),
};
const mockAudit = { create: jest.fn().mockResolvedValue(undefined) };
const mockPush = {
  sendPushNotification: jest.fn().mockResolvedValue(undefined),
};
const mockGateway = {
  broadcastPrestamosActualizados: jest.fn(),
  broadcastDashboardsActualizados: jest.fn(),
  broadcastRutasActualizadas: jest.fn(),
  broadcastJornadasActualizadas: jest.fn(),
  broadcastAprobacionesActualizadas: jest.fn(),
};
const mockConfig = {
  shouldAutoApproveCredits: jest.fn().mockResolvedValue(true),
};
const mockLedger = {
  registrarDesembolso: jest
    .fn()
    .mockResolvedValue({ id: 'journal-desembolso' }),
  registrarVentaArticulo: jest
    .fn()
    .mockResolvedValue({ id: 'journal-venta-articulo' }),
  registrarAsiento: jest
    .fn()
    .mockResolvedValue({ id: 'journal-reverso-articulo' }),
  registrarAjusteCartera: jest
    .fn()
    .mockResolvedValue({ id: 'journal-ajuste-cartera' }),
  registrarAjusteVentaArticulo: jest
    .fn()
    .mockResolvedValue({ id: 'journal-ajuste-venta' }),
};

/**
 * El asidero de prueba.
 *
 * Los cuatro metodos de abajo son `protected` en el servicio y estas pruebas los ejercitan
 * directo. `.bind(this)` hereda la firma REAL, asi que cambiarle un parametro a cualquiera
 * rompe la compilacion de la prueba; antes se llamaban por `(service as any).metodo(...)`,
 * donde no se comprobaba nada.
 */
class PrestamosParaPrueba extends LoansService {
  public readonly resolverCajaDeOperacion =
    this.resolveCajaOperacionPrestamo.bind(this);
  public readonly calcularInteresPlanoParaPrueba =
    this.calcularInteresPlano.bind(this);
  public readonly calcularInteresYCuotas =
    this.calculateInterestAndCuotas.bind(this);
  /**
   * Sustituye el efecto secundario de `createLoan`.
   *
   * Tiene que ser un `override` y no un alias con `bind`: `createLoan` llama a
   * `this.runCreateLoanSideEffect`, asi que reasignar una copia no intercepta nada. Antes
   * la prueba lo reasignaba en la instancia con `(service as any).runCreateLoanSideEffect
   * = ...`, que si interceptaba pero sin comprobar la firma. El `override` la comprueba.
   */
  public efectoSecundarioFalso?: (
    etiqueta: string,
    accion: () => unknown,
  ) => unknown;

  protected override async runCreateLoanSideEffect(
    label: string,
    action: () => unknown,
  ) {
    if (this.efectoSecundarioFalso) {
      await this.efectoSecundarioFalso(label, action);
      return;
    }
    await super.runCreateLoanSideEffect(label, action);
  }
}

function makeService(prisma: DobleDePrisma) {
  if (prisma) {
    // `Object.values` en vez de indexar por `key`: indexar un tipo de claves conocidas con
    // un `string` suelto no se puede comprobar, y aqui solo hay que recorrer los modelos.
    for (const model of Object.values(prisma)) {
      if (model && typeof model === 'object') {
        if (model.findUnique && !model.findFirst) {
          model.findFirst = model.findUnique;
        } else if (model.findFirst && !model.findUnique) {
          model.findUnique = model.findFirst;
        }
      }
    }
    if (!prisma.$transaction) {
      prisma.$transaction = jest.fn().mockImplementation((cb) => cb(prisma));
    }
    if (!prisma.cuota) {
      prisma.cuota = {
        update: jest
          .fn()
          .mockImplementation(({ where, data }: ArgsDePrismaEnMock) =>
            Promise.resolve({
              id: where?.id || 'cuota-1',
              fechaVencimiento: data?.fechaVencimiento || new Date(),
            }),
          ),
      };
    }
    // La resincronización tras reprogramar lista las cuotas del crédito; un
    // doble sin `findMany` devuelve lista vacía (sin vencidas).
    if (prisma.cuota && !prisma.cuota.findMany) {
      prisma.cuota.findMany = jest.fn().mockResolvedValue([]);
    }
    // Los bloqueos FOR UPDATE de la reprogramación son no-op en el doble, y la
    // relectura de la cuota dentro de la transacción devuelve el mismo estado
    // que el mock de `findUnique` (o PENDIENTE si no hay).
    if (!prisma.$queryRaw) {
      prisma.$queryRaw = jest.fn().mockResolvedValue([]);
    }
    if (prisma.cuota && !prisma.cuota.findUniqueOrThrow) {
      const cuotaDoble = prisma.cuota;
      cuotaDoble.findUniqueOrThrow = jest.fn().mockImplementation((args) =>
        cuotaDoble.findUnique
          ? cuotaDoble.findUnique(args)
          : Promise.resolve({ estado: 'PENDIENTE' }),
      );
    }
    if (!prisma.transaccion) {
      prisma.transaccion = {
        create: jest.fn().mockResolvedValue({
          id: 'trx-provisional-1',
          numeroTransaccion: 'T-001',
        }),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      };
    }
    if (!prisma.journalEntry) {
      prisma.journalEntry = {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      };
    }
    if (!prisma.efectoProvisional) {
      prisma.efectoProvisional = {
        create: jest.fn().mockResolvedValue({ id: 'efecto-provisional-1' }),
      };
    }
    if (!prisma.ruta) {
      prisma.ruta = {
        findFirst: jest.fn().mockResolvedValue(null),
      };
    }
  }
  return new PrestamosParaPrueba(
    comoPrisma(prisma),
    comoDependencia<NotificacionesService>(mockNotifications),
    comoDependencia<AuditService>(mockAudit),
    comoDependencia<PushService>(mockPush),
    comoDependencia<NotificacionesGateway>(mockGateway),
    comoDependencia<ConfiguracionService>(mockConfig),
    comoDependencia<LedgerService>(mockLedger),
  );
}

/**
 * Lo que cada prueba puede cambiarle al doble de `createLoan`.
 *
 * NO es un doble de Prisma: son las FILAS que devuelven cuatro consultas, mas un `prisma`
 * para agregar modelos enteros. Se declara porque con `overrides: any` una clave mal
 * escrita -`cajas` por `caja`- se ignoraba en silencio y la prueba seguia con el valor por
 * defecto, pasando por el motivo equivocado.
 */
type AjustesDelDoble = {
  prestamoCreado?: Record<string, unknown>;
  cliente?: Record<string, unknown>;
  usuario?: Record<string, unknown>;
  caja?: Record<string, unknown>;
  prisma?: DobleDePrisma;
};

function buildCreateLoanPrismaMock(
  rol: RolUsuario,
  overrides: AjustesDelDoble = {},
) {
  const fechaInicio = new Date('2026-05-15T05:00:00.000Z');
  const prestamoCreado = {
    id: 'prestamo-fecha-1',
    numeroPrestamo: 'PRES-000050',
    clienteId: 'cliente-1',
    tipoPrestamo: 'EFECTIVO',
    tipoAmortizacion: 'INTERES_SIMPLE',
    monto: 100000,
    cuotaInicial: 0,
    precioVentaArticulo: null,
    costoArticulo: null,
    tasaInteres: 10,
    plazoMeses: 1,
    frecuenciaPago: 'DIARIO',
    cantidadCuotas: 12,
    estadoAprobacion: EstadoAprobacion.APROBADO,
    fechaInicio,
    productoId: null,
    producto: null,
    cuotas: [{ id: 'cuota-1' }],
    ...overrides.prestamoCreado,
  };

  return {
    cliente: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'cliente-1',
        nombres: 'Cliente',
        apellidos: 'Historico',
        dni: '111111111',
        telefono: '3112394628',
        enListaNegra: false,
        asignacionesRuta: [
          {
            activa: true,
            rutaId: 'ruta-1',
            cobradorId: 'cobrador-1',
            ruta: {
              id: 'ruta-1',
              activa: true,
              eliminadoEn: null,
              cobradorId: 'cobrador-1',
            },
          },
        ],
        ...overrides.cliente,
      }),
    },
    usuario: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'usuario-1',
        nombres: 'Usuario',
        apellidos: 'Prueba',
        rol,
        ...overrides.usuario,
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    caja: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'caja-oficina',
        codigo: 'CAJA-OFICINA',
        tipo: 'PRINCIPAL',
        nombre: 'Caja Oficina',
        saldoActual: 10000000,
        ...overrides.caja,
      }),
    },
    prestamo: {
      update: jest.fn().mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
        id: 'prestamo-1',
        ...data,
      })),
      findFirst: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
      create: jest.fn().mockResolvedValue(prestamoCreado),
    },
    aprobacion: {
      create: jest.fn().mockResolvedValue({
        id: 'aprobacion-fecha-1',
        referenciaId: prestamoCreado.id,
      }),
    },
    cuota: {
      createMany: jest.fn().mockResolvedValue({ count: 12 }),
    },
    pago: {
      create: jest.fn(),
    },
    /*
     * La asignacion a la ruta.
     *
     * No estaba en este doble, y no hacia falta: el codigo solo creaba la
     * asignacion cuando el credito empezaba EXACTAMENTE hoy, asi que las
     * pruebas de «fecha antigua» nunca llegaban aqui. Esa condicion era el
     * fallo —un credito fechado ayer dejaba al cliente fuera de la ruta y el
     * cobrador no lo veia nunca—, y al quitarla estas pruebas pasaron a
     * ejercitar el camino que antes se saltaban.
     */
    asignacionRuta: {
      findFirst: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 3 } }),
      create: jest
        .fn()
        .mockResolvedValue({ id: 'asignacion-nueva', activa: true }),
    },
    ...overrides.prisma,
  };
}

describe('LoansService accounting impact for approved loans', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T12:00:00-05:00'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('permite a ADMIN crear crédito con fecha antigua', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-20T12:00:00-05:00'));
    const prisma = buildCreateLoanPrismaMock(RolUsuario.ADMIN);

    try {
      await expect(
        makeService(prisma).createLoan({
          clienteId: 'cliente-1',
          tipoPrestamo: TipoPrestamoDto.EFECTIVO,
          monto: 100000,
          tasaInteres: 10,
          tasaInteresMora: 2,
          plazoMeses: 1,
          cantidadCuotas: 12,
          frecuenciaPago: FrecuenciaPago.DIARIO,
          fechaInicio: '2026-05-15',
          fechaPrimerCobro: '2026-05-16',
          creadoPorId: 'admin-1',
        }),
      ).resolves.toEqual(expect.objectContaining({ id: 'prestamo-fecha-1' }));

      /*
       * Y entra a la RUTA, que es lo que faltaba.
       *
       * El credito empieza el 15 de mayo y se crea el 20 de junio. Antes, la
       * asignacion solo se creaba si la fecha de inicio era exactamente hoy,
       * asi que este cliente se quedaba sin asignacion y `getDailyVisits` —que
       * arma la jornada desde las asignaciones— no lo enseñaba NUNCA, ni el
       * dia que vencia su cuota.
       *
       * Comprobado contra el servidor antes de arreglarlo: credito diario
       * fechado ayer, con su primera cuota venciendo hoy y PENDIENTE, sin
       * ninguna fila en `asignaciones_rutas` y ausente de la jornada de su
       * ruta.
       */
      expect(prisma.asignacionRuta.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clienteId: 'cliente-1',
            activa: true,
          }),
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  /**
   * Ningun credito se guarda sin ruta, mire quien lo cree.
   *
   * ── Por que es una regla y no una preferencia ──────────────────────────
   *
   * La jornada del cobrador se arma desde la ruta. Un credito sin ruta no
   * entra en la de nadie: existe, devenga mora y nadie va a cobrarlo.
   *
   * Medido en la base de desarrollo antes de poner la regla: 25 de 60
   * creditos vivos sin `rutaId`, casi todos de articulo, y CINCO clientes con
   * 8, 4, 4, 3 y 3 creditos cada uno sin una sola ruta, la mayoria ya EN_MORA.
   *
   * ── Por que no bastaba la validacion que ya habia ──────────────────────
   *
   * La de arriba mira la INTENCION —quien lo pide y que manda— y deja pasar
   * al COBRADOR suponiendo que su ruta se resolvera despues:
   *
   *     if (!rutaIndicada && !clienteTieneRuta && !loCreaUnCobrador) throw
   *
   * Si esa ruta no aparece, el credito nacia huerfano igual. La regla nueva
   * mira el RESULTADO, justo antes de guardar: si no hay ruta que poner, no
   * se guarda.
   */
  it('un cobrador sin ruta tampoco puede dejar un credito huerfano', async () => {
    const prisma = buildCreateLoanPrismaMock(RolUsuario.COBRADOR, {
      // Ni el cliente tiene asignacion...
      cliente: { asignacionesRuta: [] },
      usuario: { id: 'cobrador-1' },
    });
    // ...ni el cobrador tiene una ruta propia que heredar.
    prisma.ruta = { findFirst: jest.fn().mockResolvedValue(null) };

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 100000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 4,
        frecuenciaPago: FrecuenciaPago.SEMANAL,
        fechaInicio: '2026-06-12',
        creadoPorId: 'cobrador-1',
      }),
    ).rejects.toThrow(/ruta/i);
  });

  it('y el mensaje dice que hacer, no solo que no se pudo', async () => {
    // Quien lo lee esta creando el credito con el cliente delante. Un «no se
    // pudo» lo deja sin saber si es culpa suya, del cliente o del sistema.
    const prisma = buildCreateLoanPrismaMock(RolUsuario.COBRADOR, {
      cliente: { asignacionesRuta: [] },
      usuario: { id: 'cobrador-1' },
    });
    prisma.ruta = { findFirst: jest.fn().mockResolvedValue(null) };

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 100000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 4,
        frecuenciaPago: FrecuenciaPago.SEMANAL,
        fechaInicio: '2026-06-12',
        creadoPorId: 'cobrador-1',
      }),
    ).rejects.toThrow(/Asigne el cliente a una ruta|indique la ruta/i);
  });

  /**
   * Un credito a financiar de CERO no es un credito.
   *
   * Sin monto no hay cuotas, y sin cuotas no hay nada que cobrar: queda
   * ACTIVO para el sistema —suma a la cartera viva— y no existe para el
   * cobrador, porque la visita se arma desde la cuota.
   *
   * Medido en la base de desarrollo: CUATRO creditos de articulo por $0,00,
   * ACTIVOS y sin una sola cuota.
   */
  it('no crea un credito que quedaria en cero', async () => {
    const prisma = buildCreateLoanPrismaMock(RolUsuario.ADMIN);

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 0,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 4,
        frecuenciaPago: FrecuenciaPago.SEMANAL,
        fechaInicio: '2026-06-12',
        creadoPorId: 'usuario-1',
      }),
    ).rejects.toThrow(/quedaria en cero|nada que cobrar/i);
  });

  it('y el mensaje ofrece la salida: registrarlo como venta de contado', async () => {
    /*
     * El caso real no es un cero tecleado: es una cuota inicial que cubre el
     * precio entero. Quien lo hace no se equivoco de cifra, se equivoco de
     * operacion, y el mensaje tiene que decirle cual es la buena.
     */
    const prisma = buildCreateLoanPrismaMock(RolUsuario.ADMIN);

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 0,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 4,
        frecuenciaPago: FrecuenciaPago.SEMANAL,
        fechaInicio: '2026-06-12',
        creadoPorId: 'usuario-1',
      }),
    ).rejects.toThrow(/venta de contado/i);
  });

  it('no crea un credito si el cliente no tiene ruta', async () => {
    const prisma = buildCreateLoanPrismaMock(RolUsuario.ADMIN);
    prisma.cliente.findUnique = jest.fn().mockResolvedValue({
      id: 'cliente-1',
      nombres: 'Cliente',
      apellidos: 'Sin Ruta',
      dni: '111111111',
      telefono: '3112394628',
      enListaNegra: false,
      asignacionesRuta: [],
    });

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 100000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-06-12',
        fechaPrimerCobro: '2026-06-13',
        creadoPorId: 'admin-1',
      }),
    ).rejects.toThrow(/ruta/i);

    // Y no se alcanza a crear nada: sin ruta se corta antes de la transaccion.
    expect(prisma.prestamo.create).not.toHaveBeenCalled();
  });

  it('crea el credito cuando la ruta viene en la peticion, aunque el cliente no la tenga', async () => {
    const prisma = buildCreateLoanPrismaMock(RolUsuario.ADMIN);
    // La ruta del payload tiene que existir y estar activa: el servicio la
    // valida antes de asignarla (rutaPedida), ya no confia en el id crudo.
    prisma.ruta = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'ruta-1',
        cobradorId: 'cobrador-1',
        supervisorId: null,
        coordinadorId: null,
      }),
    };
    prisma.cliente.findUnique = jest.fn().mockResolvedValue({
      id: 'cliente-1',
      nombres: 'Cliente',
      apellidos: 'Sin Ruta',
      dni: '111111111',
      telefono: '3112394628',
      enListaNegra: false,
      asignacionesRuta: [],
    });

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        rutaId: 'ruta-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 100000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-05-15',
        fechaPrimerCobro: '2026-05-16',
        creadoPorId: 'admin-1',
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'prestamo-fecha-1' }));
  });

  it('rechaza que un cobrador asigne el credito a la ruta de otro', async () => {
    const prisma = buildCreateLoanPrismaMock(RolUsuario.COBRADOR);
    prisma.ruta = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'ruta-ajena',
        cobradorId: 'otro-cobrador',
        supervisorId: 'sup-1',
        coordinadorId: 'coord-1',
      }),
    };
    prisma.cliente.findUnique = jest.fn().mockResolvedValue({
      id: 'cliente-1',
      nombres: 'Cliente',
      apellidos: 'Ajeno',
      dni: '111111111',
      telefono: '3112394628',
      enListaNegra: false,
      asignacionesRuta: [],
    });

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        rutaId: 'ruta-ajena',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 100000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-06-12',
        fechaPrimerCobro: '2026-06-13',
        creadoPorId: 'cobrador-1',
      }),
    ).rejects.toThrow(/no te pertenece/i);
    // La fila del prestamo se crea antes dentro de la misma transaccion: lo
    // que no debe pasar es que llegue a la aprobacion ni a la asignacion de
    // ruta (en Postgres real el throw revierte todo; el doble no revierte).
    expect(prisma.aprobacion.create).not.toHaveBeenCalled();
    expect(prisma.asignacionRuta.create).not.toHaveBeenCalled();
  });

  it('permite a SUPER_ADMINISTRADOR crear crédito con fecha antigua', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-20T12:00:00-05:00'));
    const prisma = buildCreateLoanPrismaMock(RolUsuario.SUPER_ADMINISTRADOR);

    try {
      await expect(
        makeService(prisma).createLoan({
          clienteId: 'cliente-1',
          tipoPrestamo: TipoPrestamoDto.EFECTIVO,
          monto: 100000,
          tasaInteres: 10,
          tasaInteresMora: 2,
          plazoMeses: 1,
          cantidadCuotas: 12,
          frecuenciaPago: FrecuenciaPago.DIARIO,
          fechaInicio: '2026-05-15',
          fechaPrimerCobro: '2026-05-16',
          creadoPorId: 'superadmin-1',
        }),
      ).resolves.toEqual(expect.objectContaining({ id: 'prestamo-fecha-1' }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('bloquea a SUPERVISOR crear crédito con fecha antigua', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-20T12:00:00-05:00'));
    const prisma = buildCreateLoanPrismaMock(RolUsuario.SUPERVISOR, {
      usuario: { id: 'supervisor-1' },
      caja: {
        id: 'caja-supervisor-1',
        codigo: 'BASE-SUP-001',
        tipo: 'RUTA',
        nombre: 'Base Supervisor',
        responsableId: 'supervisor-1',
      },
    });

    try {
      await expect(
        makeService(prisma).createLoan({
          clienteId: 'cliente-1',
          tipoPrestamo: TipoPrestamoDto.EFECTIVO,
          monto: 100000,
          tasaInteres: 10,
          tasaInteresMora: 2,
          plazoMeses: 1,
          cantidadCuotas: 12,
          frecuenciaPago: FrecuenciaPago.DIARIO,
          fechaInicio: '2026-05-15',
          fechaPrimerCobro: '2026-06-21',
          creadoPorId: 'supervisor-1',
        }),
      ).rejects.toThrow(
        'No tienes permiso para crear créditos con fecha antigua.',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('bloquea fecha de primer cobro anterior a fecha del crédito incluso para ADMIN', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00-05:00'));
    const prisma = buildCreateLoanPrismaMock(RolUsuario.ADMIN);

    try {
      await expect(
        makeService(prisma).createLoan({
          clienteId: 'cliente-1',
          tipoPrestamo: TipoPrestamoDto.EFECTIVO,
          monto: 100000,
          tasaInteres: 10,
          tasaInteresMora: 2,
          plazoMeses: 1,
          cantidadCuotas: 12,
          frecuenciaPago: FrecuenciaPago.DIARIO,
          fechaInicio: '2026-06-20',
          fechaPrimerCobro: '2026-06-19',
          creadoPorId: 'admin-1',
        }),
      ).rejects.toThrow(
        'La fecha del primer cobro no puede ser anterior a la fecha del crédito.',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('resuelve caja de oficina para crédito administrativo aunque el cliente tenga ruta asignada', async () => {
    const tx = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          cobradorId: 'cobrador-1',
        }),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
            if (where?.tipo === 'RUTA') {
              return Promise.resolve({
                id: 'caja-ruta-1',
                codigo: 'CAJA-RUTA-1',
                tipo: 'RUTA',
                nombre: 'Caja Ruta Centro - Norte',
                saldoActual: 500000,
                rutaId: 'ruta-1',
                responsableId: 'cobrador-1',
              });
            }
            if (where?.codigo === 'CAJA-OFICINA') {
              return Promise.resolve({
                id: 'caja-oficina',
                codigo: 'CAJA-OFICINA',
                tipo: 'PRINCIPAL',
                nombre: 'Caja de Oficina',
                saldoActual: 1000000,
                rutaId: null,
                responsableId: null,
              });
            }
            return Promise.resolve(null);
          }),
      },
    };

    const service = makeService({});
    const caja = await service.resolverCajaDeOperacion(comoTransaccion(tx), {
      data: { rutaId: 'ruta-1' },
      creador: { id: 'admin-1', rol: RolUsuario.ADMIN },
      cliente: {
        asignacionesRuta: [
          {
            rutaId: 'ruta-1',
            cobradorId: 'cobrador-1',
            ruta: { id: 'ruta-1', cobradorId: 'cobrador-1' },
          },
        ],
      },
      requiereCajaRuta: false,
    });

    expect(caja).toMatchObject({
      id: 'caja-oficina',
      codigo: 'CAJA-OFICINA',
    });
    expect(tx.caja.findFirst).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tipo: 'RUTA',
          rutaId: 'ruta-1',
        }),
      }),
    );
  });

  it('resuelve caja propia para supervisor y no la caja del cobrador supervisado', async () => {
    const tx = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-supervisada-1',
          cobradorId: 'cobrador-1',
          supervisorId: 'supervisor-1',
        }),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
            if (where?.responsableId === 'supervisor-1') {
              return Promise.resolve({
                id: 'caja-supervisor-1',
                codigo: 'BASE-SUP-001',
                tipo: 'RUTA',
                nombre: 'Base Supervisor',
                saldoActual: 900000,
                rutaId: null,
                responsableId: 'supervisor-1',
              });
            }
            if (
              where?.tipo === 'RUTA' &&
              where?.rutaId === 'ruta-supervisada-1'
            ) {
              return Promise.resolve({
                id: 'caja-ruta-cobrador-1',
                codigo: 'CAJA-RUTA-001',
                tipo: 'RUTA',
                nombre: 'Caja Cobrador',
                saldoActual: 500000,
                rutaId: 'ruta-supervisada-1',
                responsableId: 'cobrador-1',
              });
            }
            if (where?.codigo === 'CAJA-OFICINA') {
              return Promise.resolve({
                id: 'caja-oficina',
                codigo: 'CAJA-OFICINA',
                tipo: 'PRINCIPAL',
                nombre: 'Caja de Oficina',
                saldoActual: 1000000,
              });
            }
            return Promise.resolve(null);
          }),
      },
    };

    const service = makeService({});
    const caja = await service.resolverCajaDeOperacion(comoTransaccion(tx), {
      data: {},
      creador: { id: 'supervisor-1', rol: RolUsuario.SUPERVISOR },
      cliente: {
        asignacionesRuta: [
          {
            rutaId: 'ruta-supervisada-1',
            cobradorId: 'cobrador-1',
            // Sin `supervisorId`: el metodo no lo lee -su firma pide los cuatro campos
            // que si usa-, asi que ponerlo aqui sugeria una regla que no existe. Quien
            // decide la caja es el cobrador de la ruta.
            ruta: {
              id: 'ruta-supervisada-1',
              cobradorId: 'cobrador-1',
            },
          },
        ],
      },
      requiereCajaRuta: true,
    });

    expect(caja).toMatchObject({
      id: 'caja-supervisor-1',
      responsableId: 'supervisor-1',
    });
    expect(tx.caja.findFirst).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          rutaId: 'ruta-supervisada-1',
        }),
      }),
    );
  });

  it('rechaza una caja explicita que no sea caja de ruta para un cobrador', async () => {
    const tx = {
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-principal-1',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          nombre: 'Caja de Oficina',
          saldoActual: 1000000,
          rutaId: null,
          responsableId: 'cobrador-1',
        }),
      },
    };

    await expect(
      makeService({}).resolverCajaDeOperacion(comoTransaccion(tx), {
        data: { cajaId: 'caja-principal-1' },
        creador: { id: 'cobrador-1', rol: RolUsuario.COBRADOR },
        cliente: { asignacionesRuta: [] },
        requiereCajaRuta: true,
      }),
    ).rejects.toThrow(
      'La caja indicada no es una caja/base de ruta válida para este operador.',
    );
  });

  it('registra desembolso contable desde caja de oficina para préstamo en efectivo autoaprobado', async () => {
    const prisma = {
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: RolUsuario.ADMIN }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ rutaId: 'ruta-1' }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'caja-oficina',
            tipo: 'PRINCIPAL',
            codigo: 'CAJA-OFICINA',
            saldoActual: 200000,
          })
          .mockResolvedValueOnce({
            id: 'caja-ruta-1',
            tipo: 'RUTA',
            codigo: 'CAJA-RUTA',
            saldoActual: 50000,
          }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'trx-desembolso-1' }),
      },
    };

    await makeService(prisma).registrarImpactoContablePrestamoAprobado({
      id: 'prestamo-cash-1',
      numeroPrestamo: 'PRES-1',
      clienteId: 'cliente-1',
      tipoPrestamo: 'EFECTIVO',
      monto: 120000,
      creadoPorId: 'admin-1',
    });

    expect(prisma.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tipo: TipoTransaccion.EGRESO,
          monto: 120000,
          tipoReferencia: 'PRESTAMO',
          referenciaId: 'prestamo-cash-1',
          cajaId: 'caja-oficina',
        }),
      }),
    );
    expect(mockLedger.registrarDesembolso).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: 'prestamo-cash-1',
        monto: 120000,
        cajaOrigenId: 'caja-oficina',
        accountCodeOrigen: '1.1.1',
        createdBy: 'admin-1',
      }),
    );
  });

  it('fecha el desembolso en efectivo con la fechaInicio del crédito', async () => {
    const prisma = {
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: RolUsuario.ADMIN }),
      },
      ruta: { findFirst: jest.fn().mockResolvedValue(null) },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina',
          tipo: 'PRINCIPAL',
          codigo: 'CAJA-OFICINA',
          saldoActual: 500000,
        }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'trx-fecha-1' }),
      },
    };
    const fechaInicio = new Date('2026-01-10T00:00:00-05:00');

    await makeService(prisma).registrarImpactoContablePrestamoAprobado({
      id: 'prestamo-fecha-2',
      numeroPrestamo: 'PRES-F2',
      clienteId: 'cliente-1',
      tipoPrestamo: 'EFECTIVO',
      monto: 100000,
      creadoPorId: 'admin-1',
      fechaInicio,
    });

    expect(prisma.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tipo: TipoTransaccion.EGRESO,
          tipoReferencia: 'PRESTAMO',
          fechaTransaccion: fechaInicio,
        }),
      }),
    );
  });

  it('registra desembolso contable desde caja de ruta cuando el préstamo en efectivo lo hace un cobrador', async () => {
    const prisma = {
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: RolUsuario.COBRADOR }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'ruta-cobrador-1' }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-ruta-1',
          tipo: 'RUTA',
          codigo: 'RUTA-001',
          saldoActual: 200000,
        }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'trx-desembolso-ruta-1' }),
      },
    };

    await makeService(prisma).registrarImpactoContablePrestamoAprobado({
      id: 'prestamo-cash-ruta-1',
      numeroPrestamo: 'PRES-RUTA-1',
      clienteId: 'cliente-1',
      tipoPrestamo: 'EFECTIVO',
      monto: 120000,
      creadoPorId: 'cobrador-1',
    });

    expect(prisma.caja.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          responsableId: 'cobrador-1',
          activa: true,
          tipo: 'RUTA',
        }),
      }),
    );
    expect(prisma.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cajaId: 'caja-ruta-1',
          tipo: TipoTransaccion.EGRESO,
          monto: 120000,
          tipoReferencia: 'PRESTAMO',
          referenciaId: 'prestamo-cash-ruta-1',
        }),
      }),
    );
    expect(mockLedger.registrarDesembolso).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: 'prestamo-cash-ruta-1',
        monto: 120000,
        cajaOrigenId: 'caja-ruta-1',
        accountCodeOrigen: '1.2.1',
        createdBy: 'cobrador-1',
      }),
    );
  });

  it('registra venta de artículo separando precio de venta, costo y cuota inicial', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ rutaId: 'ruta-1' }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValueOnce({
          id: 'caja-oficina',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
        }),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'trx-cuota-inicial-1' }),
      },
    };

    await makeService(prisma).registrarImpactoContablePrestamoAprobado({
      id: 'prestamo-art-1',
      numeroPrestamo: 'ART-1',
      clienteId: 'cliente-1',
      tipoPrestamo: 'ARTICULO',
      monto: 80000,
      cuotaInicial: 20000,
      precioVentaArticulo: 100000,
      costoArticulo: 65000,
      creadoPorId: 'admin-1',
      fechaInicio: new Date('2026-01-15T00:00:00-05:00'),
    });

    expect(prisma.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tipo: TipoTransaccion.INGRESO,
          monto: 20000,
          tipoReferencia: 'CUOTA_INICIAL',
          referenciaId: 'prestamo-art-1',
          // La cuota inicial se cobra el día del desembolso (fechaInicio),
          // no el día en que el sistema registró la operación.
          fechaTransaccion: new Date('2026-01-15T00:00:00-05:00'),
        }),
      }),
    );
    expect(mockLedger.registrarVentaArticulo).toHaveBeenCalledWith(
      expect.objectContaining({
        prestamoId: 'prestamo-art-1',
        precioVenta: 100000,
        costoArticulo: 65000,
        montoFinanciado: 80000,
        cuotaInicial: 20000,
        cajaId: 'caja-oficina',
        accountCodeCaja: '1.1.1',
        createdBy: 'admin-1',
      }),
    );
  });

  it('retorna el préstamo existente al reintentar creación con la misma idempotencyKey', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest.fn().mockResolvedValue({
          id: 'prestamo-existente-1',
          numeroPrestamo: 'PRES-EXISTENTE',
          idempotencyKey: 'offline-loan-1',
        }),
      },
      aprobacion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'approval-loan-1',
          referenciaId: 'prestamo-existente-1',
        }),
      },
    };

    const result = await makeService(prisma).createLoan({
      clienteId: 'cliente-1',
      tipoPrestamo: TipoPrestamoDto.EFECTIVO,
      monto: 100000,
      tasaInteres: 10,
      tasaInteresMora: 2,
      plazoMeses: 1,
      frecuenciaPago: FrecuenciaPago.MENSUAL,
      fechaInicio: '2026-05-15',
      creadoPorId: 'admin-1',
      idempotencyKey: 'offline-loan-1',
    });

    expect(result).toMatchObject({
      prestamoId: 'prestamo-existente-1',
      aprobacionId: 'approval-loan-1',
      idempotentReplay: true,
    });
  });

  it('no falla la creación pendiente si una notificación posterior a la aprobación falla', async () => {
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);
    mockPush.sendPushNotification.mockRejectedValueOnce(
      new Error('push temporalmente no disponible'),
    );

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prisma = {
      // Al quedar el credito en una ruta, la creacion registra la asignacion
      // del cliente a esa ruta: antes no pasaba porque no habia ruta.
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          cobradorId: 'cobrador-1',
        }),
      },
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Mario',
          apellidos: 'Baraka',
          dni: '111111111',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              activa: true,
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              ruta: {
                id: 'ruta-1',
                activa: true,
                eliminadoEn: null,
                cobradorId: 'cobrador-1',
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'supervisor-1',
          nombres: 'Supervisor',
          apellidos: 'Prueba',
          rol: RolUsuario.SUPERVISOR,
        }),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
            if (where?.responsableId === 'supervisor-1') {
              return Promise.resolve({
                id: 'caja-supervisor-1',
                codigo: 'BASE-SUP-001',
                tipo: 'RUTA',
                nombre: 'Base Supervisor',
                saldoActual: 10000000,
                responsableId: 'supervisor-1',
              });
            }
            return Promise.resolve(null);
          }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          numeroPrestamo: 'PRES-000001',
          clienteId: 'cliente-1',
          tipoPrestamo: 'EFECTIVO',
          tipoAmortizacion: 'INTERES_SIMPLE',
          monto: 5000000,
          cuotaInicial: 0,
          precioVentaArticulo: null,
          costoArticulo: null,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'DIARIO',
          cantidadCuotas: 12,
          estadoAprobacion: EstadoAprobacion.PENDIENTE,
          fechaInicio,
          producto: null,
          cuotas: [],
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-1',
        }),
      },
    };

    const result = await makeService(prisma).createLoan({
      clienteId: 'cliente-1',
      tipoPrestamo: TipoPrestamoDto.EFECTIVO,
      monto: 5000000,
      tasaInteres: 10,
      tasaInteresMora: 2,
      plazoMeses: 1,
      cantidadCuotas: 12,
      frecuenciaPago: FrecuenciaPago.DIARIO,
      fechaInicio: '2026-06-12',
      creadoPorId: 'supervisor-1',
    });

    expect(prisma.aprobacion.create).toHaveBeenCalled();
    expect(result).toMatchObject({
      id: 'prestamo-1',
      mensaje: 'Préstamo creado exitosamente. Pendiente de aprobación.',
      requiereAprobacion: true,
    });
  });

  it('crea efecto provisional para un crédito pendiente de revisión', async () => {
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prisma = {
      // Al quedar el credito en una ruta, la creacion registra la asignacion
      // del cliente a esa ruta: antes no pasaba porque no habia ruta.
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          cobradorId: 'cobrador-1',
        }),
      },
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Mario',
          apellidos: 'Baraka',
          dni: '111111111',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              activa: true,
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              ruta: {
                id: 'ruta-1',
                activa: true,
                eliminadoEn: null,
                cobradorId: 'cobrador-1',
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'supervisor-1',
          nombres: 'Supervisor',
          apellidos: 'Prueba',
          rol: RolUsuario.SUPERVISOR,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          nombre: 'Caja Oficina',
          saldoActual: 10000000,
        }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          numeroPrestamo: 'PRES-000001',
          clienteId: 'cliente-1',
          tipoPrestamo: 'EFECTIVO',
          tipoAmortizacion: 'INTERES_SIMPLE',
          monto: 5000000,
          cuotaInicial: 0,
          precioVentaArticulo: null,
          costoArticulo: null,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'DIARIO',
          cantidadCuotas: 12,
          estadoAprobacion: EstadoAprobacion.PENDIENTE,
          fechaInicio,
          productoId: null,
          producto: null,
          cuotas: [{ id: 'cuota-1' }, { id: 'cuota-2' }],
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-1',
        }),
      },
      efectoProvisional: {
        create: jest.fn().mockResolvedValue({ id: 'efecto-1' }),
      },
    };

    const result = await makeService(prisma).createLoan({
      clienteId: 'cliente-1',
      tipoPrestamo: TipoPrestamoDto.EFECTIVO,
      monto: 5000000,
      tasaInteres: 10,
      tasaInteresMora: 2,
      plazoMeses: 1,
      cantidadCuotas: 12,
      frecuenciaPago: FrecuenciaPago.DIARIO,
      fechaInicio: '2026-06-12',
      creadoPorId: 'supervisor-1',
    });

    expect(result).toMatchObject({
      id: 'prestamo-1',
      requiereAprobacion: true,
    });
    expect(prisma.efectoProvisional.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        aprobacionId: 'aprobacion-1',
        tipoAccion: 'NUEVO_PRESTAMO',
        tipoEntidad: 'Prestamo',
        entidadId: 'prestamo-1',
        estado: 'PENDIENTE_REVISION',
        aplicadoPorId: 'supervisor-1',
        rollbackData: expect.objectContaining({
          prestamoId: 'prestamo-1',
          cuotaIds: ['cuota-1', 'cuota-2'],
          productoId: null,
          stockDescontado: false,
          transaccionIds: ['trx-provisional-1'],
          journalEntryIds: ['journal-desembolso'],
          cajaOrigenId: 'caja-oficina',
          montoDesembolsado: 5000000,
          usuarioSolicitanteId: 'supervisor-1',
        }),
      }),
    });
  });

  it('permite a supervisor crear crédito con saldo en su base aunque Caja Oficina no tenga saldo', async () => {
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Mario',
          apellidos: 'Baraka',
          dni: '111111111',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              activa: true,
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              ruta: {
                id: 'ruta-1',
                activa: true,
                eliminadoEn: null,
                cobradorId: 'cobrador-1',
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'supervisor-1',
          nombres: 'Supervisor',
          apellidos: 'Prueba',
          rol: RolUsuario.SUPERVISOR,
        }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
            if (where?.codigo === 'CAJA-OFICINA') {
              return Promise.resolve({
                id: 'caja-oficina',
                codigo: 'CAJA-OFICINA',
                tipo: 'PRINCIPAL',
                nombre: 'Caja Oficina',
                saldoActual: 0,
                responsableId: 'admin-1',
              });
            }
            if (where?.responsableId === 'supervisor-1') {
              return Promise.resolve({
                id: 'caja-supervisor-1',
                codigo: 'BASE-SUP-001',
                tipo: 'RUTA',
                nombre: 'Base Supervisor',
                saldoActual: 10000000,
                responsableId: 'supervisor-1',
              });
            }
            return Promise.resolve(null);
          }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          numeroPrestamo: 'PRES-000001',
          clienteId: 'cliente-1',
          tipoPrestamo: 'EFECTIVO',
          tipoAmortizacion: 'INTERES_SIMPLE',
          monto: 500000,
          cuotaInicial: 0,
          precioVentaArticulo: null,
          costoArticulo: null,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'DIARIO',
          cantidadCuotas: 12,
          estadoAprobacion: EstadoAprobacion.PENDIENTE,
          fechaInicio,
          productoId: null,
          producto: null,
          cuotas: [{ id: 'cuota-1' }],
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-1',
        }),
      },
      efectoProvisional: {
        create: jest.fn().mockResolvedValue({ id: 'efecto-1' }),
      },
    };

    const result = await makeService(prisma).createLoan({
      clienteId: 'cliente-1',
      tipoPrestamo: TipoPrestamoDto.EFECTIVO,
      monto: 500000,
      tasaInteres: 10,
      tasaInteresMora: 2,
      plazoMeses: 1,
      cantidadCuotas: 12,
      frecuenciaPago: FrecuenciaPago.DIARIO,
      fechaInicio: '2026-06-12',
      creadoPorId: 'supervisor-1',
    });

    expect(result).toMatchObject({
      id: 'prestamo-1',
      requiereAprobacion: true,
    });
    expect(prisma.efectoProvisional.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        rollbackData: expect.objectContaining({
          cajaOrigenId: 'caja-supervisor-1',
        }),
      }),
    });
  });

  it('mantiene atómica la creación pendiente si falla el efecto provisional', async () => {
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prestamoCreado = {
      id: 'prestamo-atomico-1',
      numeroPrestamo: 'PRES-000099',
      clienteId: 'cliente-1',
      tipoPrestamo: 'EFECTIVO',
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto: 5000000,
      cuotaInicial: 0,
      precioVentaArticulo: null,
      costoArticulo: null,
      tasaInteres: 10,
      plazoMeses: 1,
      frecuenciaPago: 'DIARIO',
      cantidadCuotas: 12,
      estadoAprobacion: EstadoAprobacion.PENDIENTE,
      fechaInicio,
      productoId: null,
      producto: null,
      cuotas: [{ id: 'cuota-1' }],
    };

    const tx: {
      asignacionRuta: MetodosDeModelo;
      prestamo: MetodosDeModelo;
      ruta: MetodosDeModelo;
      caja: MetodosDeModelo;
      transaccion: MetodosDeModelo;
      aprobacion: MetodosDeModelo;
      efectoProvisional: MetodosDeModelo;
    } = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        create: jest.fn().mockResolvedValue(prestamoCreado),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          nombre: 'Caja Oficina',
          saldoActual: 10000000,
        }),
      },
      transaccion: {
        create: jest.fn().mockResolvedValue({
          id: 'trx-provisional-1',
          numeroTransaccion: 'T-001',
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-atomico-1',
        }),
      },
      efectoProvisional: {
        create: jest
          .fn()
          .mockRejectedValue(new Error('fallo efecto provisional')),
      },
    };

    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Mario',
          apellidos: 'Baraka',
          dni: '111111111',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              activa: true,
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              ruta: {
                id: 'ruta-1',
                activa: true,
                eliminadoEn: null,
                cobradorId: 'cobrador-1',
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'supervisor-1',
          nombres: 'Supervisor',
          apellidos: 'Prueba',
          rol: RolUsuario.SUPERVISOR,
        }),
      },
      caja: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
            if (where?.responsableId === 'supervisor-1') {
              return Promise.resolve({
                id: 'caja-supervisor-1',
                codigo: 'BASE-SUP-001',
                tipo: 'RUTA',
                nombre: 'Base Supervisor',
                saldoActual: 10000000,
                responsableId: 'supervisor-1',
              });
            }
            return Promise.resolve(null);
          }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest
          .fn()
          .mockRejectedValue(new Error('prestamo creado fuera de transaccion')),
      },
    };

    await expect(
      makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 5000000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-06-12',
        creadoPorId: 'supervisor-1',
      }),
    ).rejects.toThrow('fallo efecto provisional');

    expect(prisma.prestamo.create).not.toHaveBeenCalled();
    expect(tx.prestamo.create).toHaveBeenCalled();
    expect(tx.transaccion.create).toHaveBeenCalled();
    expect(tx.aprobacion.create).toHaveBeenCalled();
    expect(tx.efectoProvisional.create).toHaveBeenCalled();
  });

  it('guarda la asignación automática creada dentro del efecto provisional', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T12:00:00-05:00'));
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prestamoCreado = {
      id: 'prestamo-ruta-1',
      numeroPrestamo: 'PRES-000100',
      clienteId: 'cliente-1',
      tipoPrestamo: 'EFECTIVO',
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto: 100000,
      cuotaInicial: 0,
      precioVentaArticulo: null,
      costoArticulo: null,
      tasaInteres: 10,
      plazoMeses: 1,
      frecuenciaPago: 'DIARIO',
      cantidadCuotas: 12,
      estadoAprobacion: EstadoAprobacion.PENDIENTE,
      fechaInicio,
      productoId: null,
      producto: null,
      cuotas: [{ id: 'cuota-1' }],
    };

    const tx: {
      prestamo: MetodosDeModelo;
      ruta: MetodosDeModelo;
      caja: MetodosDeModelo;
      transaccion: MetodosDeModelo;
      asignacionRuta: MetodosDeModelo;
      aprobacion: MetodosDeModelo;
      efectoProvisional: MetodosDeModelo;
    } = {
      prestamo: {
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue(prestamoCreado),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          cobradorId: 'cobrador-1',
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-ruta-1',
          codigo: 'RUTA-001',
          tipo: 'RUTA',
          nombre: 'Caja Ruta',
          saldoActual: 1000000,
          rutaId: 'ruta-1',
        }),
      },
      transaccion: {
        create: jest.fn().mockResolvedValue({
          id: 'trx-provisional-1',
          numeroTransaccion: 'T-001',
        }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 3 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-nueva' }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-ruta-1',
        }),
      },
      efectoProvisional: {
        create: jest.fn().mockResolvedValue({ id: 'efecto-1' }),
      },
    };

    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Cliente',
          apellidos: 'Ruta',
          dni: '111111111',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cobrador-1',
          nombres: 'Cobrador',
          apellidos: 'Prueba',
          rol: RolUsuario.COBRADOR,
        }),
      },
      ruta: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ruta-1',
          cobradorId: 'cobrador-1',
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-ruta-1',
          nombre: 'Caja Ruta',
          saldoActual: 1000000,
        }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
      },
    };

    try {
      await makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 100000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-06-12',
        creadoPorId: 'cobrador-1',
      });
    } finally {
      jest.useRealTimers();
    }

    expect(tx.asignacionRuta.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        rutaId: 'ruta-1',
        clienteId: 'cliente-1',
        cobradorId: 'cobrador-1',
        ordenVisita: 4,
        activa: true,
      }),
    });
    expect(tx.efectoProvisional.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        rollbackData: expect.objectContaining({
          asignacionRutaId: 'asignacion-nueva',
        }),
        entidadesAfectadas: expect.objectContaining({
          asignacionRutaId: 'asignacion-nueva',
        }),
      }),
    });
  });

  it('recupera respuesta exitosa si ocurre un fallo inesperado después de crear la aprobación', async () => {
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Mario',
          apellidos: 'Baraka',
          dni: '111111111',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              activa: true,
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              ruta: {
                id: 'ruta-1',
                activa: true,
                eliminadoEn: null,
                cobradorId: 'cobrador-1',
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'supervisor-1',
          nombres: 'Supervisor',
          apellidos: 'Prueba',
          rol: RolUsuario.SUPERVISOR,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          nombre: 'Caja Oficina',
          saldoActual: 10000000,
        }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          numeroPrestamo: 'PRES-000001',
          clienteId: 'cliente-1',
          tipoPrestamo: 'EFECTIVO',
          tipoAmortizacion: 'INTERES_SIMPLE',
          monto: 5000000,
          cuotaInicial: 0,
          precioVentaArticulo: null,
          costoArticulo: null,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'DIARIO',
          cantidadCuotas: 12,
          estadoAprobacion: EstadoAprobacion.PENDIENTE,
          fechaInicio,
          producto: null,
          cuotas: [],
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-1',
        }),
      },
    };
    const service = makeService(prisma);
    service.efectoSecundarioFalso = jest
      .fn()
      .mockImplementation((label: string, action: () => Promise<unknown>) => {
        if (label === 'broadcast préstamos') {
          return Promise.reject(new Error('fallo secundario inesperado'));
        }
        return action();
      });

    const result = await service.createLoan({
      clienteId: 'cliente-1',
      tipoPrestamo: TipoPrestamoDto.EFECTIVO,
      monto: 5000000,
      tasaInteres: 10,
      tasaInteresMora: 2,
      plazoMeses: 1,
      cantidadCuotas: 12,
      frecuenciaPago: FrecuenciaPago.DIARIO,
      fechaInicio: '2026-06-12',
      creadoPorId: 'supervisor-1',
    });

    expect(prisma.aprobacion.create).toHaveBeenCalled();
    expect(result).toMatchObject({
      id: 'prestamo-1',
      aprobacionId: 'aprobacion-1',
      mensaje: 'Préstamo creado exitosamente. Pendiente de aprobación.',
      requiereAprobacion: true,
    });
  });

  it('no duplica la asignación activa de ruta al crear un crédito para un cliente ya asignado', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T12:00:00-05:00'));
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(false);

    const fechaInicio = new Date('2026-06-12T05:00:00.000Z');
    const prisma = {
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Epifanio',
          apellidos: 'Mena',
          dni: '22222222',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              id: 'asignacion-existente',
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              activa: true,
              ruta: {
                id: 'ruta-1',
                cobradorId: 'cobrador-1',
                activa: true,
                eliminadoEn: null,
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'supervisor-1',
          nombres: 'Supervisor',
          apellidos: 'Prueba',
          rol: RolUsuario.SUPERVISOR,
        }),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          nombre: 'Caja Oficina',
          saldoActual: 10000000,
        }),
      },
      prestamo: {
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          numeroPrestamo: 'PRES-000001',
          clienteId: 'cliente-1',
          tipoPrestamo: 'EFECTIVO',
          tipoAmortizacion: 'INTERES_SIMPLE',
          monto: 5000000,
          cuotaInicial: 0,
          precioVentaArticulo: null,
          costoArticulo: null,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'DIARIO',
          cantidadCuotas: 12,
          estadoAprobacion: EstadoAprobacion.PENDIENTE,
          fechaInicio,
          producto: null,
          cuotas: [],
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: 'aprobacion-1',
          referenciaId: 'prestamo-1',
        }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'asignacion-existente' }),
        aggregate: jest.fn(),
        create: jest.fn(),
      },
    };

    // El tipo se DERIVA del metodo. Va en `let` porque la prueba comprueba que, pese al
    // fallo del efecto secundario, la respuesta llega.
    let result: Awaited<ReturnType<LoansService['createLoan']>> | undefined;
    try {
      result = await makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 5000000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-06-12',
        creadoPorId: 'supervisor-1',
      });
    } finally {
      jest.useRealTimers();
    }

    expect(result).toMatchObject({
      id: 'prestamo-1',
      mensaje: 'Préstamo creado exitosamente. Pendiente de aprobación.',
      requiereAprobacion: true,
    });
    expect(prisma.asignacionRuta.findFirst).toHaveBeenCalledWith({
      where: {
        rutaId: 'ruta-1',
        clienteId: 'cliente-1',
        activa: true,
      },
      select: { id: true },
    });
    expect(prisma.asignacionRuta.create).not.toHaveBeenCalled();
  });

  function crearPrismaCreateLoanConRuta(
    rol: RolUsuario,
    fechaInicio: Date,
    autoAprobado = false,
  ) {
    return {
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nombres: 'Epifanio',
          apellidos: 'Mena',
          dni: '22222222',
          telefono: '3112394628',
          enListaNegra: false,
          asignacionesRuta: [
            {
              id: 'asignacion-existente',
              rutaId: 'ruta-1',
              cobradorId: 'cobrador-1',
              activa: true,
              ruta: {
                id: 'ruta-1',
                cobradorId: 'cobrador-1',
                activa: true,
                eliminadoEn: null,
              },
            },
          ],
        }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({
          id: autoAprobado ? 'actor-admin' : 'supervisor-1',
          nombres: autoAprobado ? 'Admin' : 'Supervisor',
          apellidos: 'Prueba',
          rol,
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      caja: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'caja-oficina',
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          nombre: 'Caja Oficina',
          saldoActual: 10000000,
        }),
      },
      prestamo: {
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockResolvedValue({
          id: autoAprobado ? 'prestamo-auto' : 'prestamo-1',
          numeroPrestamo: autoAprobado ? 'PRES-000002' : 'PRES-000001',
          clienteId: 'cliente-1',
          tipoPrestamo: 'EFECTIVO',
          tipoAmortizacion: 'INTERES_SIMPLE',
          monto: autoAprobado ? 500000 : 5000000,
          cuotaInicial: 0,
          precioVentaArticulo: null,
          costoArticulo: null,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'DIARIO',
          cantidadCuotas: 12,
          estado: autoAprobado
            ? EstadoPrestamo.ACTIVO
            : EstadoPrestamo.PENDIENTE_APROBACION,
          estadoAprobacion: autoAprobado
            ? EstadoAprobacion.APROBADO
            : EstadoAprobacion.PENDIENTE,
          fechaInicio,
          producto: null,
          cuotas: [],
        }),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({
          id: autoAprobado ? 'aprobacion-auto' : 'aprobacion-1',
          referenciaId: autoAprobado ? 'prestamo-auto' : 'prestamo-1',
        }),
      },
      efectoProvisional: {
        create: jest.fn(),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ id: 'asignacion-existente' }),
        aggregate: jest.fn(),
        create: jest.fn(),
      },
    };
  }

  it('cuando esCarteraPrevia es true con fecha anterior y rol ADMIN no consulta ni descuenta caja', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T12:00:00-05:00'));
    mockConfig.shouldAutoApproveCredits.mockResolvedValueOnce(true);

    const fechaAntigua = new Date('2026-02-01T05:00:00.000Z');
    const prisma = crearPrismaCreateLoanConRuta(
      RolUsuario.ADMIN,
      fechaAntigua,
      true,
    );

    let result: Awaited<ReturnType<LoansService['createLoan']>> | undefined;
    try {
      result = await makeService(prisma).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 500000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-02-01',
        creadoPorId: 'actor-admin',
        esCarteraPrevia: true,
      });
    } finally {
      jest.useRealTimers();
    }

    expect(prisma.caja.findFirst).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      id: 'prestamo-auto',
      requiereAprobacion: false,
    });
  });

  it('rechaza esCarteraPrevia si la fecha del crédito es hoy', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T12:00:00-05:00'));
    const prisma = crearPrismaCreateLoanConRuta(
      RolUsuario.ADMIN,
      new Date('2026-06-12T05:00:00.000Z'),
      true,
    );

    try {
      await expect(
        makeService(prisma).createLoan({
          clienteId: 'cliente-1',
          tipoPrestamo: TipoPrestamoDto.EFECTIVO,
          monto: 500000,
          tasaInteres: 10,
          tasaInteresMora: 2,
          plazoMeses: 1,
          cantidadCuotas: 12,
          frecuenciaPago: FrecuenciaPago.DIARIO,
          fechaInicio: '2026-06-12',
          creadoPorId: 'actor-admin',
          esCarteraPrevia: true,
        }),
      ).rejects.toThrow('fecha anterior a hoy');
    } finally {
      jest.useRealTimers();
    }
  });

  it('diferencia las notificaciones de aprobación entre préstamo en efectivo y crédito de artículo', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-12T12:00:00-05:00'));
    mockConfig.shouldAutoApproveCredits.mockResolvedValue(true);
    mockNotifications.create.mockClear();

    const fechaInicio = new Date('2026-06-11T05:00:00.000Z');
    const prismaEfectivo = crearPrismaCreateLoanConRuta(
      RolUsuario.ADMIN,
      fechaInicio,
      true,
    );
    const prismaArticulo = {
      ...crearPrismaCreateLoanConRuta(RolUsuario.ADMIN, fechaInicio, true),
      producto: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prod-1',
          nombre: 'Televisor 43',
          costo: 1000000,
          stock: 3,
          activo: true,
        }),
      },
    };
    prismaArticulo.prestamo.create.mockResolvedValueOnce({
      id: 'prestamo-art-1',
      numeroPrestamo: 'CRED-000001',
      clienteId: 'cliente-1',
      productoId: 'prod-1',
      tipoPrestamo: 'ARTICULO',
      tipoAmortizacion: 'INTERES_SIMPLE',
      monto: 1500000,
      precioVentaArticulo: 1800000,
      costoArticulo: 1000000,
      cuotaInicial: 300000,
      tasaInteres: 0,
      plazoMeses: 3,
      frecuenciaPago: 'MENSUAL',
      cantidadCuotas: 3,
      estado: EstadoPrestamo.ACTIVO,
      estadoAprobacion: EstadoAprobacion.APROBADO,
      fechaInicio,
      producto: { id: 'prod-1', nombre: 'Televisor 43', stock: 3 },
      cuotas: [],
    });

    try {
      await makeService(prismaEfectivo).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.EFECTIVO,
        monto: 500000,
        tasaInteres: 10,
        tasaInteresMora: 2,
        plazoMeses: 1,
        cantidadCuotas: 12,
        frecuenciaPago: FrecuenciaPago.DIARIO,
        fechaInicio: '2026-06-11',
        creadoPorId: 'actor-admin',
      });

      await makeService(prismaArticulo).createLoan({
        clienteId: 'cliente-1',
        tipoPrestamo: TipoPrestamoDto.ARTICULO,
        productoId: 'prod-1',
        monto: 1500000,
        tasaInteres: 0,
        tasaInteresMora: 2,
        plazoMeses: 3,
        cantidadCuotas: 3,
        frecuenciaPago: FrecuenciaPago.MENSUAL,
        fechaInicio: '2026-06-11',
        creadoPorId: 'actor-admin',
        cuotaInicial: 300000,
        esCarteraPrevia: true,
      });
    } finally {
      jest.useRealTimers();
    }

    const titulos = (
      mockNotifications.create.mock.calls as Array<[{ titulo?: string }]>
    ).map(([arg]) => arg.titulo);
    expect(titulos).toContain('Préstamo Creado y Aprobado');
    expect(titulos).toContain('Crédito Creado y Aprobado');
  });

  describe('edición del crédito', () => {
    const credito = {
      id: 'prestamo-1',
      version: 4,
      monto: 900000,
      interesTotal: 270000,
      totalPagado: 0,
      tasaInteres: 20,
      cantidadCuotas: 6,
      plazoMeses: 2,
      frecuenciaPago: FrecuenciaPago.SEMANAL,
      tipoPrestamo: 'EFECTIVO',
      tipoAmortizacion: TipoAmortizacion.INTERES_SIMPLE,
      estado: EstadoPrestamo.EN_MORA,
      fechaInicio: new Date('2026-08-01T05:00:00Z'),
      fechaPrimerCobro: new Date('2026-08-08T05:00:00Z'),
      cuotas: [],
    };

    function fixture(cuotas: object[] = []) {
      const prisma = {
        prestamo: {
          findFirst: jest.fn().mockResolvedValue({ ...credito, cuotas }),
          update: jest.fn().mockResolvedValue(credito),
        },
        cuota: {
          deleteMany: jest.fn().mockResolvedValue({ count: cuotas.length }),
          createMany: jest.fn().mockResolvedValue({ count: 6 }),
        },
      };
      return { prisma, service: makeService(prisma) };
    }

    it('respeta el plazo exacto y el primer cobro, y guarda la misma proyección', async () => {
      const { prisma, service } = fixture();
      const cambios = { tasaInteres: 18, version: 4 };
      const plan = await service.simularEdicion(credito.id, cambios);

      expect(plan).toMatchObject({
        interesTotal: 243000,
        totalFinal: 1143000,
        cuotaProyectada: 190500,
        plazoInteresMeses: 1.5,
      });
      expect(plan.cuotas[0].fechaVencimiento.toISOString().slice(0, 10)).toBe(
        '2026-08-08',
      );
      expect(prisma.prestamo.update).not.toHaveBeenCalled();

      await service.updateLoan(credito.id, cambios, 'admin-1');

      expect(prisma.cuota.createMany).toHaveBeenCalledWith({
        data: plan.cuotas.map((cuota) => ({
          ...cuota,
          prestamoId: credito.id,
        })),
      });
      expect(prisma.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: credito.id, version: 4, eliminadoEn: null },
          data: expect.objectContaining({
            interesTotal: 243000,
            saldoPendiente: 1143000,
          }),
        }),
      );
      // El calendario nuevo se recalcula completo: con las cuotas futuras
      // (el tiempo de la prueba está en junio y el plan arranca en agosto)
      // el crédito ya no tiene vencidas y el estado se resincroniza a
      // ACTIVO, igual que en la edición administrativa.
      expect(prisma.prestamo.update.mock.calls[0][0].data.estado).toBe(
        EstadoPrestamo.ACTIVO,
      );
    });

    it('al elegir dos meses explícitos los conserva al guardar, reabrir y volver a editar', async () => {
      const { prisma, service } = fixture();
      const cambios = { plazoMeses: 2, version: 4 };
      const antes = await service.getLoanById(credito.id);
      expect(antes).toMatchObject({
        plazoMeses: 2,
        plazoInteresMeses: 1.5,
        interesTotal: 270000,
      });

      const plan = await service.simularEdicion(credito.id, cambios);
      expect(plan).toMatchObject({
        plazoInteresMeses: 2,
        interesTotal: 360000,
        cuotaProyectada: 210000,
      });
      await service.updateLoan(credito.id, cambios, 'admin-1');
      const guardado = prisma.prestamo.update.mock.calls[0][0].data;
      expect(guardado).toMatchObject({
        plazoMeses: 2,
        interesTotal: 360000,
        saldoPendiente: 1260000,
      });
      prisma.prestamo.findFirst.mockResolvedValue({
        ...credito,
        ...guardado,
        version: 5,
      });

      const reabierto = await service.getLoanById(credito.id);
      expect(reabierto).toMatchObject({
        plazoMeses: 2,
        plazoInteresMeses: 2,
        interesTotal: 360000,
      });
      await expect(
        service.simularEdicion(credito.id, { tasaInteres: 18, version: 5 }),
      ).resolves.toMatchObject({ plazoInteresMeses: 2, interesTotal: 324000 });
    });

    it('cambiar la cantidad de cuotas no cambia por sí solo el plazo del interés pactado', async () => {
      const { prisma, service } = fixture();
      const cambios = { cantidadCuotas: 5 };
      await service.updateLoan(credito.id, cambios, 'admin-1');
      const guardado = prisma.prestamo.update.mock.calls[0][0].data;
      expect(guardado).toMatchObject({
        cantidadCuotas: 5,
        interesTotal: 270000,
      });
      prisma.prestamo.findFirst.mockResolvedValue({
        ...credito,
        ...guardado,
        version: 5,
      });
      await expect(
        service.simularEdicion(credito.id, { tasaInteres: 18, version: 5 }),
      ).resolves.toMatchObject({
        plazoInteresMeses: 1.5,
        interesTotal: 243000,
      });
    });

    it.each([1.5, 2])(
      'en Amortización la tasa se aplica una sola vez con plazo %s',
      async (plazoMeses) => {
        const { prisma, service } = fixture();
        const cambios = {
          tipoAmortizacion: TipoAmortizacion.INTERES_PLANO,
          plazoMeses,
        };
        const plan = await service.simularEdicion(credito.id, cambios);
        expect(plan).toMatchObject({
          interesTotal: 180000,
          cuotaProyectada: 180000,
          plazoInteresMeses: null,
        });
        await service.updateLoan(credito.id, cambios, 'admin-1');
        expect(prisma.prestamo.update.mock.calls[0][0].data).toMatchObject({
          interesTotal: 180000,
          tipoAmortizacion: TipoAmortizacion.INTERES_PLANO,
        });
      },
    );

    it('el crédito de artículo se edita sin generar interés de préstamo', async () => {
      const { prisma, service } = fixture();
      prisma.prestamo.findFirst.mockResolvedValue({
        ...credito,
        tipoPrestamo: 'ARTICULO',
      });
      const cambios = { monto: 600000, cantidadCuotas: 3 };
      const plan = await service.simularEdicion(credito.id, cambios);
      expect(plan).toMatchObject({
        interesTotal: 0,
        totalFinal: 600000,
        cuotaProyectada: 200000,
      });
      await service.updateLoan(credito.id, cambios, 'admin-1');
      expect(prisma.prestamo.update.mock.calls[0][0].data).toMatchObject({
        monto: 600000,
        interesTotal: 0,
      });
    });

    it.each([EstadoPrestamo.ACTIVO, EstadoPrestamo.PENDIENTE_APROBACION])(
      'no cambia EN_MORA a %s desde el editor',
      async (estado) => {
        const { prisma, service } = fixture();
        await expect(
          service.updateLoan(credito.id, { estado }, 'admin-1'),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(prisma.prestamo.update).not.toHaveBeenCalled();
        expect(prisma.cuota.deleteMany).not.toHaveBeenCalled();
      },
    );

    it('permite observaciones sin reemplazar cuotas que ya tienen cobros', async () => {
      const { prisma, service } = fixture([
        { estado: EstadoCuota.PARCIAL, montoPagado: 12000 },
      ]);
      const cambios = { tasaInteres: 18, version: 4 };
      await expect(
        service.simularEdicion(credito.id, cambios),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.updateLoan(credito.id, cambios, 'admin-1', RolUsuario.ADMIN),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.updateLoan(
          credito.id,
          { notas: 'No autorizada' },
          'coord-1',
          RolUsuario.COORDINADOR,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.updateLoan(
          credito.id,
          { garantia: 'Cambiar contrato' },
          'admin-1',
          RolUsuario.SUPER_ADMINISTRADOR,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await service.updateLoan(
        credito.id,
        { notas: 'Nota revisada', version: 4 },
        'admin-1',
        RolUsuario.ADMIN,
      );
      expect(prisma.cuota.deleteMany).not.toHaveBeenCalled();
      expect(prisma.prestamo.update.mock.calls[0][0].data).toEqual({
        notas: 'Nota revisada',
        estadoSincronizacion: 'PENDIENTE',
        version: { increment: 1 },
      });
    });

    it('rechaza guardar si cambió una cuota después de leer el calendario', async () => {
      const { prisma, service } = fixture([{ estado: EstadoCuota.PENDIENTE }]);
      prisma.cuota.deleteMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.updateLoan(credito.id, { tasaInteres: 18 }, 'admin-1'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.cuota.createMany).not.toHaveBeenCalled();
      expect(prisma.prestamo.update).not.toHaveBeenCalled();
    });
  });

  it('rechaza edición de préstamo si la versión enviada está vieja', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          version: 4,
          monto: 100000,
          tasaInteres: 10,
          plazoMeses: 1,
          frecuenciaPago: 'MENSUAL',
          estado: 'ACTIVO',
        }),
        update: jest.fn(),
      },
    };

    await expect(
      makeService(prisma).updateLoan(
        'prestamo-1',
        // Solo los dos campos que esta prueba ejercita: el DTO los declara opcionales.
        { monto: 120000, version: 3 },
        'admin-1',
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(prisma.prestamo.update).not.toHaveBeenCalled();
  });

  it('descuenta stock con una actualización condicional para evitar inventario negativo', async () => {
    const prisma = {
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await makeService(prisma).descontarStockSiDisponible('producto-1');

    expect(prisma.producto.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'producto-1',
        stock: { gte: 1 },
      },
      data: { stock: { decrement: 1 } },
    });
  });

  it('descuenta las unidades que se vendieron, no una', async () => {
    /*
     * El fallo que esto fija: el monto del prestamo se cobra por
     * `precio x cantidad`, y el descuento estaba escrito `decrement: 1`. Una
     * venta de tres telefonos sacaba uno del inventario.
     *
     * La condicion sigue dentro del `updateMany` —ahora `gte: 3`— porque leer
     * el stock y despues restarlo deja pasar dos aprobaciones simultaneas.
     */
    const prisma = {
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await makeService(prisma).descontarStockSiDisponible(
      'producto-1',
      undefined,
      3,
    );

    expect(prisma.producto.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'producto-1',
        stock: { gte: 3 },
      },
      data: { stock: { decrement: 3 } },
    });
  });

  it('dice cuantas unidades faltan cuando no alcanza el stock', async () => {
    // «Producto sin stock disponible» a secas hacia creer que no hay nada,
    // cuando lo que pasa es que hay menos de las que se piden.
    const prisma = {
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    await expect(
      makeService(prisma).descontarStockSiDisponible(
        'producto-1',
        undefined,
        3,
      ),
    ).rejects.toThrow('se necesitan 3 unidades');
  });

  it('rechaza el descuento de stock cuando otro proceso agotó el inventario', async () => {
    const prisma = {
      producto: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    await expect(
      makeService(prisma).descontarStockSiDisponible('producto-1'),
    ).rejects.toThrow('Producto sin stock disponible');
  });

  it('genera número de préstamo sin depender de count + 1', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn(),
      },
    };
    const service = makeService(prisma);

    await expect(service.generarNumeroPrestamo('ARTICULO')).resolves.toBe(
      'ART-000001',
    );
    await expect(service.generarNumeroPrestamo('EFECTIVO')).resolves.toBe(
      'PRES-000001',
    );
    expect(prisma.prestamo.count).not.toHaveBeenCalled();
  });
});

describe('LoansService reprogramacion concurrency controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const makeReprogramacionPrisma = () => ({
    aprobacion: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'aprobacion-1',
        estado: EstadoAprobacion.PENDIENTE,
        solicitadoPorId: 'cobrador-1',
        referenciaId: 'cuota-1',
        datosSolicitud: {
          cuotaId: 'cuota-1',
          clienteNombre: 'Ana Rojas',
          nuevaFecha: '2026-05-20',
        },
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      update: jest.fn().mockResolvedValue({}),
    },
    cuota: {
      update: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn().mockImplementation((cb) =>
      cb({
        aprobacion: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        cuota: {
          update: jest.fn().mockResolvedValue({}),
        },
      }),
    ),
  });

  it('no aplica una reprogramación si otro usuario ya tomó la aprobación', async () => {
    const prisma = makeReprogramacionPrisma();

    await expect(
      makeService(prisma).aprobarReprogramacion('aprobacion-1', 'admin-1'),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.cuota.update).not.toHaveBeenCalled();
    expect(prisma.aprobacion.update).not.toHaveBeenCalled();
    expect(mockNotifications.create).not.toHaveBeenCalled();
  });

  it('no rechaza una reprogramación si otro usuario ya tomó la aprobación', async () => {
    const prisma = makeReprogramacionPrisma();

    await expect(
      makeService(prisma).rechazarReprogramacion(
        'aprobacion-1',
        'admin-1',
        'No aplica',
      ),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.aprobacion.update).not.toHaveBeenCalled();
    expect(mockNotifications.create).not.toHaveBeenCalled();
  });

  it('reusa la aprobación existente cuando se repite la misma idempotencyKey en reprogramación', async () => {
    const prisma = {
      aprobacion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'aprobacion-reprogramacion-1',
          idempotencyKey: 'reprog-key-1',
          estado: EstadoAprobacion.PENDIENTE,
        }),
      },
    };

    const result = await makeService(prisma).solicitarReprogramacion({
      prestamoId: 'prestamo-1',
      cuotaId: 'cuota-1',
      nuevaFecha: '2026-05-20',
      motivo: 'Cliente solicita cambio',
      idempotencyKey: 'reprog-key-1',
      solicitadoPorId: 'cobrador-1',
    });

    expect(prisma.aprobacion.findUnique).toHaveBeenCalledWith({
      where: { idempotencyKey: 'reprog-key-1' },
    });
    expect(result).toEqual(
      expect.objectContaining({
        id: 'aprobacion-reprogramacion-1',
        idempotentReplay: true,
      }),
    );
  });

  it('normaliza idempotencyKey largas antes de crear la aprobación de reprogramación', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-11T12:00:00-05:00'));

    const prisma = {
      aprobacion: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'aprobacion-1' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          clienteId: 'cliente-1',
          numeroPrestamo: 'PRES-1',
          frecuenciaPago: 'DIARIO',
          cliente: { nombres: 'Ana', apellidos: 'Rojas' },
          cuotas: [
            {
              id: 'cuota-1',
              numeroCuota: 1,
              estado: 'PENDIENTE',
              fechaVencimiento: new Date('2026-06-10T12:00:00-05:00'),
              monto: 100000,
            },
          ],
        }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({
          rutaId: 'ruta-1',
          cobradorId: 'cobrador-1',
          ruta: { cobradorId: 'cobrador-ruta-1' },
        }),
      },
      rutaJornada: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'jornada-1',
          rutaId: 'ruta-1',
          fechaOperativa: '2026-06-10',
        }),
      },
      registroVisita: {
        upsert: jest.fn().mockResolvedValue({ id: 'visita-1' }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: RolUsuario.ADMIN }),
      },
    };

    const longKey = [
      'REPROGRAMACION_CIERRE_PENDIENTE',
      '4cad8b09-971f-4c9c-9d4a-db1bc8ba3452',
      '2026-06-10',
      'cliente-encarnacion-44444444-uuid-largo',
      'prestamo-encarnacion-uuid-largo-1234567890',
      'cuota-encarnacion-uuid-largo-1234567890',
      '2026-06-11',
    ].join(':');

    try {
      await makeService(prisma).solicitarReprogramacion({
        prestamoId: 'prestamo-1',
        cuotaId: 'cuota-1',
        nuevaFecha: '2026-06-11',
        motivo: 'Cliente pidió reprogramar para hoy',
        origenGestion: 'CIERRE_PENDIENTE',
        fechaOperativaRuta: '2026-06-10',
        idempotencyKey: longKey,
        solicitadoPorId: 'admin-1',
      });
    } finally {
      jest.useRealTimers();
    }

    const createArg = prisma.aprobacion.create.mock.calls[0][0];
    expect(createArg.data.idempotencyKey).toMatch(/^sha256:/);
    expect(createArg.data.idempotencyKey).toHaveLength(71);
  });

  it('exige fechaOperativaRuta cuando la reprogramación viene desde cierre pendiente', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00-05:00'));

    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      aprobacion: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          clienteId: 'cliente-1',
          numeroPrestamo: 'PRES-1',
          frecuenciaPago: 'SEMANAL',
          cliente: { nombres: 'Ana', apellidos: 'Rojas' },
          cuotas: [
            {
              id: 'cuota-1',
              numeroCuota: 1,
              estado: 'PENDIENTE',
              fechaVencimiento: new Date('2026-05-18T12:00:00-05:00'),
              monto: 100000,
            },
          ],
        }),
      },
    };

    await expect(
      makeService(prisma).solicitarReprogramacion({
        prestamoId: 'prestamo-1',
        cuotaId: 'cuota-1',
        nuevaFecha: '2026-06-02',
        motivo: 'Cliente solicita cambio',
        origenGestion: 'CIERRE_PENDIENTE',
        solicitadoPorId: 'cobrador-1',
      }),
    ).rejects.toThrow(
      'fechaOperativaRuta es requerida para reprogramaciones desde cierre pendiente',
    );

    jest.useRealTimers();
  });

  it('marca la visita como reprogramada al solicitar reprogramación desde cierre pendiente', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00-05:00'));

    const prisma = {
      aprobacion: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'aprobacion-1' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          clienteId: 'cliente-1',
          numeroPrestamo: 'PRES-1',
          frecuenciaPago: 'SEMANAL',
          cliente: { nombres: 'Ana', apellidos: 'Rojas' },
          cuotas: [
            {
              id: 'cuota-1',
              numeroCuota: 1,
              estado: 'PENDIENTE',
              fechaVencimiento: new Date('2026-05-18T12:00:00-05:00'),
              monto: 100000,
            },
          ],
        }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({
          rutaId: 'ruta-1',
          cobradorId: 'cobrador-1',
          ruta: { cobradorId: 'cobrador-ruta-1' },
        }),
      },
      rutaJornada: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'jornada-1',
          rutaId: 'ruta-1',
          fechaOperativa: '2026-05-27',
        }),
      },
      registroVisita: {
        upsert: jest.fn().mockResolvedValue({ id: 'visita-1' }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: RolUsuario.COBRADOR }),
      },
    };

    try {
      await makeService(prisma).solicitarReprogramacion({
        prestamoId: 'prestamo-1',
        cuotaId: 'cuota-1',
        nuevaFecha: '2026-06-02',
        motivo: 'Cliente solicita cambio',
        origenGestion: 'CIERRE_PENDIENTE',
        fechaOperativaRuta: '2026-05-27',
        solicitadoPorId: 'cobrador-1',
      });
    } finally {
      jest.useRealTimers();
    }

    expect(prisma.registroVisita.upsert).toHaveBeenCalledWith({
      where: {
        rutaId_clienteId_fechaVisita: {
          rutaId: 'ruta-1',
          clienteId: 'cliente-1',
          fechaVisita: '2026-05-27',
        },
      },
      create: expect.objectContaining({
        rutaId: 'ruta-1',
        clienteId: 'cliente-1',
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        fechaVisita: '2026-05-27',
        estadoVisita: 'reprogramado',
      }),
      update: expect.objectContaining({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        estadoVisita: 'reprogramado',
      }),
    });
    expect(prisma.aprobacion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          datosSolicitud: expect.objectContaining({
            fechaGestionOriginal: '2026-05-27',
            fechaOperativaRuta: '2026-05-27',
          }),
        }),
      }),
    );
  });

  it('no falla la reprogramación si falla la notificación a aprobadores', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-11T12:00:00-05:00'));
    mockNotifications.notifyApprovers.mockRejectedValueOnce(
      new Error('Servicio de notificaciones no disponible'),
    );

    const prisma = {
      aprobacion: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'aprobacion-1' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          clienteId: 'cliente-1',
          numeroPrestamo: 'PRES-1',
          frecuenciaPago: 'DIARIO',
          cliente: { nombres: 'Ana', apellidos: 'Rojas' },
          cuotas: [
            {
              id: 'cuota-1',
              numeroCuota: 1,
              estado: 'PENDIENTE',
              fechaVencimiento: new Date('2026-06-10T12:00:00-05:00'),
              monto: 100000,
            },
          ],
        }),
      },
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({
          rutaId: 'ruta-1',
          cobradorId: 'cobrador-1',
          ruta: { cobradorId: 'cobrador-ruta-1' },
        }),
      },
      rutaJornada: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'jornada-1',
          rutaId: 'ruta-1',
          fechaOperativa: '2026-06-10',
        }),
      },
      registroVisita: {
        upsert: jest.fn().mockResolvedValue({ id: 'visita-1' }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: RolUsuario.ADMIN }),
      },
    };

    let result:
      Awaited<ReturnType<LoansService['solicitarReprogramacion']>> | undefined;
    try {
      result = await makeService(prisma).solicitarReprogramacion({
        prestamoId: 'prestamo-1',
        cuotaId: 'cuota-1',
        nuevaFecha: '2026-06-11',
        motivo: 'Cliente pidió reprogramar para hoy',
        origenGestion: 'CIERRE_PENDIENTE',
        fechaOperativaRuta: '2026-06-10',
        solicitadoPorId: 'admin-1',
      });
    } finally {
      jest.useRealTimers();
    }

    expect(result).toEqual(
      expect.objectContaining({
        mensaje:
          'Solicitud de reprogramacion enviada y aplicada provisionalmente',
        aprobacion: expect.objectContaining({ id: 'aprobacion-1' }),
      }),
    );
    expect(prisma.registroVisita.upsert).toHaveBeenCalled();
    expect(prisma.aprobacion.create).toHaveBeenCalled();
  });
});

describe('LoansService calcularInteresPlano', () => {
  it('calcula interes plano correctamente para 5M, 10%, 12 cuotas', () => {
    const service = makeService({});
    const result = service.calcularInteresPlanoParaPrueba(5000000, 10, 12);

    expect(result.interesTotal).toBe(500000);
    expect(result.cuotaFija).toBe(458333);
    expect(result.tabla).toHaveLength(12);

    const totalCuotas = result.tabla.reduce(
      (sum: number, c: (typeof result.tabla)[number]) => sum + c.monto,
      0,
    );
    expect(totalCuotas).toBe(5500000);
    expect(result.tabla[0].monto).toBe(458333);
    expect(result.tabla.at(-1)?.monto).toBe(458337);
    expect(result.tabla.at(-1)?.saldoRestante).toBe(0);
  });
});

/**
 * Los mismos casos que `__tests__/lib/interes.test.ts` del frontend.
 *
 * `lib/interes.ts` del frontend es una copia a mano de esta formula: el
 * formulario tiene que mostrar el interes mientras se escribe, sin preguntarle
 * al servidor en cada tecla. El frontend ya fijaba estos catorce valores; aqui
 * no habia mas que dos aserciones sueltas, asi que se podia cambiar la formula
 * del servidor y dejar la suite en verde mientras la pantalla seguia mostrando
 * la cifra vieja.
 *
 * Con los mismos valores en los dos lados, tocar uno solo rompe una prueba.
 * Si la regla cambia de verdad, hay que cambiar las dos a la vez.
 */
describe('LoansService interes: mismos valores que el frontend', () => {
  /** El interes plano no depende del numero de cuotas; se pasa 1 por pasar algo. */
  const plano = (capital: number, tasa: number) =>
    makeService({}).calcularInteresPlanoParaPrueba(capital, tasa, 1)
      .interesTotal;

  /**
   * Interes simple: se pide al propio servicio, no se recalcula aqui.
   *
   * Reimplementar la formula en la prueba la dejaria comprobandose a si misma
   * y el dia que cambiara el servicio esta seguiria en verde.
   */
  const simple = (capital: number, tasa: number, meses: number) =>
    makeService({}).calcularInteresYCuotas(
      TipoAmortizacion.INTERES_SIMPLE,
      capital,
      tasa,
      1,
      meses,
      FrecuenciaPago.MENSUAL,
      new Date('2026-01-01T00:00:00Z'),
    ).interesTotal;

  it('aplica la tasa una sola vez en interes plano', () => {
    expect(plano(100, 29)).toBe(29);
    expect(plano(1000, 2.3)).toBe(23);
    expect(plano(500000, 29)).toBe(145000);
    expect(plano(500000, 10)).toBe(50000);
  });

  it('trunca, no redondea', () => {
    expect(plano(300, 33.33)).toBe(99);
    expect(plano(650000, 33.33)).toBe(216645);
    expect(plano(1000, 2.35)).toBe(23);
  });

  it('aplica la tasa por cada mes en interes simple', () => {
    expect(simple(100, 29, 1)).toBe(29);
    expect(simple(500000, 10, 2)).toBe(100000);
  });

  it('cuenta minimo un mes, para que un plazo en cero no anule el interes', () => {
    expect(simple(500000, 10, 0)).toBe(50000);
  });

  it('devuelve cero sin capital o sin tasa', () => {
    expect(plano(0, 29)).toBe(0);
    expect(plano(500000, 0)).toBe(0);
    expect(simple(500000, 0, 6)).toBe(0);
  });

  /**
   * El frontend tambien comprueba que un capital NEGATIVO de cero, y aqui no:
   * con -100 al 29% por 3 meses este servicio devuelve -87. La diferencia es
   * real pero no se alcanza desde la aplicacion, y por eso no se "arregla":
   *
   *  - `calcularInteresPlano` si corta en capital <= 0; la rama de interes
   *    simple no.
   *  - Los DTO de crear y editar llevan @Min(0), y el credito de articulo pasa
   *    por Math.max(0, precio - cuota inicial).
   *  - La unica puerta abierta es POST /loans/simular, que recibe `@Body() body:
   *    any` sin DTO. Devuelve una proyeccion absurda y no guarda nada.
   *
   * El frontend corta en capital <= 0 porque un formulario si tiene valores a
   * medio escribir mientras se teclea. Por eso ese caso es suyo y no comun.
   */
});

describe('LoansService role scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('mantiene el alcance del vendedor aunque el listado solicite efectivo', async () => {
    const prisma = {
      prestamo: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { monto: 0, saldoPendiente: 0 } }),
      },
    };
    await makeService(prisma).getAllLoans(
      { tipo: 'EFECTIVO' },
      {
        id: 'vendedor-1',
        rol: RolUsuario.PUNTO_DE_VENTA,
      },
    );
    const where = expect.objectContaining({
      tipoPrestamo: 'ARTICULO',
      creadoPorId: 'vendedor-1',
    });
    expect(prisma.prestamo.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where }),
    );
    expect(prisma.prestamo.count).toHaveBeenCalledWith({ where });
  });

  it('busca el contrato de un vendedor dentro de sus propios créditos de artículo', async () => {
    const prisma = {
      prestamo: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    await expect(
      makeService(prisma).generarContrato('credito-ajeno', {
        id: 'vendedor-1',
        rol: RolUsuario.PUNTO_DE_VENTA,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(prisma.prestamo.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'credito-ajeno',
          eliminadoEn: null,
          AND: [{ tipoPrestamo: 'ARTICULO', creadoPorId: 'vendedor-1' }],
        },
      }),
    );
  });

  it('emite el contrato con el precio pactado, no con el precio unitario del catálogo', async () => {
    const pdf = jest
      .spyOn(ContratoArticulo, 'generarContratoPDF')
      .mockResolvedValue({
        data: Buffer.alloc(0),
        contentType: 'application/pdf',
        filename: 'contrato.pdf',
      });
    try {
      const credito = {
        tipoPrestamo: 'ARTICULO',
        numeroPrestamo: 'ART-PRUEBA',
        fechaInicio: new Date('2026-12-10'),
        frecuenciaPago: 'QUINCENAL',
        cantidadCuotas: 16,
        cuotas: [],
        precioProducto: { precio: 2500000 },
        precioVentaArticulo: 1680000,
        cuotaInicial: 240000,
        monto: 1440000,
      };
      const findUnique = jest.fn().mockResolvedValue(credito);
      const servicio = makeService({ prestamo: { findUnique } });
      await servicio.generarContrato('credito-prueba');
      expect(pdf).toHaveBeenCalledWith(
        expect.objectContaining({
          precioVentaPactado: 1680000,
          abonoInicial: 240000,
          montoFinanciado: 1440000,
          totalAPagar: 1440000,
        }),
      );
      findUnique.mockResolvedValueOnce({ ...credito, monto: 1680000 });
      await expect(servicio.generarContrato('credito-prueba')).rejects.toThrow(
        /no coinciden con el capital registrado/,
      );
      expect(pdf).toHaveBeenCalledTimes(1);
    } finally {
      pdf.mockRestore();
    }
  });

  it('forces loan list queries from collectors to loans assigned to their routes', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { monto: 0, saldoPendiente: 0 } }),
      },
    };
    const service = makeService(prisma);

    await service.getAllLoans(
      {
        estado: 'todos',
        ruta: 'todas',
        search: '',
        tipo: 'todos',
        page: 1,
        limit: 8,
      },
      { id: 'cobrador-propio', rol: RolUsuario.COBRADOR },
    );

    expect(prisma.prestamo.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eliminadoEn: null,
          // La ruta la lleva el crédito: el cobrador ve los créditos de su
          // ruta, no todos los del cliente.
          ruta: expect.objectContaining({
            is: expect.objectContaining({
              OR: expect.arrayContaining([
                expect.objectContaining({ cobradorId: 'cobrador-propio' }),
              ]),
            }),
          }),
        }),
      }),
    );
    expect(prisma.prestamo.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        eliminadoEn: null,
        ruta: expect.objectContaining({
          is: expect.objectContaining({
            OR: expect.arrayContaining([
              expect.objectContaining({ cobradorId: 'cobrador-propio' }),
            ]),
          }),
        }),
      }),
    });
  });

  it('calcula estadísticas de mora por cuotas vencidas aunque el estado siga ACTIVO', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { monto: 0, saldoPendiente: 0 } }),
      },
    };
    const service = makeService(prisma);

    await service.getAllLoans(
      {
        estado: 'todos',
        ruta: 'todas',
        search: '',
        tipo: 'todos',
        page: 1,
        limit: 8,
      },
      { id: 'admin-1', rol: RolUsuario.ADMIN },
    );

    // Se comprueba el sentido de la consulta y no su forma exacta: lo que
    // importa es que un préstamo con cuotas vencidas cuente como mora aunque
    // su estado siga en ACTIVO, y que entonces no se cuente además como activo
    // al día. Escribir aquí el objeto literal ataba la prueba a un `where`
    // concreto y la dejaba en rojo cada vez que la consulta se afinaba.
    /**
     * El `where` que se le pasa a `count`/`aggregate`, visto desde la prueba.
     *
     * No se usa `Prisma.PrestamoWhereInput` a proposito: la prueba inspecciona la forma
     * del filtro (que haya un `OR`, que dentro mire `cuotas.some.estado`), y el tipo de
     * Prisma, con todos sus operadores anidados, no deja leerlo sin castear en cada paso.
     * Lo que importa comprobar aqui es que las claves existan.
     */
    type AlcanceDeMora = {
      estado?: unknown;
      saldoPendiente?: unknown;
      OR?: AlcanceDeMora[];
      NOT?: AlcanceDeMora;
      cuotas?: { some?: { estado?: { in?: string[] } | string } };
    };
    type ArgsDeConteo = { where?: AlcanceDeMora; _sum?: unknown };

    const wheres = prisma.prestamo.count.mock.calls.map(
      ([argumento]: [ArgsDeConteo]) => argumento.where,
    );

    const porVencidas = (alcance?: AlcanceDeMora) => {
      const cuotas = alcance?.cuotas?.some;
      if (!cuotas) return false;
      // El estado puede venir como valor o como operador `{ in: [...] }`: las dos formas
      // aparecen en las consultas, y distinguirlas es justo lo que el `any` no hacia.
      const estados =
        typeof cuotas.estado === 'object' && cuotas.estado?.in
          ? cuotas.estado.in
          : [cuotas.estado];
      const miraLaFecha = JSON.stringify(cuotas).includes('fechaVencimiento');
      return estados.includes('VENCIDA') && miraLaFecha;
    };

    // `exigir` en vez de `expect(...).toBeDefined()` seguido de leer el valor: el
    // `toBeDefined` no le quita el `undefined` al tipo, y leerlo despues obligaba al `any`.
    const whereMora = exigir(
      wheres.find((w) => Array.isArray(w?.OR)),
      'el filtro de mora',
    );
    const orMora = exigir(whereMora.OR, 'el OR del filtro de mora');
    expect(orMora).toContainEqual({ estado: 'EN_MORA' });
    expect(orMora.some((alcance) => porVencidas(alcance))).toBe(true);
    // Sin saldo no hay mora, por mucho que la cuota esté vencida.
    expect(whereMora.saldoPendiente).toEqual({ gt: 0 });

    const whereActivos = exigir(
      wheres.find((w) => w?.estado === 'ACTIVO'),
      'el filtro de activos',
    );
    expect(porVencidas(whereActivos.NOT)).toBe(true);

    // La cartera en mora se suma con el mismo criterio que se cuenta.
    const [argumentoAgregado] = prisma.prestamo.aggregate.mock.calls.find(
      ([argumento]: [ArgsDeConteo]) => Array.isArray(argumento?.where?.OR),
    ) as [ArgsDeConteo];
    const orAgregado = exigir(
      argumentoAgregado.where?.OR,
      'el OR de la suma de cartera',
    );
    expect(orAgregado).toContainEqual({ estado: 'EN_MORA' });
    expect(orAgregado.some((alcance) => porVencidas(alcance))).toBe(true);
    expect(argumentoAgregado._sum).toEqual({ saldoPendiente: true });
  });

  it('calcula cartera con capital más interés para coincidir con la columna Monto', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({
            _sum: {
              monto: 8200000,
              interesTotal: 1000000,
              saldoPendiente: 8852000,
            },
          })
          .mockResolvedValueOnce({ _sum: { saldoPendiente: 8452000 } }),
      },
    };
    const service = makeService(prisma);

    const result = await service.getAllLoans(
      {
        estado: 'todos',
        ruta: 'todas',
        search: '',
        tipo: 'todos',
        page: 1,
        limit: 8,
      },
      { id: 'admin-1', rol: RolUsuario.ADMIN },
    );

    expect(prisma.prestamo.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        _sum: expect.objectContaining({
          monto: true,
          interesTotal: true,
          saldoPendiente: true,
        }),
      }),
    );
    expect(result.estadisticas.montoTotal).toBe(9200000);
    expect(result.estadisticas.montoPendiente).toBe(8852000);
    expect(result.estadisticas.moraTotal).toBe(8452000);
  });

  it('agrega sobre todos los créditos del filtro y del alcance, no solo la página', async () => {
    const prisma = {
      prestamo: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(2),
        aggregate: jest.fn().mockResolvedValue({ _sum: {} }),
      },
    };
    await makeService(prisma).getAllLoans(
      {
        frecuencia: 'QUINCENAL',
        ruta: 'ruta-filtrada',
        estado: 'PAGADO',
        search: 'PRES',
        page: 2,
        limit: 1,
      },
      { id: 'supervisor-1', rol: RolUsuario.SUPERVISOR },
    );
    const { where } = prisma.prestamo.findMany.mock.calls[0][0];
    expect(where).toMatchObject({
      frecuenciaPago: 'QUINCENAL',
      rutaId: 'ruta-filtrada',
      estado: 'PAGADO',
      ruta: { is: { supervisorId: 'supervisor-1' } },
    });
    expect(prisma.prestamo.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ AND: [where] }),
      }),
    );
    expect(prisma.prestamo.aggregate).toHaveBeenCalledWith(
      expect.not.objectContaining({ skip: expect.anything() }),
    );
  });

  it('does not return loan detail to a collector when the loan is not assigned to them', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.getLoanById('prestamo-ajeno', {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      }),
    ).rejects.toThrow('Préstamo no encontrado');

    expect(prisma.prestamo.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'prestamo-ajeno',
          eliminadoEn: null,
          // La ruta la lleva el crédito: el cobrador ve los créditos de su
          // ruta, no todos los del cliente.
          ruta: expect.objectContaining({
            is: expect.objectContaining({
              OR: expect.arrayContaining([
                expect.objectContaining({ cobradorId: 'cobrador-propio' }),
              ]),
            }),
          }),
        }),
      }),
    );
  });

  it('does not return loan cuotas to a collector when the loan is not assigned to them', async () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      cuota: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = makeService(prisma);

    await expect(
      service.getLoanCuotas('prestamo-ajeno', {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      }),
    ).rejects.toThrow('Préstamo no encontrado');

    expect(prisma.cuota.findMany).not.toHaveBeenCalled();
  });
});

describe('LoansService archive accounting reversal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('revierte caja, cartera, ingreso, costo e inventario cuando se archiva un crédito de artículo', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest.fn().mockResolvedValue({ id: 'prestamo-art-1' }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'prestamo-art-1',
          numeroPrestamo: 'ART-1',
          tipoPrestamo: 'ARTICULO',
          estado: 'ACTIVO',
          clienteId: 'cliente-1',
          monto: 1900000,
          saldoPendiente: 1900000,
          cuotaInicial: 500000,
          precioVentaArticulo: 2400000,
          costoArticulo: 2000000,
          cliente: { nombres: 'Adrian', apellidos: 'Murillo' },
        }),
      },
      aprobacion: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      journalEntry: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'journal-venta',
            lines: [
              {
                accountCode: '1.1.1',
                cajaId: 'caja-oficina',
                debitAmount: 500000,
                creditAmount: 0,
              },
              {
                accountCode: '1.3.1',
                cajaId: null,
                debitAmount: 1900000,
                creditAmount: 0,
              },
              {
                accountCode: '3.4',
                cajaId: null,
                debitAmount: 0,
                creditAmount: 2400000,
              },
              {
                accountCode: '5.1',
                cajaId: null,
                debitAmount: 2000000,
                creditAmount: 0,
              },
              {
                accountCode: '1.5',
                cajaId: null,
                debitAmount: 0,
                creditAmount: 2000000,
              },
            ],
          })
          .mockResolvedValueOnce(null),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'trx-cuota-inicial',
          cajaId: 'caja-oficina',
        }),
        count: jest.fn().mockResolvedValue(3),
        create: jest.fn().mockResolvedValue({ id: 'trx-reverso' }),
      },
      notificacion: {
        create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
      },
    };

    const prisma = {
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-art-1',
          numeroPrestamo: 'ART-1',
          tipoPrestamo: 'ARTICULO',
          estado: 'ACTIVO',
          clienteId: 'cliente-1',
          monto: 1900000,
          saldoPendiente: 1900000,
          cuotaInicial: 500000,
          precioVentaArticulo: 2400000,
          costoArticulo: 2000000,
          cliente: { nombres: 'Adrian', apellidos: 'Murillo' },
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    await makeService(prisma).archiveLoan('prestamo-art-1', {
      motivo: 'Prueba',
      archivarPorId: 'admin-1',
    });

    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cajaId: 'caja-oficina',
          tipo: TipoTransaccion.EGRESO,
          monto: 500000,
          tipoReferencia: 'REVERSO_CUOTA_INICIAL',
          referenciaId: 'prestamo-art-1',
        }),
      }),
    );
    expect(mockLedger.registrarAsiento).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceType: 'AJUSTE',
        referenceId: 'ARCHIVO:prestamo-art-1',
        lines: expect.arrayContaining([
          expect.objectContaining({ accountCode: '3.4', debitAmount: 2400000 }),
          expect.objectContaining({
            accountCode: '1.1.1',
            creditAmount: 500000,
            cajaId: 'caja-oficina',
            cajaDelta: -500000,
          }),
          expect.objectContaining({
            accountCode: '1.3.1',
            creditAmount: 1900000,
          }),
          expect.objectContaining({ accountCode: '1.5', debitAmount: 2000000 }),
          expect.objectContaining({
            accountCode: '5.1',
            creditAmount: 2000000,
          }),
        ]),
      }),
      tx,
    );
  });

  it('permite reparar la reversa contable de un crédito de artículo que ya estaba archivado', async () => {
    const tx = {
      journalEntry: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'journal-venta',
            lines: [
              {
                accountCode: '1.1.1',
                cajaId: 'caja-oficina',
                debitAmount: 500000,
                creditAmount: 0,
              },
              {
                accountCode: '1.3.1',
                cajaId: null,
                debitAmount: 1900000,
                creditAmount: 0,
              },
              {
                accountCode: '3.4',
                cajaId: null,
                debitAmount: 0,
                creditAmount: 2400000,
              },
              {
                accountCode: '5.1',
                cajaId: null,
                debitAmount: 2000000,
                creditAmount: 0,
              },
              {
                accountCode: '1.5',
                cajaId: null,
                debitAmount: 0,
                creditAmount: 2000000,
              },
            ],
          })
          .mockResolvedValueOnce(null),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'trx-cuota-inicial',
          cajaId: 'caja-oficina',
        }),
        count: jest.fn().mockResolvedValue(4),
        create: jest.fn().mockResolvedValue({ id: 'trx-reverso' }),
      },
    };
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-art-archivado',
          numeroPrestamo: 'ART-ARCH',
          tipoPrestamo: 'ARTICULO',
          estado: 'PERDIDA',
          clienteId: 'cliente-1',
          monto: 1900000,
          saldoPendiente: 1900000,
          cuotaInicial: 500000,
          cliente: { nombres: 'Adrian', apellidos: 'Murillo' },
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    const result = await makeService(prisma).archiveLoan(
      'prestamo-art-archivado',
      {
        motivo: 'Reparar reversa',
        archivarPorId: 'admin-1',
      },
    );

    expect(result.message).toContain('reversa contable verificada');
    expect(mockLedger.registrarAsiento).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceType: 'AJUSTE',
        referenceId: 'ARCHIVO:prestamo-art-archivado',
      }),
      tx,
    );
  });

  it('restaura el impacto contable de un crédito de artículo restaurado', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest.fn().mockResolvedValue({
          id: 'prestamo-art-restaurar',
          estado: 'ACTIVO',
          eliminadoEn: null,
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'prestamo-art-restaurar',
          eliminadoEn: new Date('2026-05-09T12:00:00-05:00'),
        }),
      },
      journalEntry: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'journal-archivo',
            lines: [
              {
                accountCode: '3.4',
                cajaId: null,
                debitAmount: 2400000,
                creditAmount: 0,
              },
              {
                accountCode: '1.1.1',
                cajaId: 'caja-oficina',
                debitAmount: 0,
                creditAmount: 500000,
                cajaDelta: -500000,
              },
              {
                accountCode: '1.3.1',
                cajaId: null,
                debitAmount: 0,
                creditAmount: 1900000,
              },
              {
                accountCode: '1.5',
                cajaId: null,
                debitAmount: 2000000,
                creditAmount: 0,
              },
              {
                accountCode: '5.1',
                cajaId: null,
                debitAmount: 0,
                creditAmount: 2000000,
              },
            ],
          })
          .mockResolvedValueOnce(null),
      },
      transaccion: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(5),
        create: jest.fn().mockResolvedValue({ id: 'trx-restauracion-cuota' }),
      },
    };
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-art-restaurar',
          numeroPrestamo: 'ART-REST',
          tipoPrestamo: 'ARTICULO',
          estado: 'PERDIDA',
          eliminadoEn: new Date('2026-05-09T12:00:00-05:00'),
          cuotas: [],
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    await makeService(prisma).restoreLoan(
      'prestamo-art-restaurar',
      { id: 'admin-1', rol: 'ADMIN' },
      'El cliente pagó la deuda; se reabre la cuenta.',
    );

    expect(tx.transaccion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cajaId: 'caja-oficina',
          tipo: TipoTransaccion.INGRESO,
          monto: 500000,
          tipoReferencia: 'RESTAURACION_CUOTA_INICIAL',
          referenciaId: 'prestamo-art-restaurar',
        }),
      }),
    );
    expect(mockLedger.registrarAsiento).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceType: 'AJUSTE',
        referenceId: 'RESTAURACION_ARCHIVO:prestamo-art-restaurar',
        lines: expect.arrayContaining([
          expect.objectContaining({
            accountCode: '3.4',
            creditAmount: 2400000,
          }),
          expect.objectContaining({
            accountCode: '1.1.1',
            debitAmount: 500000,
            cajaId: 'caja-oficina',
            cajaDelta: 500000,
          }),
          expect.objectContaining({
            accountCode: '1.3.1',
            debitAmount: 1900000,
          }),
          expect.objectContaining({
            accountCode: '1.5',
            creditAmount: 2000000,
          }),
          expect.objectContaining({ accountCode: '5.1', debitAmount: 2000000 }),
        ]),
      }),
      tx,
    );
    expect(mockGateway.broadcastPrestamosActualizados).toHaveBeenCalledWith(
      expect.objectContaining({
        accion: 'RESTAURAR',
        prestamoId: 'prestamo-art-restaurar',
      }),
    );
    expect(mockGateway.broadcastDashboardsActualizados).toHaveBeenCalled();
  });

  it('reapertura de un crédito de dinero: revierte el castigo y vuelve a EN_MORA si hay cuotas vencidas', async () => {
    const ayer = new Date();
    ayer.setDate(ayer.getDate() - 10);
    const cuotaVencida = {
      numeroCuota: 1,
      estado: 'VENCIDA',
      monto: 100_000,
      montoCapital: 90_000,
      montoInteres: 10_000,
      montoPagado: 0,
      montoInteresMora: 0,
      fechaVencimiento: ayer,
      fechaVencimientoProrroga: null,
      extensionId: null,
      fechaPago: null,
      _count: { detallesPago: 0 },
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      prestamo: {
        update: jest.fn().mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
          id: 'prestamo-efectivo',
          ...data,
        })),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'prestamo-efectivo',
          eliminadoEn: new Date('2026-05-09T12:00:00-05:00'),
        }),
      },
      journalEntry: {
        findFirst: jest
          .fn()
          // EFECTIVO: la reversa de artículo no consulta; la primera llamada
          // es la del CASTIGO_CARTERA.
          .mockResolvedValueOnce({
            id: 'castigo-1',
            lines: [
              { accountCode: '4.3', debitAmount: 300_000, creditAmount: 0 },
              { accountCode: '1.3.1', debitAmount: 0, creditAmount: 300_000 },
            ],
          })
          .mockResolvedValueOnce(null), // REVERSION_CASTIGO: no existía
      },
      transaccion: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma = {
      prestamo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prestamo-efectivo',
          numeroPrestamo: 'EF-1',
          tipoPrestamo: 'EFECTIVO',
          estado: 'PERDIDA',
          eliminadoEn: new Date('2026-05-09T12:00:00-05:00'),
          saldoPendiente: 300_000,
          cuotas: [cuotaVencida],
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    await expect(
      makeService(prisma).restoreLoan('prestamo-efectivo', { id: 'admin-1', rol: 'ADMIN' }, 'corto'),
    ).rejects.toThrow(/motivo/);

    await makeService(prisma).restoreLoan(
      'prestamo-efectivo',
      { id: 'admin-1', rol: 'ADMIN' },
      'El cliente se comprometió a pagar la obligación.',
    );

    expect(tx.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ estado: 'EN_MORA', eliminadoEn: null }),
      }),
    );
    expect(mockLedger.registrarAsiento).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceType: 'AJUSTE',
        referenceId: 'REVERSION_CASTIGO:prestamo-efectivo',
        lines: [
          { accountCode: '1.3.1', debitAmount: 300_000 },
          { accountCode: '4.3', creditAmount: 300_000 },
        ],
      }),
      tx,
    );
  });
});

describe('Corrección administrativa de la fecha de una cuota', () => {
  const en30 = new Date();
  en30.setDate(en30.getDate() + 30);
  const hace10 = new Date();
  hace10.setDate(hace10.getDate() - 10);
  const hace5 = new Date();
  hace5.setDate(hace5.getDate() - 5);

  const cuotaBase = {
    id: 'cuota-1',
    numeroCuota: 1,
    estado: 'PENDIENTE',
    monto: 100_000,
    montoCapital: 90_000,
    montoInteres: 10_000,
    montoPagado: 0,
    montoInteresMora: 0,
    fechaPago: null,
    extensionId: null,
    fechaVencimientoProrroga: null,
    fechaVencimiento: en30,
  };

  function prismaDeCuota(cuotas: object[], prestamoExtra: object = {}) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
      prestamo: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          estado: 'ACTIVO',
          eliminadoEn: null,
          cuotas,
          ...prestamoExtra,
        }),
        update: jest.fn().mockResolvedValue({ id: 'prestamo-1' }),
      },
      cuota: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'cuota-1',
            ...data,
          })),
      },
      detallePago: { count: jest.fn().mockResolvedValue(0) },
    };
    const prisma = {
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };
    return { prisma, tx };
  }

  it('mueve una cuota al pasado: queda VENCIDA y el crédito pasa a EN_MORA', async () => {
    const { prisma, tx } = prismaDeCuota([cuotaBase]);
    const servicio = makeService(prisma);

    const resultado = await servicio.corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
      nuevaFechaVencimiento: hace10.toISOString(),
      motivo: 'La cuota se digitó con la fecha equivocada.',
    });

    expect(tx.cuota.update).toHaveBeenCalledWith({
      where: { id: 'cuota-1' },
      data: expect.objectContaining({ estado: 'VENCIDA' }),
    });
    expect(tx.prestamo.update).toHaveBeenCalledWith({
      where: { id: 'prestamo-1' },
      data: expect.objectContaining({ estado: 'EN_MORA' }),
    });
    expect(resultado.estadoPrestamo).toBe('EN_MORA');
    expect(mockAudit.create).toHaveBeenCalledWith(
      expect.objectContaining({ accion: 'CORREGIR_FECHA_CUOTA' }),
    );
  });

  it('saca una cuota vencida al futuro: vuelve a PENDIENTE y el crédito a ACTIVO', async () => {
    const cuotaVencida = { ...cuotaBase, estado: 'VENCIDA', fechaVencimiento: hace10 };
    const { prisma, tx } = prismaDeCuota([cuotaVencida], { estado: 'EN_MORA' });

    const resultado = await makeService(prisma).corregirFechaCuota(
      'prestamo-1', 'cuota-1', 'admin-1',
      { nuevaFechaVencimiento: en30.toISOString(), motivo: 'El vencimiento real era otro.' },
    );

    expect(tx.cuota.update).toHaveBeenCalledWith({
      where: { id: 'cuota-1' },
      data: expect.objectContaining({ estado: 'PENDIENTE' }),
    });
    expect(tx.prestamo.update).toHaveBeenCalledWith({
      where: { id: 'prestamo-1' },
      data: expect.objectContaining({ estado: 'ACTIVO' }),
    });
    expect(resultado.estadoPrestamo).toBe('ACTIVO');
  });

  it('corrige cuotas con pagos o prórrogas conservando su estado y sus relaciones', async () => {
    // Con pagos aplicados la cuota conserva su estado PAGADA: la corrección
    // es del vencimiento pactado, no del cobro ya registrado.
    const conPago = { ...cuotaBase, estado: 'PAGADA', montoPagado: 50_000, fechaPago: hace5 };
    const { prisma, tx } = prismaDeCuota([conPago]);
    const resultado = await makeService(prisma).corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
      nuevaFechaVencimiento: hace10.toISOString(),
      motivo: 'La fecha de vencimiento se digitó mal.',
    });
    expect(tx.cuota.update).toHaveBeenCalledWith({
      where: { id: 'cuota-1' },
      data: expect.objectContaining({ estado: 'PAGADA' }),
    });
    expect(resultado.cuota.estado).toBe('PAGADA');

    // Con prórroga el estado PRORROGADA se conserva y la fecha efectiva
    // sigue siendo la de la prórroga, no la del vencimiento corregido.
    const conProrroga = {
      ...cuotaBase,
      estado: 'PRORROGADA',
      extensionId: 'ext-1',
      fechaVencimientoProrroga: en30,
    };
    const { prisma: prisma2, tx: tx2 } = prismaDeCuota([conProrroga]);
    await makeService(prisma2).corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
      nuevaFechaVencimiento: hace10.toISOString(),
      motivo: 'Se corrige el vencimiento original de la cuota.',
    });
    expect(tx2.cuota.update).toHaveBeenCalledWith({
      where: { id: 'cuota-1' },
      data: expect.objectContaining({ estado: 'PRORROGADA' }),
    });
  });

  it('exige motivo y permite la corrección documental en créditos cerrados', async () => {
    const { prisma } = prismaDeCuota([cuotaBase]);
    await expect(
      makeService(prisma).corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
        nuevaFechaVencimiento: en30.toISOString(),
        motivo: 'corto',
      }),
    ).rejects.toThrow(/motivo/);

    // Un crédito PAGADO conserva sus cuotas pagadas; corregir la fecha del
    // vencimiento es un ajuste documental que no reabre el crédito.
    const cuotaPagada = { ...cuotaBase, estado: 'PAGADA', montoPagado: 80_000, fechaPago: hace5 };
    const { prisma: prismaCerrado, tx: txCerrado } = prismaDeCuota([cuotaPagada], { estado: 'PAGADO' });
    const resultado = await makeService(prismaCerrado).corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
      nuevaFechaVencimiento: hace10.toISOString(),
      motivo: 'El vencimiento registrado era incorrecto.',
    });
    // El crédito no se reabre: si el servicio escribe en `prestamo` es solo
    // para sincronizar `fechaFin` con la última cuota corregida; el estado
    // debe seguir siendo PAGADO en cualquier escritura.
    for (const llamada of txCerrado.prestamo.update.mock.calls) {
      expect(llamada[0].data.estado).toBe('PAGADO');
    }
    expect(resultado.estadoPrestamo).toBe('PAGADO');
    expect(resultado.cuota.estado).toBe('PAGADA');
  });

  const cuotaConAbono = (detallesPago: number) => ({
    ...cuotaBase,
    estado: 'PAGADA',
    montoPagado: 100_000,
    fechaPago: hace5,
    _count: { detallesPago },
  });
  const corregirFechaAbono = (
    prisma: ReturnType<typeof prismaDeCuota>['prisma'],
  ) =>
    makeService(prisma).corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
      nuevaFechaPago: hace10.toISOString(),
      motivo: 'El abono importado quedó con la fecha del día siguiente.',
    });

  it('corrige la fecha del abono histórico sin tocar el vencimiento', async () => {
    // Cartera importada: la cuota tiene fechaPago pero ningún DetallePago real.
    const { prisma, tx } = prismaDeCuota([cuotaConAbono(0)]);
    const resultado = await corregirFechaAbono(prisma);
    expect(tx.cuota.update).toHaveBeenCalledWith({
      where: { id: 'cuota-1' },
      data: { fechaPago: expect.any(Date) },
    });
    expect(resultado.cuota.fechaPago).toEqual(expect.any(Date));
  });

  it('rechaza corregir la fecha del abono cuando la cuota tiene un pago real', async () => {
    const { prisma, tx } = prismaDeCuota([cuotaConAbono(1)]);
    await expect(corregirFechaAbono(prisma)).rejects.toThrow(/pago real/);
    expect(tx.cuota.update).not.toHaveBeenCalled();
  });

  it('en cartera histórica corrige la fecha del abono aunque la cuota tenga pago real', async () => {
    // El abono importado no genera Pago/DetallePago y no sale en el
    // historial: si la cuota además recibió un pago real posterior, la
    // fecha del abono importado solo se corrige aquí.
    const { prisma, tx } = prismaDeCuota([cuotaConAbono(1)], {
      cargaHistoricaEn: new Date('2026-01-01T00:00:00-05:00'),
    });
    const resultado = await corregirFechaAbono(prisma);
    expect(tx.cuota.update).toHaveBeenCalledWith({
      where: { id: 'cuota-1' },
      data: { fechaPago: expect.any(Date) },
    });
    expect(resultado.cuota.fechaPago).toEqual(expect.any(Date));
  });

  it.each([
    ['histórica', { cargaHistoricaEn: new Date('2026-01-01T00:00:00-05:00') }, true],
    ['normal', {}, false],
  ])(
    'fecha de abono en cuota sin abono, cartera %s',
    async (_nombre, prestamoExtra, debeAceptar) => {
      // En histórica el abono importado no sale en el historial y esta es la
      // única pantalla donde fecharlo: montoPagado 0 y fechaPago null deben
      // aceptar la fecha. En cartera normal no hay nada que fechar.
      const cuotaSinAbono = {
        ...cuotaBase,
        fechaPago: null,
        _count: { detallesPago: 0 },
      };
      const { prisma, tx } = prismaDeCuota([cuotaSinAbono], prestamoExtra);
      if (debeAceptar) {
        const resultado = await corregirFechaAbono(prisma);
        expect(tx.cuota.update).toHaveBeenCalledWith({
          where: { id: 'cuota-1' },
          data: { fechaPago: expect.any(Date) },
        });
        expect(resultado.cuota.fechaPago).toEqual(expect.any(Date));
      } else {
        await expect(corregirFechaAbono(prisma)).rejects.toThrow(/abono/);
        expect(tx.cuota.update).not.toHaveBeenCalled();
      }
    },
  );

  it('recalcula el resumen de mora del cliente en la misma transacción', async () => {
    // La corrección mueve el vencimiento: si la mora del cliente solo se
    // actualizara en el cron de las 6 a. m., el detalle quedaría viejo todo
    // el día. Este doble trae el delegado `cliente` para comprobar que el
    // recálculo sí corre dentro del tx de la corrección.
    const { prisma, tx } = prismaDeCuota([cuotaBase], { clienteId: 'cli-1' });
    const clienteFindUnique = jest.fn().mockResolvedValue({
      id: 'cli-1',
      nivelRiesgo: 'VERDE',
      nivelMoraNotificado: 1,
      enListaNegra: false,
      prestamos: [
        {
          frecuenciaPago: 'MENSUAL',
          cuotas: [
            {
              fechaVencimiento: hace10,
              fechaVencimientoProrroga: null,
            },
          ],
        },
      ],
    });
    const clienteUpdate = jest.fn().mockResolvedValue({});
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    (tx as Record<string, unknown>).cliente = {
      findUnique: clienteFindUnique,
      update: clienteUpdate,
    };
    (tx as Record<string, unknown>).registroAuditoria = {
      create: auditoriaCreate,
    };

    await makeService(prisma).corregirFechaCuota('prestamo-1', 'cuota-1', 'admin-1', {
      nuevaFechaVencimiento: hace10.toISOString(),
      motivo: 'La cuota se digitó con la fecha equivocada.',
    });

    expect(clienteFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'cli-1' } }),
    );
    // 10 días de atraso → nivel ROJO, y el cambio queda auditado.
    expect(clienteUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ nivelRiesgo: 'ROJO' }),
      }),
    );
    expect(auditoriaCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ accion: 'NIVEL_RIESGO_ACTUALIZADO' }),
      }),
    );
  });
});

describe('Reapertura autorizada de un crédito cerrado', () => {
  const cuotaPagada = {
    id: 'cuota-1',
    numeroCuota: 1,
    estado: 'PAGADA',
    monto: 100_000,
    montoCapital: 90_000,
    montoInteres: 10_000,
    montoPagado: 100_000,
    montoInteresMora: 0,
    fechaVencimiento: new Date(),
    fechaVencimientoProrroga: null,
    extensionId: null,
    fechaPago: new Date(),
    _count: { detallesPago: 1 },
  };
  const cuotaVencida = {
    ...cuotaPagada,
    id: 'cuota-2',
    numeroCuota: 2,
    estado: 'VENCIDA',
    montoPagado: 0,
    fechaPago: null,
    fechaVencimiento: new Date(Date.now() - 10 * 86400000),
    _count: { detallesPago: 0 },
  };

  function prismaDeReapertura(estado: string, cuotas: object[]) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'prestamo-1' }]),
      prestamo: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'prestamo-1',
          estado,
          version: 3,
          eliminadoEn: null,
          cuotas,
        }),
        update: jest.fn().mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
          id: 'prestamo-1',
          ...data,
        })),
      },
      registroAuditoria: {
        create: jest.fn().mockResolvedValue({ id: 'aud-1' }),
      },
    };
    const prisma = {
      $transaction: jest.fn().mockImplementation((cb: (t: unknown) => unknown) => cb(tx)),
    };
    return { prisma, tx };
  }

  const motivo = 'Corrección autorizada del capital registrado.';

  it('no deja un crédito liquidado activo sin saldo al cancelar una corrección', async () => {
    const { prisma, tx } = prismaDeReapertura('PAGADO', [cuotaPagada]);
    await expect(makeService(prisma).reabrirCreditoCerrado(
      'prestamo-1', 'admin-1', motivo, 'ADMIN',
    )).rejects.toThrow(/no tiene deuda pendiente/);
    expect(tx.prestamo.update).not.toHaveBeenCalled();
  });

  it('recupera un crédito mal cerrado con deuda futura y auditoría', async () => {
    const { prisma, tx } = prismaDeReapertura('PAGADO', [cuotaPagada, {
      ...cuotaVencida, estado: 'PENDIENTE', fechaVencimiento: new Date('2099-01-01'),
    }]);
    const resultado = await makeService(prisma).reabrirCreditoCerrado(
      'prestamo-1', 'admin-1', motivo, 'ADMIN',
    );
    expect(tx.prestamo.update).toHaveBeenCalledWith({
      where: { id: 'prestamo-1', version: 3 },
      data: expect.objectContaining({ estado: 'ACTIVO', estadoSincronizacion: 'PENDIENTE' }),
    });
    expect(tx.registroAuditoria.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        accion: 'REABRIR_CREDITO_CERRADO',
        entidadId: 'prestamo-1',
        usuarioId: 'admin-1',
        rolUsuario: 'ADMIN',
      }),
    });
    expect(resultado.estadoRestaurado).toBe('ACTIVO');
  });

  it('un INCUMPLIDO con cuotas vencidas vuelve a EN_MORA', async () => {
    const { prisma } = prismaDeReapertura('INCUMPLIDO', [cuotaPagada, cuotaVencida]);
    const resultado = await makeService(prisma).reabrirCreditoCerrado(
      'prestamo-1', 'admin-1', motivo, 'SUPER_ADMINISTRADOR',
    );
    expect(resultado.estadoRestaurado).toBe('EN_MORA');
  });

  it('rechaza roles sin autorización, motivo corto y créditos no cerrados', async () => {
    const { prisma } = prismaDeReapertura('PAGADO', [cuotaPagada]);
    await expect(
      makeService(prisma).reabrirCreditoCerrado('prestamo-1', 'cob-1', motivo, 'COBRADOR'),
    ).rejects.toThrow(/administración/);
    await expect(
      makeService(prisma).reabrirCreditoCerrado('prestamo-1', 'admin-1', 'corto', 'ADMIN'),
    ).rejects.toThrow(/motivo/);

    const { prisma: prismaActivo } = prismaDeReapertura('ACTIVO', [cuotaPagada]);
    await expect(
      makeService(prismaActivo).reabrirCreditoCerrado('prestamo-1', 'admin-1', motivo, 'ADMIN'),
    ).rejects.toThrow(/cerrados/);
  });
});

describe('La corrección de intereses del arranque', () => {
  // Corre en cada arranque del backend y toca dinero de clientes reales, así
  // que no puede "corregir" lo que ya está bien.
  const prestamoDiario = (interesGuardado: number) => ({
    id: 'prestamo-1',
    numeroPrestamo: 'PRES-45D',
    monto: 1_200_000,
    tasaInteres: 20,
    // 45 cuotas diarias son 1,5 meses, pero la columna es Int y guarda 2.
    plazoMeses: 2,
    cantidadCuotas: 45,
    frecuenciaPago: 'DIARIO',
    interesTotal: interesGuardado,
    saldoPendiente: 1_200_000 + interesGuardado,
    cuotas: Array.from({ length: 45 }, (_, i) => ({
      id: `cuota-${i + 1}`,
      numeroCuota: i + 1,
      estado: 'PENDIENTE',
    })),
  });

  const conPrestamo = (prestamo: Record<string, unknown>) => ({
    prestamo: {
      findMany: jest.fn().mockResolvedValue([prestamo]),
      update: jest.fn().mockResolvedValue({}),
    },
    cuota: { update: jest.fn().mockResolvedValue({}) },
  });

  it('deja en paz un crédito con plazo fraccionario bien calculado', async () => {
    // 1.200.000 al 20% por 1,5 meses son 360.000. Tomar el plazo guardado (2)
    // daba 480.000 y le sumaba 120.000 a la deuda del cliente, en cada
    // arranque.
    const prisma = conPrestamo(prestamoDiario(360_000));
    const service = makeService(prisma);

    const resultado = await service.fixInterestCalculations();

    expect(resultado.corrected).toBe(0);
    expect(prisma.prestamo.update).not.toHaveBeenCalled();
    expect(prisma.cuota.update).not.toHaveBeenCalled();
  });

  it('sí corrige uno que de verdad está mal, y reparte en pesos enteros', async () => {
    // Este viene con 300.000 cuando le corresponden 360.000.
    const prisma = conPrestamo(prestamoDiario(300_000));
    const service = makeService(prisma);

    const resultado = await service.fixInterestCalculations();

    expect(resultado.corrected).toBe(1);
    expect(prisma.prestamo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ interesTotal: 360_000 }),
      }),
    );

    // Los 60.000 de diferencia se reparten entre las 45 cuotas sin dejar
    // centavos ni perder pesos: 44 de 1.333 y la última con el residuo.
    const ajustes = prisma.cuota.update.mock.calls.map(
      ([argumento]) => argumento.data.monto.increment,
    );
    expect(ajustes.every((a: number) => Number.isInteger(a))).toBe(true);
    expect(ajustes.reduce((a: number, b: number) => a + b, 0)).toBe(60_000);
  });
});

describe('El arranque no reescribe deudas por su cuenta', () => {
  const original = process.env.AUTOFIX_INTERESES;
  afterEach(() => {
    if (original === undefined) delete process.env.AUTOFIX_INTERESES;
    else process.env.AUTOFIX_INTERESES = original;
  });

  const conServicio = () => {
    const prisma = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { ordenVisita: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 'asignacion-auto' }),
      },
      prestamo: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
      cuota: { update: jest.fn().mockResolvedValue({}) },
    };
    return { prisma, service: makeService(prisma) };
  };

  it('por defecto no toca nada al arrancar', async () => {
    // Reescribe interés y saldo de créditos vivos sin que nadie la invoque:
    // es una reparación de datos viejos, no algo de cada arranque.
    delete process.env.AUTOFIX_INTERESES;
    const { prisma, service } = conServicio();

    await service.onModuleInit();

    expect(prisma.prestamo.findMany).not.toHaveBeenCalled();
  });

  it('solo corre si se pide expresamente', async () => {
    process.env.AUTOFIX_INTERESES = '1';
    const { prisma, service } = conServicio();

    await service.onModuleInit();

    expect(prisma.prestamo.findMany).toHaveBeenCalled();
  });

  it('el endpoint la sigue pudiendo ejecutar a mano', async () => {
    // Apagada al arranque, pero disponible cuando alguien la pida, que además
    // deja rastro de quién la ejecutó.
    delete process.env.AUTOFIX_INTERESES;
    const { prisma, service } = conServicio();

    const resultado = await service.fixInterestCalculations();

    expect(prisma.prestamo.findMany).toHaveBeenCalled();
    expect(resultado.processed).toBe(0);
  });
});

describe('Reprogramaciones: jurisdicción por rol', () => {
  const solicitudes = [
    {
      id: 'ap-1',
      estado: 'PENDIENTE',
      datosSolicitud: { prestamoId: 'p-mia' },
      creadoEn: new Date(),
    },
    {
      id: 'ap-2',
      estado: 'PENDIENTE',
      datosSolicitud: { prestamoId: 'p-ajena' },
      creadoEn: new Date(),
    },
  ];

  function prismaConReprogramaciones() {
    return {
      aprobacion: {
        findMany: jest.fn().mockResolvedValue(solicitudes),
      },
      // el supervisor solo "es dueño" de p-mia
      prestamo: {
        update: jest
          .fn()
          .mockImplementation(({ data }: ArgsDePrismaEnMock) => ({
            id: 'prestamo-1',
            ...data,
          })),
        findMany: jest
          .fn()
          .mockImplementation(({ where }: ArgsDePrismaEnMock) => {
            const filtro = where?.id;
            const ids: string[] =
              typeof filtro === 'object' && filtro ? (filtro.in ?? []) : [];
            // simula el filtro por ruta.supervisorId: solo p-mia pasa
            return Promise.resolve(
              ids.filter((id) => id === 'p-mia').map((id) => ({ id })),
            );
          }),
      },
    };
  }

  it('el supervisor solo ve las reprogramaciones de sus rutas', async () => {
    const prisma = prismaConReprogramaciones();
    const service = makeService(prisma);
    const res = await service.listarReprogramacionesPendientes('PENDIENTE', {
      id: 'sup-1',
      rol: RolUsuario.SUPERVISOR,
    });
    expect(res.map((r) => r.id)).toEqual(['ap-1']);
  });

  it('el admin ve todas las reprogramaciones', async () => {
    const prisma = prismaConReprogramaciones();
    const service = makeService(prisma);
    const res = await service.listarReprogramacionesPendientes('PENDIENTE', {
      id: 'admin-1',
      rol: RolUsuario.ADMIN,
    });
    expect(res.map((r) => r.id)).toEqual(['ap-1', 'ap-2']);
    // sin restricción no hace falta consultar prestamos
    expect(prisma.prestamo.findMany).not.toHaveBeenCalled();
  });
});

/**
 * El tope de dias al reprogramar una cuota.
 *
 * La regla viene del documento de la propuesta: si el cliente no puede dar la
 * cuota, se le reprograma "pero que no pase del dia antes de la quincena", con el
 * ejemplo de que a una semana se reprograma un dia antes de la semana. O sea: la
 * cuota movida no debe pasar del periodo en curso. De ahi 6 para semanal y 14 para
 * quincenal.
 *
 * Estaba implementado y sin una sola prueba, y encima con un dia de desfase: la
 * fecha nueva se construye a las 12:00 y "hoy" a las 00:00, asi que la resta daba
 * N + 0,5 y `Math.round` la subia a N + 1. Con el tope semanal en 6 se permitian 5
 * dias. Ahora los dias se cuentan entre inicios de dia y el limite es el escrito.
 */
describe('El tope de dias al reprogramar una cuota', () => {
  /**
   * Fechas relativas a hoy en Bogota. Una fecha fija haria que estas pruebas
   * empezaran a fallar solas al pasar el tiempo.
   */
  const diaBogotaMas = (dias: number) => {
    const hoyKey = new Date().toLocaleDateString('en-CA', {
      timeZone: 'America/Bogota',
    });
    const d = new Date(`${hoyKey}T00:00:00.000-05:00`);
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
  };

  /**
   * El mock minimo para llegar a la validacion. `$transaction` lanza un centinela:
   * asi se ve si la fecha PASO el tope sin tener que simular las quince escrituras
   * que vienen despues.
   */
  const prismaPara = (frecuenciaPago: string) => ({
    aprobacion: { findUnique: jest.fn().mockResolvedValue(null) },
    prestamo: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'prestamo-1',
        clienteId: 'cliente-1',
        frecuenciaPago,
        cliente: { id: 'cliente-1', nombres: 'Ana', apellidos: 'Rojas' },
        cuotas: [
          {
            id: 'cuota-1',
            numeroCuota: 1,
            estado: 'PENDIENTE',
            fechaVencimiento: new Date(),
          },
        ],
      }),
    },
    $transaction: jest.fn(() => {
      throw new Error('PASO_EL_TOPE');
    }),
  });

  const solicitar = (frecuencia: string, nuevaFecha: string) =>
    makeService(prismaPara(frecuencia)).solicitarReprogramacion({
      prestamoId: 'prestamo-1',
      cuotaId: 'cuota-1',
      nuevaFecha,
      motivo: 'El cliente no puede hoy',
      solicitadoPorId: 'cobrador-1',
    });

  it.each([
    ['SEMANAL', 6],
    ['QUINCENAL', 14],
    ['MENSUAL', 30],
    ['DIARIO', 8],
  ])('%s admite %d dias y rechaza uno mas', async (frecuencia, limite) => {
    // Justo en el limite: pasa la validacion.
    await expect(solicitar(frecuencia, diaBogotaMas(limite))).rejects.toThrow(
      'PASO_EL_TOPE',
    );

    // Un dia mas alla: lo rechaza, y lo dice.
    await expect(
      solicitar(frecuencia, diaBogotaMas(limite + 1)),
    ).rejects.toThrow(/no puede exceder/);
  });

  it('admite reprogramar para hoy mismo', async () => {
    await expect(solicitar('SEMANAL', diaBogotaMas(0))).rejects.toThrow(
      'PASO_EL_TOPE',
    );
  });

  it('rechaza una fecha anterior a hoy', async () => {
    await expect(solicitar('SEMANAL', diaBogotaMas(-1))).rejects.toThrow(
      /no puede ser anterior/,
    );
  });

  it('una frecuencia desconocida cae al tope de 30 dias', async () => {
    await expect(solicitar('ANUAL', diaBogotaMas(30))).rejects.toThrow(
      'PASO_EL_TOPE',
    );
    await expect(solicitar('ANUAL', diaBogotaMas(31))).rejects.toThrow(
      /no puede exceder/,
    );
  });
});

/**
 * La reprogramacion del modal sigue entera despues de borrar el metodo viejo.
 *
 * Lo que tiene que seguir cumpliendose, y es lo que hace que un rechazo del dia
 * siguiente se pueda deshacer: la cuota se mueve YA, se crea la Aprobacion en
 * PENDIENTE, y se crea el efecto provisional con el `rollbackData` que guarda la
 * fecha ORIGINAL. Sin ese rollback el rechazo no tendria con que revertir.
 */
describe('La reprogramacion del modal deja el rastro para revertir', () => {
  const FECHA_ORIGINAL = new Date('2026-09-20T12:00:00.000-05:00');

  const diaBogotaMas = (dias: number) => {
    const hoyKey = new Date().toLocaleDateString('en-CA', {
      timeZone: 'America/Bogota',
    });
    const d = new Date(`${hoyKey}T00:00:00.000-05:00`);
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
  };

  const hacerPrisma = () => {
    const tx = {
      asignacionRuta: {
        findFirst: jest.fn().mockResolvedValue({ rutaId: 'ruta-1' }),
      },
      registroVisita: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      cuota: {
        update: jest.fn().mockResolvedValue({
          id: 'cuota-1',
          fechaVencimiento: new Date(),
        }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'cuota-1',
          fechaVencimiento: FECHA_ORIGINAL,
          estado: 'PENDIENTE',
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'cuota-1',
          fechaVencimiento: FECHA_ORIGINAL,
          estado: 'PENDIENTE',
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      extensionPago: {
        update: jest.fn().mockResolvedValue({}),
      },
      aprobacion: {
        create: jest.fn().mockResolvedValue({ id: 'aprobacion-1' }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      efectoProvisional: {
        create: jest.fn().mockResolvedValue({ id: 'efecto-1' }),
      },
      registroAuditoria: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'auditoria-1' }),
      },
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ rol: 'COBRADOR' }),
      },
      prestamo: { update: jest.fn().mockResolvedValue({}) },
      notificacion: { create: jest.fn().mockResolvedValue({}) },
    };

    return {
      tx,
      prisma: {
        aprobacion: { findUnique: jest.fn().mockResolvedValue(null) },
        prestamo: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'prestamo-1',
            clienteId: 'cliente-1',
            frecuenciaPago: 'SEMANAL',
            cliente: { id: 'cliente-1', nombres: 'Ana', apellidos: 'Rojas' },
            cuotas: [
              {
                id: 'cuota-1',
                numeroCuota: 3,
                estado: 'PENDIENTE',
                fechaVencimiento: FECHA_ORIGINAL,
              },
            ],
          }),
        },
        usuario: {
          findUnique: jest.fn().mockResolvedValue({ rol: 'COBRADOR' }),
        },
        $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
      },
    };
  };

  it('mueve la cuota, crea la aprobacion y guarda la fecha original para el rollback', async () => {
    const { tx, prisma } = hacerPrisma();

    // El mismo cuerpo que manda `reprogramarPrestamo` del frontend.
    await makeService(prisma).solicitarReprogramacion({
      prestamoId: 'prestamo-1',
      cuotaId: 'cuota-1',
      nuevaFecha: diaBogotaMas(3),
      motivo: 'El cliente no puede hoy',
      solicitadoPorId: 'cobrador-1',
    });

    // 1. Se aplica ya: la cuota se mueve.
    expect(tx.cuota.update).toHaveBeenCalled();

    // 2. Queda pendiente de revision.
    expect(tx.aprobacion.create).toHaveBeenCalled();

    // 3. Y queda con que deshacerlo: la fecha ORIGINAL, no la nueva.
    expect(tx.efectoProvisional.create).toHaveBeenCalled();
    const datos = tx.efectoProvisional.create.mock.calls[0][0]?.data;
    expect(datos?.estado).toBe('PENDIENTE_REVISION');
    expect(datos?.rollbackData?.fechaVencimientoOriginal).toBe(
      FECHA_ORIGINAL.toISOString(),
    );
    expect(datos?.rollbackData?.cuotaId).toBe('cuota-1');
  });

  it('en una cuota prorrogada mueve la fecha de la prórroga, no la base', async () => {
    const { tx, prisma } = hacerPrisma();
    const FECHA_PRORROGA = new Date('2026-10-05T12:00:00.000-05:00');
    prisma.prestamo.findUnique.mockResolvedValue({
      id: 'prestamo-1',
      clienteId: 'cliente-1',
      frecuenciaPago: 'SEMANAL',
      cliente: { id: 'cliente-1', nombres: 'Ana', apellidos: 'Rojas' },
      cuotas: [
        {
          id: 'cuota-1',
          numeroCuota: 3,
          estado: 'PRORROGADA',
          fechaVencimiento: FECHA_ORIGINAL,
          fechaVencimientoProrroga: FECHA_PRORROGA,
          extension: { id: 'ext-1', nuevaFechaVencimiento: FECHA_PRORROGA },
        },
      ],
    });

    await makeService(prisma).solicitarReprogramacion({
      prestamoId: 'prestamo-1',
      cuotaId: 'cuota-1',
      nuevaFecha: diaBogotaMas(3),
      motivo: 'El cliente no puede hoy',
      solicitadoPorId: 'cobrador-1',
    });

    // El vencimiento EFECTIVO es el de la prórroga: escribir la base no
    // movería nada en pantalla (la misma regla que corregirFechaCuota).
    const actualizacion = tx.cuota.update.mock.calls[0][0]?.data;
    expect(actualizacion?.fechaVencimientoProrroga).toBeInstanceOf(Date);
    expect(actualizacion?.fechaVencimiento).toBeUndefined();
    expect(tx.extensionPago.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { nuevaFechaVencimiento: expect.any(Date) },
      }),
    );

    // Y la reversa sabe qué campo restaurar.
    const datos = tx.efectoProvisional.create.mock.calls[0][0]?.data;
    expect(datos?.rollbackData?.movioProrroga).toBe(true);
    expect(datos?.rollbackData?.fechaVencimientoProrrogaOriginal).toBe(
      FECHA_PRORROGA.toISOString(),
    );
  });

  it('sin cuotaId reprograma la última pendiente con abonos, no la primera', async () => {
    const { tx, prisma } = hacerPrisma();
    // Cartera histórica: todas las cuotas tienen abonos parciales. La vigente
    // de cobro es la última con abonos — reprogramar la 1 no le sirve al que
    // ya va en la 19.
    prisma.prestamo.findUnique.mockResolvedValue({
      id: 'prestamo-1',
      clienteId: 'cliente-1',
      frecuenciaPago: 'QUINCENAL',
      cliente: { id: 'cliente-1', nombres: 'Ana', apellidos: 'Rojas' },
      cuotas: [
        {
          id: 'cuota-1',
          numeroCuota: 1,
          estado: 'PARCIAL',
          montoPagado: 20000,
          fechaPago: FECHA_ORIGINAL,
          fechaVencimiento: FECHA_ORIGINAL,
        },
        {
          id: 'cuota-2',
          numeroCuota: 2,
          estado: 'PENDIENTE',
          montoPagado: 0,
          fechaPago: null,
          fechaVencimiento: new Date('2026-10-01T12:00:00.000-05:00'),
        },
        {
          id: 'cuota-3',
          numeroCuota: 3,
          estado: 'PARCIAL',
          montoPagado: 5000,
          fechaPago: FECHA_ORIGINAL,
          fechaVencimiento: new Date('2026-11-01T12:00:00.000-05:00'),
        },
      ],
    });

    await makeService(prisma).solicitarReprogramacion({
      prestamoId: 'prestamo-1',
      nuevaFecha: diaBogotaMas(3),
      motivo: 'El cliente no puede hoy',
      solicitadoPorId: 'cobrador-1',
    });

    const actualizacion = tx.cuota.update.mock.calls[0][0];
    expect(actualizacion?.where?.id).toBe('cuota-3');
  });

  it('sin cuotaId ni abonos reprograma la pendiente de vencimiento más temprano', async () => {
    const { tx, prisma } = hacerPrisma();
    prisma.prestamo.findUnique.mockResolvedValue({
      id: 'prestamo-1',
      clienteId: 'cliente-1',
      frecuenciaPago: 'QUINCENAL',
      cliente: { id: 'cliente-1', nombres: 'Ana', apellidos: 'Rojas' },
      cuotas: [
        {
          id: 'cuota-1',
          numeroCuota: 2,
          estado: 'PENDIENTE',
          montoPagado: 0,
          fechaPago: null,
          fechaVencimiento: new Date('2026-11-01T12:00:00.000-05:00'),
        },
        {
          id: 'cuota-2',
          numeroCuota: 1,
          estado: 'PENDIENTE',
          montoPagado: 0,
          fechaPago: null,
          fechaVencimiento: new Date('2026-10-01T12:00:00.000-05:00'),
        },
      ],
    });

    await makeService(prisma).solicitarReprogramacion({
      prestamoId: 'prestamo-1',
      nuevaFecha: diaBogotaMas(3),
      motivo: 'El cliente no puede hoy',
      solicitadoPorId: 'cobrador-1',
    });

    // El número no manda: manda el vencimiento efectivo más temprano.
    const actualizacion = tx.cuota.update.mock.calls[0][0];
    expect(actualizacion?.where?.id).toBe('cuota-2');
  });
});
