/**
 * ============================================================
 * TESTS UNITARIOS — PaymentsService
 * ============================================================
 *
 * Cubre el flujo más crítico del sistema: registrar un pago.
 * Cada test es independiente (jest.clearAllMocks en afterEach).
 *
 * Para ejecutar: npx jest payments.service --no-coverage
 */

import { Test, TestingModule } from '@nestjs/testing';
import { PaymentsService } from './payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { AuditService } from '../audit/audit.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { StorageService } from '../upload/storage.service';
import { LedgerService } from '../accounting/ledger.service';
import { AccountingService } from '../accounting/accounting.service';
import { MoraService } from '../loans/mora.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  EstadoCuota,
  EstadoPrestamo,
  MetodoPago,
  Prisma,
  RolUsuario,
} from '@prisma/client';
import { dependenciaSinUsar } from '../common/testing/dobles';

/**
 * Exige que `create` haya devuelto un pago REGISTRADO antes de leerlo.
 *
 * `create` devuelve varias formas segun el camino: el pago registrado, el que ya
 * estaba registrado (reintento idempotente) y el que queda en revision sin pago
 * todavia. Estas pruebas comprueban el primero, y leian el desglose directamente:
 * compilaba porque el cliente de Prisma estaba tipado como `any` y con el todo el
 * retorno del metodo.
 *
 * Asi, si el servicio devolviera otra forma, la prueba dice cual llego en vez de
 * comparar contra `undefined` y fallar con un mensaje que no explica nada.
 */
const pagoRegistrado = <T>(resultado: T) => {
  if (
    !resultado ||
    typeof resultado !== 'object' ||
    !('descomposicion' in resultado)
  ) {
    throw new Error(
      `Se esperaba un pago registrado y llego: ${JSON.stringify(resultado)}`,
    );
  }
  // Se exige tambien `idempotentReplay`: hay dos formas con desglose y solo
  // una lo trae, y es la que estas pruebas comprueban.
  return resultado as Extract<
    T,
    { pago: unknown; descomposicion: unknown; idempotentReplay: unknown }
  >;
};

// ─────────────────────────────────────────────
// Mocks de los servicios de soporte (no críticos para estos tests)
// ─────────────────────────────────────────────
const mockNotificacionesService = {
  notifyCoordinator: jest.fn().mockResolvedValue(undefined),
  notifyApprovers: jest.fn().mockResolvedValue(undefined),
  notifyRolesDeduped: jest.fn().mockResolvedValue(undefined),
  createDeduped: jest.fn().mockResolvedValue(undefined),
};

const mockAuditService = {
  create: jest.fn().mockResolvedValue(undefined),
};

const mockNotificacionesGateway = {
  broadcastPagosActualizados: jest.fn(),
  broadcastPrestamosActualizados: jest.fn(),
  broadcastRutasActualizadas: jest.fn(),
  broadcastDashboardsActualizados: jest.fn(),
};

const mockLedgerService = {
  registrarPago: jest.fn().mockResolvedValue(undefined),
  registrarAsiento: jest.fn().mockResolvedValue({ id: 'asiento-reversa' }),
  aplicarDeltaCajaSeguro: jest.fn().mockResolvedValue(undefined),
};

const mockMoraService = {
  recalcularNivelRiesgoCliente: jest.fn().mockResolvedValue({
    clienteId: 'cliente-1',
    nivelRiesgo: 'VERDE',
    diasEnMora: 0,
    actualizado: true,
  }),
};

// ─────────────────────────────────────────────
// Datos de prueba reutilizables
// ─────────────────────────────────────────────
const PRESTAMO_ACTIVO = {
  id: 'prestamo-1',
  numeroPrestamo: 'PRE-000001',
  clienteId: 'cliente-1',
  estado: EstadoPrestamo.ACTIVO,
  monto: 1000000,
  tasaInteres: 10, // 10% → capital = pago * 100/110, interes = pago * 10/110
  interesTotal: 100000,
  saldoPendiente: 600000,
  totalPagado: 500000,
  capitalPagado: 454545.45,
  interesPagado: 45454.55,
  cliente: { id: 'cliente-1', nombres: 'Juan', apellidos: 'Pérez' },
  cuotas: [
    {
      id: 'cuota-1',
      numeroCuota: 1,
      monto: 110000,
      montoCapital: 100000,
      montoInteres: 10000,
      montoPagado: 0,
      estado: EstadoCuota.VENCIDA,
      montoInteresMora: 0,
    },
    {
      id: 'cuota-2',
      numeroCuota: 2,
      monto: 110000,
      montoCapital: 100000,
      montoInteres: 10000,
      montoPagado: 0,
      estado: EstadoCuota.PENDIENTE,
      montoInteresMora: 0,
    },
  ],
};

const PAGO_CREADO = {
  id: 'pago-1',
  numeroPago: 'PAG-000001',
  clienteId: 'cliente-1',
  prestamoId: 'prestamo-1',
  cobradorId: 'cobrador-1',
  montoTotal: 110000,
  metodoPago: MetodoPago.EFECTIVO,
  fechaPago: new Date(),
  detalles: [],
  cliente: { id: 'cliente-1', nombres: 'Juan', apellidos: 'Pérez' },
  prestamo: { id: 'prestamo-1', numeroPrestamo: 'PRE-000001' },
  ruta: { id: 'ruta-1', nombre: 'Ruta Centro', codigo: 'RT-CEN' },
  rutaId: 'ruta-1',
  cobrador: { id: 'cobrador-1', nombres: 'Cobrador', apellidos: 'Prueba' },
};

const PAGO_EXISTENTE = {
  ...PAGO_CREADO,
  id: 'pago-existente-1',
  numeroPago: 'PAG-EXISTENTE',
  detalles: [
    {
      id: 'detalle-1',
      monto: 110000,
      montoCapital: 100000,
      montoInteres: 10000,
      montoInteresMora: 0,
    },
  ],
  prestamo: { id: 'prestamo-1', saldoPendiente: 490000 },
};

const CAJA_ACTIVA = { id: 'caja-1', nombre: 'Caja Ruta 1', saldoActual: 0 };
const ASIGNACION_RUTA = {
  rutaId: 'ruta-1',
  cobradorId: 'cobrador-ruta',
  ruta: { cobradorId: 'cobrador-ruta' },
};
const ASIGNACION_RUTA_CON_COBRADOR = {
  rutaId: 'ruta-1',
  cobradorId: 'cobrador-ruta',
  ruta: { cobradorId: 'cobrador-ruta' },
};
const ACTOR_ADMIN = {
  id: 'admin-1',
  rol: RolUsuario.ADMIN,
};

// ─────────────────────────────────────────────
// Mock de PrismaService — simula transacciones
// ─────────────────────────────────────────────
function buildMockPrisma(overrides: Record<string, unknown> = {}) {
  const txMock = {
    pago: { create: jest.fn().mockResolvedValue(PAGO_CREADO) },
    cuota: {
      update: jest.fn().mockResolvedValue({}),
      createMany: jest.fn().mockImplementation(({data}) => ({ count: data.length })),
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }) =>
        Promise.resolve({ id: 'cuota-ampliada-1', ...data }),
      ),
    },
    prestamo: {
      findFirst: jest.fn().mockResolvedValue(PRESTAMO_ACTIVO),
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    asignacionRuta: { findFirst: jest.fn().mockResolvedValue(ASIGNACION_RUTA) },
    // Un supervisor que registra un pago valida que la ruta sea suya.
    ruta: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'ruta-1', cobradorId: 'cobrador-ruta' }),
    },
    registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
    registroVisita: {
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    caja: {
      findFirst: jest.fn().mockResolvedValue(CAJA_ACTIVA),
      update: jest.fn().mockResolvedValue({}),
    },
    transaccion: { create: jest.fn().mockResolvedValue({}) },
    /*
     * Al cerrar un crédito, el saldo a favor acumulado en 2.4 se liquida
     * contra las cuotas del final; esa liquidación arranca sumando
     * `montoExcedente` de los detalles vigentes. Sin este doble la consulta
     * revienta; `0` deja claro que estos casos no traen excedente.
     */
    detallePago: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { montoExcedente: 0 } }),
    },
    // La misma bolsa suma los ajustes SALDO_FAVOR de correcciones; `0` aquí.
    ajusteCuota: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { monto: 0 } }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  return {
    prestamo: {
      findFirst: jest.fn().mockResolvedValue(PRESTAMO_ACTIVO),
    },
    asignacionRuta: {
      findFirst: jest.fn().mockResolvedValue(ASIGNACION_RUTA_CON_COBRADOR),
    },
    ruta: {
      findFirst: jest.fn().mockResolvedValue({ id: 'ruta-1' }),
    },
    pago: {
      count: jest.fn().mockResolvedValue(0),
      /**
       * `null` por defecto: «no hay ningún pago previo que se parezca».
       *
       * Antes devolvía `PAGO_CREADO` para CUALQUIER consulta, y eso ya era una
       * trampa —cuatro pruebas de aquí tenían que neutralizarlo a mano con
       * `mockResolvedValueOnce(null)` para poder registrar un pago—. Al añadir
       * la comprobación de pago repetido del servidor, esa misma consulta pasó
       * a usarse para otra pregunta, y el doble contestaba «sí, ya existe» a
       * las dos: doce pruebas de registro de pago empezaron a fallar diciendo
       * que el pago estaba duplicado.
       *
       * Las dos pruebas que SÍ necesitan encontrar un pago —las de
       * idempotencia— lo ponen ellas, que es donde se lee.
       */
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(PAGO_CREADO),
      // findAll suma los totales del conjunto filtrado por método de pago.
      groupBy: jest.fn().mockResolvedValue([]),
    },
    aprobacion: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'approval-1' }),
    },
    // `findOne`/`findAll` resuelven quien registro cada pago desde la
    // transaccion contable; sin este doble la consulta revienta.
    transaccion: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
    },
    usuario: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    // $transaction ejecuta el callback con el txMock directamente
    $transaction: jest
      .fn()
      .mockImplementation((cb: (tx: typeof txMock) => unknown) => cb(txMock)),
    _txMock: txMock, // expuesto para assertions
    ...overrides,
  };
}

// ─────────────────────────────────────────────
// Suite de tests
// ─────────────────────────────────────────────
describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: ReturnType<typeof buildMockPrisma>;

  async function createModule(prismaOverrides = {}) {
    prisma = buildMockPrisma(prismaOverrides);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificacionesService, useValue: mockNotificacionesService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: NotificacionesGateway, useValue: mockNotificacionesGateway },
        { provide: StorageService, useValue: { subirArchivo: jest.fn() } },
        { provide: LedgerService, useValue: mockLedgerService },
        { provide: MoraService, useValue: mockMoraService },
        {
          provide: AccountingService,
          useValue: {
            asegurarCajaSupervisor: jest.fn(async () => ({
              id: 'caja-supervisor-1',
              codigo: 'CAJA-SUP-TEST',
              nombre: 'Caja Supervisor',
              saldoActual: 0,
              rutaId: null,
              responsableId: 'supervisor-1',
              tipo: 'RUTA',
            })),
          },
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  }

  beforeEach(async () => {
    await createModule();
    jest.clearAllMocks();
  });

  // ── Instanciación ──────────────────────────
  it('debería instanciarse correctamente', () => {
    expect(service).toBeDefined();
  });

  describe('reversa administrativa', () => {
    const solicitud = {
      pagoId: 'pago',
      confirmPagoId: 'pago',
      motivo: 'Pago duplicado según los soportes.',
      actor: { id: 'admin', rol: RolUsuario.ADMIN },
    };
    function prepararReversa(soporte: boolean) {
      const pago = {
        id: 'pago',
        prestamoId: 'credito',
        numeroPago: 'PAG-1',
        montoTotal: new Prisma.Decimal(1000),
        cobradorId: 'admin',
      };
      const cuota = {
        id: 'cuota',
        prestamoId: 'credito',
        monto: new Prisma.Decimal(2000),
        montoPagado: new Prisma.Decimal(2000),
      };
      return {
        $queryRaw: jest.fn(),
        pago: {
          findUnique: jest.fn().mockResolvedValue(pago),
          delete: jest.fn(),
        },
        prestamo: {
          findUnique: jest.fn().mockResolvedValue({
            saldoPendiente: new Prisma.Decimal(3000),
            totalPagado: 2000,
            capitalPagado: 2000,
            interesPagado: 0,
            interesMoraPagado: 0,
            estado: EstadoPrestamo.ACTIVO,
          }),
          update: jest.fn(),
        },
        cuota: {
          fields: { montoPagado: 0 },
          findUnique: jest.fn().mockResolvedValue(cuota),
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
          update: jest.fn(),
          delete: jest.fn(),
        },
        ajusteCuota: { count: jest.fn().mockResolvedValue(0) },
        detallePago: {
          findMany: jest.fn().mockResolvedValue([
            {
              cuotaId: 'cuota',
              monto: 1000,
              montoCapital: 1000,
              montoInteres: 0,
              montoInteresMora: 0,
            },
          ]),
          findFirst: jest.fn().mockResolvedValue(null),
          deleteMany: jest.fn(),
        },
        transaccion: {
          findFirst: jest.fn().mockResolvedValue(
            soporte
              ? {
                  cajaId: 'oficina',
                  monto: new Prisma.Decimal(1000),
                  tipo: 'INGRESO',
                }
              : null,
          ),
          create: jest.fn(),
        },
        journalEntry: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn(),
        },
        reversionPago: {
          create: jest.fn().mockResolvedValue({
            revertidoEn: new Date('2026-12-11T15:00:00Z'),
          }),
        },
        registroAuditoria: { create: jest.fn() },
        recibo: { deleteMany: jest.fn() },
        multimedia: { deleteMany: jest.fn() },
      };
    }

    it('rechaza un reverso sin asiento ni movimiento original sin cambiar el crédito', async () => {
      const tx = prepararReversa(false);
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });
      await expect(service.revertPaymentForRepair(solicitud)).rejects.toThrow(
        'soporte contable',
      );
      expect(tx.prestamo.update).not.toHaveBeenCalled();
      expect(tx.cuota.update).not.toHaveBeenCalled();
      expect(tx.pago.delete).not.toHaveBeenCalled();
    });

    it('lee los acumulados con el préstamo bloqueado y deja aplicado el otro pago', async () => {
      const tx = prepararReversa(true);
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });
      await service.revertPaymentForRepair(solicitud);
      expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
        tx.prestamo.findUnique.mock.invocationCallOrder[0],
      );
      expect(tx.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            totalPagado: 1000,
            capitalPagado: 1000,
            saldoPendiente: new Prisma.Decimal(4000),
          }),
        }),
      );
      expect(mockLedgerService.aplicarDeltaCajaSeguro).toHaveBeenCalledWith(
        tx,
        'oficina',
        -1000,
      );
      expect(tx.reversionPago.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          pagoId: 'pago',
          creadoPorId: 'admin',
          motivo: solicitud.motivo,
          monto: 1000,
          saldoRestaurado: new Prisma.Decimal(4000),
        }),
      });
      expect(tx.pago.delete).not.toHaveBeenCalled();
      expect(tx.detallePago.deleteMany).not.toHaveBeenCalled();
      expect(tx.recibo.deleteMany).not.toHaveBeenCalled();
      expect(tx.multimedia.deleteMany).not.toHaveBeenCalled();
    });

    it('escribe el asiento de reversa por el libro y no a mano', async () => {
      const tx = prepararReversa(true);
      const entradaOriginal = {
        id: 'asiento-original',
        referenceType: 'PAGO',
        referenceId: 'pago',
        lines: [
          {
            accountCode: '1.1.1',
            debitAmount: new Prisma.Decimal(1000),
            creditAmount: null,
            cajaId: 'oficina',
            cajaDelta: new Prisma.Decimal(1000),
          },
          {
            accountCode: '1.3.1',
            debitAmount: null,
            creditAmount: new Prisma.Decimal(1000),
            cajaId: null,
            cajaDelta: null,
          },
        ],
      };
      tx.journalEntry.findFirst
        .mockResolvedValueOnce(null) // no hay reversa previa
        .mockResolvedValueOnce(entradaOriginal); // soporte contable del pago
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });

      await service.revertPaymentForRepair(solicitud);

      expect(mockLedgerService.registrarAsiento).toHaveBeenCalledWith(
        expect.objectContaining({
          referenceType: 'AJUSTE',
          referenceId: 'REVERSO-pago',
          createdBy: 'admin',
          lines: [
            expect.objectContaining({
              accountCode: '1.1.1',
              creditAmount: 1000,
              cajaDelta: -1000,
            }),
            expect.objectContaining({
              accountCode: '1.3.1',
              debitAmount: 1000,
            }),
          ],
        }),
        tx,
      );
      expect(tx.journalEntry.create).not.toHaveBeenCalled();
      expect(mockLedgerService.aplicarDeltaCajaSeguro).not.toHaveBeenCalled();
    });

    it('un reintento devuelve el mismo resultado sin volver a tocar cuotas ni caja', async () => {
      const tx = prepararReversa(true);
      tx.pago.findUnique.mockResolvedValueOnce({
        id: 'pago',
        prestamoId: 'credito',
        numeroPago: 'PAG-1',
        montoTotal: 1000,
        cobradorId: 'admin',
        reversion: { monto: 1000, saldoRestaurado: 4000, cuotasAfectadas: 1 },
      });
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });
      await expect(
        service.revertPaymentForRepair(solicitud),
      ).resolves.toMatchObject({
        pagoId: 'pago',
        montoReversado: 1000,
        saldoPrestamo: 4000,
        cuotasAfectadas: 1,
      });
      expect(tx.prestamo.update).not.toHaveBeenCalled();
      expect(tx.reversionPago.create).not.toHaveBeenCalled();
      expect(mockLedgerService.aplicarDeltaCajaSeguro).not.toHaveBeenCalled();
    });

    it('identifica el abono posterior por el orden confirmado, no por la hora del pago', async () => {
      const tx = prepararReversa(true);
      tx.pago.findUnique.mockResolvedValueOnce({
        id: 'pago',
        prestamoId: 'credito',
        numeroPago: 'PAG-1',
        versionAplicacion: 7,
      });
      tx.detallePago.findFirst.mockResolvedValueOnce({ pagoId: 'abono-8' });
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });
      await expect(service.revertPaymentForRepair(solicitud)).rejects.toThrow(
        'Revierta primero el abono posterior',
      );
      expect(tx.detallePago.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            pago: {
              id: { not: 'pago' },
              reversion: null,
              versionAplicacion: { gt: 7 },
            },
          }),
        }),
      );
      expect(tx.cuota.update).not.toHaveBeenCalled();
      expect(mockLedgerService.aplicarDeltaCajaSeguro).not.toHaveBeenCalled();
    });

    it('elimina la cuota adicional que creó el pago y restaura los contadores del crédito', async () => {
      const tx = prepararReversa(true);
      const fechaCuota = new Date('2027-01-15T12:00:00-05:00');
      const fechaRestante = new Date('2026-12-01T12:00:00-05:00');
      tx.detallePago.findMany.mockResolvedValueOnce([
        {
          cuotaId: 'cuota-adicional',
          monto: 1000,
          montoCapital: 1000,
          montoInteres: 0,
          montoInteresMora: 0,
        },
      ]);
      tx.cuota.findUnique.mockResolvedValue({
        id: 'cuota-adicional',
        prestamoId: 'credito',
        monto: new Prisma.Decimal(1000),
        montoPagado: new Prisma.Decimal(1000),
        estado: 'PAGADA',
      });
      tx.cuota.findMany
        .mockResolvedValueOnce([
          {
            id: 'cuota-adicional',
            creadoPorPagoId: 'pago',
            extensionId: null,
            monto: new Prisma.Decimal(1000),
            montoCapital: new Prisma.Decimal(1000),
            montoInteres: new Prisma.Decimal(0),
            montoInteresMora: new Prisma.Decimal(0),
            fechaVencimiento: fechaCuota,
            fechaVencimientoProrroga: null,
            detallesPago: [{ pagoId: 'pago' }],
          },
        ])
        .mockResolvedValueOnce([
          {
            fechaVencimiento: fechaRestante,
            fechaVencimientoProrroga: null,
          },
        ]);
      tx.prestamo.findUnique.mockResolvedValue({
        saldoPendiente: new Prisma.Decimal(3000),
        totalPagado: 2000,
        capitalPagado: 2000,
        interesPagado: 0,
        interesMoraPagado: 0,
        tipoPrestamo: 'EFECTIVO',
        estado: EstadoPrestamo.ACTIVO,
      });
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });
      await service.revertPaymentForRepair(solicitud);
      // La cuota y los detalles del pago sobre ella se van.
      expect(tx.detallePago.deleteMany).toHaveBeenCalledWith({
        where: { pagoId: 'pago', cuotaId: 'cuota-adicional' },
      });
      expect(tx.cuota.delete).toHaveBeenCalledWith({
        where: { id: 'cuota-adicional' },
      });
      // Y el crédito recupera sus contadores: sin la cuota, el saldo no puede
      // cargar sus $1000 de obligación fantasma.
      expect(tx.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            saldoPendiente: new Prisma.Decimal(3000),
            monto: { decrement: new Prisma.Decimal(1000) },
            cantidadCuotas: { decrement: 1 },
            fechaFin: fechaRestante,
          }),
        }),
      );
    });

    it('conserva la cuota adicional si otro pago vigente ya la tocó', async () => {
      const tx = prepararReversa(true);
      tx.detallePago.findMany.mockResolvedValueOnce([
        {
          cuotaId: 'cuota-adicional',
          monto: 1000,
          montoCapital: 1000,
          montoInteres: 0,
          montoInteresMora: 0,
        },
      ]);
      tx.cuota.findUnique.mockResolvedValue({
        id: 'cuota-adicional',
        prestamoId: 'credito',
        monto: new Prisma.Decimal(1000),
        montoPagado: new Prisma.Decimal(1000),
        estado: 'PAGADA',
      });
      tx.cuota.findMany.mockResolvedValueOnce([
        {
          id: 'cuota-adicional',
          creadoPorPagoId: 'pago',
          extensionId: null,
          monto: new Prisma.Decimal(1000),
          montoCapital: new Prisma.Decimal(1000),
          montoInteres: new Prisma.Decimal(0),
          montoInteresMora: new Prisma.Decimal(0),
          fechaVencimiento: new Date('2027-01-15T12:00:00-05:00'),
          fechaVencimientoProrroga: null,
          // Otro pago vigente ya abonó sobre la misma cuota.
          detallesPago: [{ pagoId: 'pago' }, { pagoId: 'pago-posterior' }],
        },
      ]);
      await createModule({
        $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      });
      await service.revertPaymentForRepair(solicitud);
      expect(tx.cuota.delete).not.toHaveBeenCalled();
      expect(tx.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            saldoPendiente: new Prisma.Decimal(4000),
          }),
        }),
      );
      const data = tx.prestamo.update.mock.calls[0][0].data;
      expect(data.monto).toBeUndefined();
      expect(data.cantidadCuotas).toBeUndefined();
    });
  });

  describe('isDomingoBogota', () => {
    /**
     * `isDomingoBogota` es `protected`: la subclase lo expone con su firma real en vez de
     * llamarlo por `(service as any)`, donde no se comprobaba nada.
     */
    class PagosParaPrueba extends PaymentsService {
      public readonly esDomingoBogota = this.isDomingoBogota.bind(this);
    }
    const esDomingo = (fecha: Date) =>
      new PagosParaPrueba(
        dependenciaSinUsar(),
        dependenciaSinUsar(),
        dependenciaSinUsar(),
        dependenciaSinUsar(),
        dependenciaSinUsar(),
        dependenciaSinUsar(),
        dependenciaSinUsar(),
        dependenciaSinUsar(),
      ).esDomingoBogota(fecha);

    it('detecta sábado antes de medianoche Bogotá aunque ya sea domingo UTC', () => {
      expect(esDomingo(new Date('2026-05-31T04:59:00.000Z'))).toBe(false);
    });

    it('detecta domingo desde medianoche Bogotá', () => {
      expect(esDomingo(new Date('2026-05-31T05:00:00.000Z'))).toBe(true);
    });
  });

  // ── Fórmula capital/interés ────────────────
  describe('descomponerPago (fórmula del Excel)', () => {
    it('con tasa 10%: capital = pago × 100/110, interés = pago × 10/110', async () => {
      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        metodoPago: MetodoPago.EFECTIVO,
      };

      const resultado = await service.create(dto);

      // capital = 110000 * 100 / 110 = 100000
      // interes = 110000 * 10  / 110 = 10000
      expect(
        pagoRegistrado(resultado).descomposicion.capitalRecuperado,
      ).toBeCloseTo(100000, 0);
      expect(
        pagoRegistrado(resultado).descomposicion.interesRecuperado,
      ).toBeCloseTo(10000, 0);
    });

    it('con tasa 0%: todo el monto es capital, interés = 0', async () => {
      const prestamoSinInteres = {
        ...PRESTAMO_ACTIVO,
        tasaInteres: 0,
        cuotas: PRESTAMO_ACTIVO.cuotas.map((cuota) => ({
          ...cuota,
          montoCapital: cuota.monto,
          montoInteres: 0,
        })),
      };
      prisma.prestamo.findFirst.mockResolvedValue(prestamoSinInteres);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(prestamoSinInteres);

      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        metodoPago: MetodoPago.EFECTIVO,
      };

      const resultado = await service.create(dto);
      expect(pagoRegistrado(resultado).descomposicion.capitalRecuperado).toBe(
        110000,
      );
      expect(pagoRegistrado(resultado).descomposicion.interesRecuperado).toBe(
        0,
      );
    });
  });

  // ── Flujo happy path ───────────────────────
  describe('create — flujo exitoso', () => {
    it('crea el pago y retorna descomposicion + saldos', async () => {
      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        metodoPago: MetodoPago.EFECTIVO,
      };

      const resultado = await service.create(dto);

      expect(resultado).toHaveProperty('pago');
      expect(resultado).toHaveProperty('descomposicion');
      expect(pagoRegistrado(resultado).descomposicion.montoTotal).toBe(110000);
      expect(pagoRegistrado(resultado).descomposicion.saldoAnterior).toBe(
        600000,
      );
    });

    it('genera el número de pago sin depender de count + 1', async () => {
      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        metodoPago: MetodoPago.EFECTIVO,
      };

      await service.create(dto);

      expect(prisma.pago.count).not.toHaveBeenCalled();
      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            numeroPago: expect.stringMatching(/^PAG-\d+-[0-9a-f-]{8}$/),
          }),
        }),
      );
    });

    it('distribuye el pago a la primera cuota vencida (orden cronológico)', async () => {
      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
      };

      await service.create(dto);

      // La cuota-1 (VENCIDA) debe actualizarse primero
      expect(prisma._txMock.cuota.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-1' },
          data: expect.objectContaining({
            montoPagado: 110000,
            estado: EstadoCuota.PAGADA,
          }),
        }),
      );
    });

    it('aplica el pago sobre cuotaId cuando viene de cierre pendiente', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      const rawIdempotencyKey =
        'CIERRE_PENDIENTE:ruta-1:2026-05-27:cliente-1:prestamo-1:cuota-2:16:PAGO:110000';
      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        cuotaId: 'cuota-2',
        cuotaNumeroEsperada: 2,
        montoCuotaEsperado: 110000,
        fechaOperativaRuta: '2026-05-27',
        origenGestion: 'CIERRE_PENDIENTE' as const,
        rutaId: 'ruta-1',
        idempotencyKey: rawIdempotencyKey,
      };

      prisma.pago.findFirst.mockResolvedValueOnce(null);
      try {
        await service.create(dto, undefined, ACTOR_ADMIN);
      } finally {
        jest.useRealTimers();
      }

      expect(prisma._txMock.cuota.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-2' },
          data: expect.objectContaining({
            montoPagado: 110000,
            estado: EstadoCuota.PAGADA,
          }),
        }),
      );
      expect(prisma._txMock.cuota.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-1' },
        }),
      );
      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            idempotencyKey: rawIdempotencyKey,
            fechaOperativaRuta: '2026-05-27',
            origenGestion: 'CIERRE_PENDIENTE',
            detalles: {
              create: expect.arrayContaining([
                expect.objectContaining({ cuotaId: 'cuota-2' }),
              ]),
            },
          }),
        }),
      );
      expect(prisma._txMock.asignacionRuta.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            rutaId: 'ruta-1',
          }),
        }),
      );
      expect(mockMoraService.recalcularNivelRiesgoCliente).toHaveBeenCalledWith(
        'cliente-1',
        prisma._txMock,
      );
    });

    it('aplica pago regularizado acumulado desde cuotaId hacia cuotas siguientes', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 220000,
        cuotaId: 'cuota-1',
        cuotaNumeroEsperada: 1,
        montoCuotaEsperado: 220000,
        fechaOperativaRuta: '2026-05-27',
        origenGestion: 'CIERRE_PENDIENTE' as const,
        rutaId: 'ruta-1',
        idempotencyKey:
          'CIERRE_PENDIENTE:ruta-1:2026-05-27:cliente-1:prestamo-1:cuota-1:1:PAGO:220000',
      };

      prisma.pago.findFirst.mockResolvedValueOnce(null);
      try {
        await service.create(dto, undefined, ACTOR_ADMIN);
      } finally {
        jest.useRealTimers();
      }

      expect(prisma._txMock.cuota.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-1' },
          data: expect.objectContaining({
            montoPagado: 110000,
            estado: EstadoCuota.PAGADA,
          }),
        }),
      );
      expect(prisma._txMock.cuota.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-2' },
          data: expect.objectContaining({
            montoPagado: 110000,
            estado: EstadoCuota.PAGADA,
          }),
        }),
      );
      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            montoTotal: 220000,
            fechaOperativaRuta: '2026-05-27',
            origenGestion: 'CIERRE_PENDIENTE',
            detalles: {
              create: expect.arrayContaining([
                expect.objectContaining({ cuotaId: 'cuota-1', monto: 110000 }),
                expect.objectContaining({ cuotaId: 'cuota-2', monto: 110000 }),
              ]),
            },
          }),
        }),
      );
    });

    it('notifica pago regularizado a oficina y al cobrador de la ruta con metadata auditable', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      prisma.pago.findFirst.mockResolvedValueOnce(null);

      try {
        await service.create(
          {
            prestamoId: 'prestamo-1',
            cobradorId: 'cobrador-1',
            montoTotal: 110000,
            cuotaId: 'cuota-2',
            cuotaNumeroEsperada: 2,
            montoCuotaEsperado: 110000,
            fechaOperativaRuta: '2026-05-27',
            origenGestion: 'CIERRE_PENDIENTE',
            rutaId: 'ruta-1',
            notas: 'Recibido con nota administrativa',
            idempotencyKey:
              'CIERRE_PENDIENTE:ruta-1:2026-05-27:cliente-1:prestamo-1:cuota-2:1:PAGO:110000',
          },
          undefined,
          ACTOR_ADMIN,
        );
      } finally {
        jest.useRealTimers();
      }

      expect(mockNotificacionesService.notifyRolesDeduped).toHaveBeenCalledWith(
        expect.objectContaining({
          titulo: 'Pago regularizado registrado',
          entidad: 'Pago',
          entidadId: 'pago-1',
          dedupeKey: 'PAGO_REGULARIZADO:pago-1:2026-05-27',
          metadata: expect.objectContaining({
            tipoEvento: 'PAGO_REGULARIZADO',
            pagoId: 'pago-1',
            rutaId: 'ruta-1',
            rutaNombre: 'Ruta Centro',
            clienteId: 'cliente-1',
            clienteNombre: 'Juan Pérez',
            prestamoId: 'prestamo-1',
            numeroPrestamo: 'PRE-000001',
            cobradorId: 'cobrador-1',
            cobradorNombre: 'Cobrador Prueba',
            fechaOperativaRuta: '2026-05-27',
            montoTotal: 110000,
            cuotasAfectadas: 1,
            notaAdministrativa: 'Recibido con nota administrativa',
            notas: 'Recibido con nota administrativa',
          }),
        }),
      );
      expect(mockNotificacionesService.createDeduped).toHaveBeenCalledWith(
        expect.objectContaining({
          usuarioId: 'cobrador-1',
          dedupeKey: 'PAGO_REGULARIZADO:pago-1:2026-05-27:cobrador-1',
          metadata: expect.objectContaining({
            tipoEvento: 'PAGO_REGULARIZADO',
            pagoId: 'pago-1',
          }),
        }),
      );
    });

    it('acorta idempotencyKey largas antes de guardar el pago', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      const longKey = [
        'CIERRE_PENDIENTE',
        'e42db922-fea4-474b-a4b5-6165f132f9c3',
        '2026-05-27',
        'bc5c5e97-7745-4429-8ed2-112ab1b36552',
        '1c2ded1a-56de-4977-9ae7-314cbfeb6142',
        '0fee5824-088f-413c-a8eb-0f3ea6d2f927',
        '16',
        'PAGO',
        '10000',
      ].join(':');

      prisma.pago.findFirst.mockResolvedValueOnce(null);

      try {
        await service.create(
          {
            prestamoId: 'prestamo-1',
            cobradorId: 'cobrador-1',
            montoTotal: 110000,
            cuotaId: 'cuota-2',
            cuotaNumeroEsperada: 2,
            montoCuotaEsperado: 110000,
            fechaOperativaRuta: '2026-05-27',
            origenGestion: 'CIERRE_PENDIENTE',
            rutaId: 'ruta-1',
            idempotencyKey: longKey,
          },
          undefined,
          ACTOR_ADMIN,
        );
      } finally {
        jest.useRealTimers();
      }

      const savedKey =
        prisma._txMock.pago.create.mock.calls[0][0].data.idempotencyKey;

      expect(longKey.length).toBeGreaterThan(100);
      expect(savedKey).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(savedKey.length).toBeLessThanOrEqual(100);
      expect(prisma.pago.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { idempotencyKey: savedKey },
        }),
      );
    });

    it('rechaza pago de cierre pendiente sin contexto completo', async () => {
      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 110000,
          cuotaId: 'cuota-2',
          origenGestion: 'CIERRE_PENDIENTE',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.prestamo.findFirst).not.toHaveBeenCalled();
    });

    it('rechaza pagos regularizados de roles sin permiso operativo en la ruta', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      try {
        await expect(
          service.create(
            {
              prestamoId: 'prestamo-1',
              cobradorId: 'cobrador-1',
              montoTotal: 110000,
              cuotaId: 'cuota-2',
              fechaOperativaRuta: '2026-05-27',
              origenGestion: 'CIERRE_PENDIENTE',
              rutaId: 'ruta-1',
            },
            undefined,
            { id: 'contador-1', rol: RolUsuario.CONTADOR },
          ),
        ).rejects.toThrow(ForbiddenException);

        expect(prisma.prestamo.findFirst).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('rechaza pagos de cierre pendiente en domingo en Bogotá', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-05-31T12:00:00.000Z'));

      try {
        await expect(
          service.create({
            prestamoId: 'prestamo-1',
            cobradorId: 'cobrador-1',
            montoTotal: 110000,
            cuotaId: 'cuota-2',
            fechaOperativaRuta: '2026-05-27',
            origenGestion: 'CIERRE_PENDIENTE',
            rutaId: 'ruta-1',
          }),
        ).rejects.toThrow(
          'No se pueden registrar pagos regularizados en domingo.',
        );

        expect(prisma.prestamo.findFirst).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('marca el préstamo como PAGADO cuando el saldo llega a ≤ 0', async () => {
      // Monto igual al saldo pendiente → préstamo queda saldado
      const prestamoSaldado = {
        ...PRESTAMO_ACTIVO,
        saldoPendiente: 110000,
        cuotas: [
          {
            id: 'cuota-1',
            monto: 110000,
            montoCapital: 100000,
            montoInteres: 10000,
            montoPagado: 0,
            estado: EstadoCuota.VENCIDA,
            montoInteresMora: 0,
          },
        ],
      };
      prisma.prestamo.findFirst.mockResolvedValue(prestamoSaldado);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(prestamoSaldado);

      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
      };

      const resultado = await service.create(dto);

      expect(pagoRegistrado(resultado).descomposicion.prestamoQuedaPagado).toBe(
        true,
      );
      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ estado: EstadoPrestamo.PAGADO }),
        }),
      );
    });

    it('no cierra el préstamo si queda residuo de 1 COP', async () => {
      const prestamoConResiduoCOP = {
        ...PRESTAMO_ACTIVO,
        saldoPendiente: 63334,
        cuotas: [
          {
            id: 'cuota-final',
            numeroCuota: 10,
            monto: 63334,
            montoCapital: 63334,
            montoInteres: 0,
            montoPagado: 0,
            estado: EstadoCuota.PENDIENTE,
            montoInteresMora: 0,
          },
        ],
      };

      prisma.prestamo.findFirst.mockResolvedValue(prestamoConResiduoCOP);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(
        prestamoConResiduoCOP,
      );

      const resultado = await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 63333,
        tipoRegistro: 'ABONO',
      });

      expect(pagoRegistrado(resultado).descomposicion.prestamoQuedaPagado).toBe(
        false,
      );
      expect(pagoRegistrado(resultado).descomposicion.saldoNuevo).toBe(1);

      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            saldoPendiente: 1,
          }),
        }),
      );

      expect(prisma._txMock.prestamo.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            estado: EstadoPrestamo.PAGADO,
          }),
        }),
      );
    });

    it('cierra el préstamo solo cuando el saldo truncado llega a 0', async () => {
      const prestamoSaldado = {
        ...PRESTAMO_ACTIVO,
        saldoPendiente: 63334,
        cuotas: [
          {
            id: 'cuota-final',
            numeroCuota: 10,
            monto: 63334,
            montoCapital: 63334,
            montoInteres: 0,
            montoPagado: 0,
            estado: EstadoCuota.PENDIENTE,
            montoInteresMora: 0,
          },
        ],
      };

      prisma.prestamo.findFirst.mockResolvedValue(prestamoSaldado);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(prestamoSaldado);

      const resultado = await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 63334,
        tipoRegistro: 'PAGO',
        cuotaNumeroEsperada: 10,
        montoCuotaEsperado: 63334,
      });

      expect(pagoRegistrado(resultado).descomposicion.prestamoQuedaPagado).toBe(
        true,
      );
      expect(pagoRegistrado(resultado).descomposicion.saldoNuevo).toBe(0);

      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            saldoPendiente: 0,
            estado: EstadoPrestamo.PAGADO,
          }),
        }),
      );
    });

    it('llama al servicio de auditoría al registrar el pago', async () => {
      const dto = {
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
      };
      await service.create(dto);
      expect(mockAuditService.create).toHaveBeenCalledWith(
        expect.objectContaining({ accion: 'REGISTRAR_PAGO' }),
      );
    });
  });

  describe('create — ampliación automática del plan', () => {
    const PRESTAMO_PLAN_AGOTADO = {
      ...PRESTAMO_ACTIVO,
      saldoPendiente: 210000,
      totalPagado: 1020000,
      capitalPagado: 1020000,
      interesPagado: 0,
      interesTotal: 0,
      cantidadCuotas: 4,
      cuotas: [],
    };

    it('crea cuotas del valor pactado y un remanente cuando el plan se agotó y aplica el pago', async () => {
      prisma.prestamo.findFirst.mockResolvedValue(PRESTAMO_PLAN_AGOTADO);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(
        PRESTAMO_PLAN_AGOTADO,
      );
      const tx = prisma._txMock;
      tx.prestamo.findUnique.mockResolvedValue({
        ...PRESTAMO_PLAN_AGOTADO, tipoPrestamo:'ARTICULO',estadoAprobacion:'APROBADO',frecuenciaPago:'QUINCENAL',
        cuotas: [1,2,3,4].map(numeroCuota => ({
          numeroCuota,monto:100000,montoCapital:100000,montoInteres:0,montoInteresMora:0,montoPagado:100000,
          estado:'PAGADA',fechaVencimiento:new Date('2025-01-01T12:00:00-05:00'),
        })),
      });
      tx.cuota.findMany.mockImplementation(async ()=>tx.cuota.createMany.mock.calls[0][0].data
        .map((c:object,i:number)=>({...c,id:'cuota-ampliada-'+(i+1)})).reverse());

      const resultado = await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 50000,
        tipoRegistro: 'ABONO',
      });

      expect(tx.cuota.createMany.mock.calls[0][0].data.map((c:{monto:number})=>c.monto)).toEqual([100000,100000,10000]);
      expect(tx.prestamo.update).toHaveBeenCalledWith(expect.objectContaining({
        data:expect.objectContaining({cantidadCuotas:7}),
      }));
      // El abono cae en la cuota recién creada.
      expect(prisma._txMock.cuota.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-ampliada-1' },
          data: expect.objectContaining({
            montoPagado: 50000,
            estado: EstadoCuota.VENCIDA,
          }),
        }),
      );
      expect(
        (
          pagoRegistrado(resultado).descomposicion as {
            cuotaAmpliada?: { numeroCuota: number; monto: number };
          }
        ).cuotaAmpliada,
      ).toEqual({ numeroCuota: 5, monto: 100000 });
    });

    it('no amplía el plan cuando el pago cabe en las cuotas pendientes', async () => {
      // PRESTAMO_ACTIVO: saldo 600.000 pero solo 220.000 pendientes en cuotas;
      // el pago de 110.000 cabe en la cuota vencida, así que no hay cuota nueva.
      await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
      });

      expect(prisma._txMock.cuota.create).not.toHaveBeenCalled();
    });

    it('no amplía cuando el saldo descubierto existe pero el pago es menor que lo pendiente', async () => {
      const prestamoConDescubierto = {
        ...PRESTAMO_ACTIVO,
        saldoPendiente: 900000,
        cuotas: [
          {
            id: 'cuota-1',
            numeroCuota: 1,
            monto: 300000,
            montoCapital: 280000,
            montoInteres: 20000,
            montoPagado: 0,
            estado: EstadoCuota.PENDIENTE,
            montoInteresMora: 0,
          },
        ],
      };
      prisma.prestamo.findFirst.mockResolvedValue(prestamoConDescubierto);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(
        prestamoConDescubierto,
      );

      // Hay 580.000 de saldo sin cuota, pero el pago de 110.000 cabe en la
      // cuota pendiente: el plan no se toca.
      await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        tipoRegistro: 'ABONO',
      });

      expect(prisma._txMock.cuota.create).not.toHaveBeenCalled();
    });

    it('no duplica el interés ya programado en las cuotas pendientes', async () => {
      /*
       * El caso real que se midió en la copia de producción: crédito en
       * efectivo con una cuota vencida que YA carga todo el interés del
       * crédito (120.000) y un saldo que la excede en 240.000. La cuota
       * automática nacía con 120.000 de interés otra vez —el pendiente
       * global del crédito— y al pagarla `interesPagado` quedaba en
       * 200.000 sobre un `interesTotal` de 120.000.
       *
       * El interés sin programar es 0, así que la cuota nueva es capital
       * puro y el interés recuperado no puede pasar del total del crédito.
       */
      const prestamoConInteresProgramado = {
        ...PRESTAMO_ACTIVO,
        tipoPrestamo: 'EFECTIVO',
        monto: 600000,
        saldoPendiente: 960000,
        totalPagado: 0,
        capitalPagado: 0,
        interesPagado: 0,
        interesCondonado: 0,
        interesTotal: 120000,
        cantidadCuotas: 1,
        cuotas: [
          {
            id: 'cuota-1',
            numeroCuota: 1,
            fechaVencimiento: new Date('2026-01-15T00:00:00.000-05:00'),
            monto: 720000,
            montoCapital: 600000,
            montoInteres: 120000,
            montoPagado: 0,
            estado: EstadoCuota.VENCIDA,
            montoInteresMora: 0,
          },
        ],
      };
      prisma.prestamo.findFirst.mockResolvedValue(prestamoConInteresProgramado);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(
        prestamoConInteresProgramado,
      );
      prisma._txMock.prestamo.findUnique.mockResolvedValue({
        ...prestamoConInteresProgramado, estadoAprobacion:'APROBADO', frecuenciaPago:'MENSUAL',
      });
      prisma._txMock.cuota.findMany.mockResolvedValue([{ id:'nueva', numeroCuota:2, monto:240000 }]);

      const resultado = await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 800000,
        tipoRegistro: 'ABONO',
      });

      expect(prisma._txMock.cuota.createMany.mock.calls[0][0].data[0]).toMatchObject({
        numeroCuota: 2, monto: 240000, montoCapital: 240000, montoInteres: 0,
      });

      // El pago cubre la cuota 1 entera (120.000 de interés y 600.000 de
      // capital); los 80.000 que sobran quedan como saldo a favor anotado en
      // esa misma cuota —no prepagan la cuota 2 que nació por el saldo
      // descubierto—. El interés recuperado es exactamente el del crédito,
      // nunca más.
      const descomposicion = pagoRegistrado(resultado).descomposicion as {
        interesRecuperado: number;
        capitalRecuperado: number;
        excedenteTotal: number;
      };
      expect(descomposicion.interesRecuperado).toBe(120000);
      expect(descomposicion.capitalRecuperado).toBe(600000);
      expect(descomposicion.excedenteTotal).toBe(80000);
      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            interesPagado: 120000,
          }),
        }),
      );
    });
  });

  describe('create — cuota adicional (oficina, efectivo)', () => {
    /*
     * La cuota adicional la crea la oficina cuando el cliente debía una cuota
     * más de las que el plan registra. En EFECTIVO la cuota nueva reparte
     * capital/interés con la proporción de las cuotas pendientes; en
     * ARTICULO queda como capital puro. El pago se aplica desde la cuota
     * recién creada sin tocar el saldo de las anteriores.
     */
    const pagoConCuotaAdicional = (extra: Record<string, unknown> = {}) => ({
      prestamoId: 'prestamo-1',
      cobradorId: 'cobrador-1',
      montoTotal: 55000,
      metodoPago: MetodoPago.EFECTIVO,
      tipoRegistro: 'PAGO' as const,
      cuotaAdicional: true,
      valorCuotaAdicional: 55000,
      ...extra,
    });

    /*
     * El servicio crea la cuota dentro de la transacción y la empuja a
     * `prestamoActual.cuotas` para que el reparto del pago la vea. Como el
     * mock devuelve PRESTAMO_ACTIVO por referencia, esa cuota quedaría en el
     * fixture y la "última del plan" del siguiente test sería la ampliada.
     * Se restaura el fixture antes de cada caso.
     */
    const CUOTAS_ORIGINALES = PRESTAMO_ACTIVO.cuotas.map((c) => ({ ...c }));
    beforeEach(() => {
      PRESTAMO_ACTIVO.cuotas = CUOTAS_ORIGINALES.map((c) => ({ ...c }));
      PRESTAMO_ACTIVO.monto = 1000000;
      PRESTAMO_ACTIVO.interesTotal = 100000;
      PRESTAMO_ACTIVO.saldoPendiente = 600000;
    });

    it('en EFECTIVO crea la cuota N+1 con reparto capital/interés del plan y aplica el pago desde ella', async () => {
      // PRESTAMO_ACTIVO: dos cuotas pendientes de 110.000 (100.000 cap +
      // 10.000 int) → proporción de interés 20.000/220.000 ≈ 9,09 %.
      prisma._txMock.cuota.findFirst.mockResolvedValue({ numeroCuota: 2 });

      await service.create(pagoConCuotaAdicional(), undefined, ACTOR_ADMIN);

      // 55.000 × 20.000/220.000 = 5.000 de interés, 50.000 de capital.
      expect(prisma._txMock.cuota.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            prestamoId: 'prestamo-1',
            numeroCuota: 3,
            monto: 55000,
            montoCapital: 50000,
            montoInteres: 5000,
            estado: EstadoCuota.PENDIENTE,
            montoPagado: 0,
          }),
        }),
      );
      // La deuda nueva sube el capital y el interés por separado; el saldo
      // sube el valor entero de la cuota.
      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            monto: { increment: 50000 },
            interesTotal: { increment: 5000 },
            saldoPendiente: { increment: 55000 },
            cantidadCuotas: { increment: 1 },
          }),
        }),
      );
      // El dinero cae desde la cuota recién creada.
      expect(prisma._txMock.cuota.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cuota-ampliada-1' },
          data: expect.objectContaining({ montoPagado: 55000 }),
        }),
      );
    });

    it('en ARTICULO la cuota adicional es capital puro y no toca interesTotal', async () => {
      const prestamoArticulo = {
        ...PRESTAMO_ACTIVO,
        tipoPrestamo: 'ARTICULO',
        interesTotal: 0,
        cuotas: [
          {
            id: 'cuota-1',
            numeroCuota: 1,
            monto: 50000,
            montoCapital: 50000,
            montoInteres: 0,
            montoPagado: 0,
            estado: EstadoCuota.PENDIENTE,
            montoInteresMora: 0,
          },
        ],
      };
      prisma.prestamo.findFirst.mockResolvedValue(prestamoArticulo);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(prestamoArticulo);
      prisma._txMock.cuota.findFirst.mockResolvedValue({ numeroCuota: 1 });

      await service.create(pagoConCuotaAdicional(), undefined, ACTOR_ADMIN);

      expect(prisma._txMock.cuota.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            monto: 55000,
            montoCapital: 55000,
            montoInteres: 0,
          }),
        }),
      );
      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            monto: { increment: 55000 },
            saldoPendiente: { increment: 55000 },
          }),
        }),
      );
      const llamada = prisma._txMock.prestamo.update.mock.calls.find(
        (c) => c[0]?.data?.monto?.increment === 55000,
      );
      expect(llamada?.[0]?.data?.interesTotal).toBeUndefined();
    });

    it('sin valorCuotaAdicional usa el valor de la última cuota del plan', async () => {
      prisma._txMock.cuota.findFirst.mockResolvedValue({ numeroCuota: 2 });

      await service.create(
        pagoConCuotaAdicional({ valorCuotaAdicional: undefined, montoTotal: 110000 }),
        undefined,
        ACTOR_ADMIN,
      );

      expect(prisma._txMock.cuota.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ numeroCuota: 3, monto: 110000 }),
        }),
      );
    });

    it('acepta un pago mayor al saldo cuando la cuota adicional lo respalda', async () => {
      // PRESTAMO_ACTIVO saldo = 600.000. Con cuotaAdicional de 700.000 el
      // tope sube a 1.300.000: un pago de 650.000 supera el saldo original
      // pero cabe en la cuota nueva, así que la validación temprana no
      // debe frenarlo (la transacción sí valida el resto).
      prisma._txMock.cuota.findFirst.mockResolvedValue({ numeroCuota: 2 });

      await service.create(
        pagoConCuotaAdicional({
          montoTotal: 650000,
          valorCuotaAdicional: 700000,
        }),
        undefined,
        ACTOR_ADMIN,
      );

      expect(prisma._txMock.cuota.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ numeroCuota: 3, monto: 700000 }),
        }),
      );
    });

    it('rechaza la cuota adicional a un cobrador de ruta', async () => {
      await expect(
        service.create(pagoConCuotaAdicional(), undefined, {
          id: 'cobrador-1',
          rol: RolUsuario.COBRADOR,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma._txMock.cuota.create).not.toHaveBeenCalled();
    });

    it('rechaza la cuota adicional en transferencia', async () => {
      await expect(
        service.create(
          pagoConCuotaAdicional({ metodoPago: MetodoPago.TRANSFERENCIA }),
          undefined,
          ACTOR_ADMIN,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma._txMock.cuota.create).not.toHaveBeenCalled();
    });
  });

  describe('findAll — alcance por rol', () => {
    it('limita la consulta de pagos del cobrador a su propio id', async () => {
      await service.findAll(
        { prestamoId: 'prestamo-1', limit: 50 },
        {
          id: 'cobrador-propio',
          rol: RolUsuario.COBRADOR,
        },
      );

      expect(prisma.pago.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            prestamoId: 'prestamo-1',
            cobradorId: 'cobrador-propio',
            reversion: null,
          },
        }),
      );
      expect(prisma.pago.count).toHaveBeenCalledWith({
        where: {
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-propio',
          reversion: null,
        },
      });
    });
  });

  describe('findAll — acotar la consulta', () => {
    /**
     * Las pantallas de jornada pedían `limit: 5000` sin filtro y descartaban en
     * el navegador: con 64.091 pagos en la base de pruebas son 25 peticiones
     * —`obtenerPagos` pide de 200 en 200— y megas de datos en el teléfono del
     * cobrador.
     *
     * Y NO sirve acotarlas por `rutaId`: esa columna se añadió en
     * `20260526190000_add_ruta_id_to_pago` SIN relleno, así que todo pago
     * anterior la tiene en NULL para siempre (medido: 64.000 de 64.091), y el
     * frontend tiene un camino de respaldo por crédito justo para esos pagos.
     */
    const whereDeLaConsulta = () => prisma.pago.findMany.mock.calls[0][0].where;

    it('un dia operativo cuenta el pago normal por fechaPago', async () => {
      await service.findAll({ fechaOperativa: '2026-11-12', limit: 200 });

      const rama = whereDeLaConsulta().AND[0].OR[0];
      expect(rama.fechaPago.gte).toBeInstanceOf(Date);
      expect(rama.fechaPago.lte).toBeInstanceOf(Date);
    });

    it('y el pago de cierre pendiente por su fechaOperativaRuta', async () => {
      // Es la misma forma que usa `getDailyVisits` para su `pagosDeHoy`, para
      // que «un día» signifique lo mismo en los dos lados.
      await service.findAll({ fechaOperativa: '2026-11-12', limit: 200 });

      const rama = whereDeLaConsulta().AND[0].OR[1];
      expect(rama).toEqual({
        fechaOperativaRuta: '2026-11-12',
        origenGestion: 'CIERRE_PENDIENTE',
      });
    });

    it('no pierde los pagos sin origenGestion', async () => {
      // En Prisma `{ not: 'X' }` se traduce a `<> 'X'`, que en SQL es NULL —no
      // verdadero— para las filas donde la columna es NULL. Sin la rama
      // explícita `origenGestion: null` se perderían todos esos pagos.
      await service.findAll({ fechaOperativa: '2026-11-12', limit: 200 });

      const rama = whereDeLaConsulta().AND[0].OR[0];
      expect(rama.OR).toEqual([
        { origenGestion: null },
        { origenGestion: { not: 'CIERRE_PENDIENTE' } },
      ]);
    });

    it('una fecha ausente no agrega ningun filtro de fecha', async () => {
      await service.findAll({ prestamoId: 'prestamo-1', limit: 200 });

      expect(whereDeLaConsulta().AND).toBeUndefined();
    });

    it('acota por cobrador cuando se lo piden', async () => {
      await service.findAll({ cobradorId: 'cobrador-de-la-ruta', limit: 200 });

      expect(whereDeLaConsulta().cobradorId).toBe('cobrador-de-la-ruta');
    });

    it('un cobrador no puede usar el filtro para ver pagos ajenos', async () => {
      // El filtro del actor va DESPUES y pisa el parametro.
      await service.findAll(
        { cobradorId: 'otro-cobrador', limit: 200 },
        { id: 'cobrador-propio', rol: RolUsuario.COBRADOR },
      );

      expect(whereDeLaConsulta().cobradorId).toBe('cobrador-propio');
    });
  });

  describe('findAll — paginación del historial', () => {
    const whereDeLaConsulta = () => prisma.pago.findMany.mock.calls[0][0].where;

    it('el rango de fechas cuenta el pago normal por fechaPago y el de cierre por fechaOperativaRuta', async () => {
      // La misma regla que `fechaOperativa` de un día, pero sobre un rango:
      // es lo que necesita la pestaña de historial con paginación en servidor.
      await service.findAll({
        fechaInicio: '2026-12-01',
        fechaFin: '2026-12-15',
        limit: 20,
      });

      const rango = whereDeLaConsulta().AND[0];
      const normal = rango.OR[0];
      const cierre = rango.OR[1];
      expect(normal.fechaPago.gte).toBeInstanceOf(Date);
      expect(normal.fechaPago.lte).toBeInstanceOf(Date);
      expect(normal.OR).toEqual([
        { origenGestion: null },
        { origenGestion: { not: 'CIERRE_PENDIENTE' } },
      ]);
      expect(cierre.fechaOperativaRuta).toEqual({
        gte: '2026-12-01',
        lte: '2026-12-15',
      });
      expect(cierre.origenGestion).toBe('CIERRE_PENDIENTE');
    });

    it('un método de pago inválido no filtra nada; uno válido sí', async () => {
      await service.findAll({ metodoPago: 'TARJETA', limit: 20 });
      expect(whereDeLaConsulta().metodoPago).toBeUndefined();

      prisma.pago.findMany.mockClear();
      await service.findAll({ metodoPago: 'TRANSFERENCIA', limit: 20 });
      expect(whereDeLaConsulta().metodoPago).toBe('TRANSFERENCIA');
    });

    it('el orden es determinista: fecha y desempate por id', async () => {
      // Sin el desempate, dos pagos con la misma fechaPago pueden repetirse
      // o perderse entre páginas.
      await service.findAll({ limit: 20 });
      expect(prisma.pago.findMany.mock.calls[0][0].orderBy).toEqual([
        { fechaPago: 'desc' },
        { id: 'desc' },
      ]);
    });

    it('los totales describen el conjunto filtrado completo, no la página', async () => {
      prisma.pago.groupBy.mockResolvedValueOnce([
        { metodoPago: 'EFECTIVO', _sum: { montoTotal: 300 } },
        { metodoPago: 'TRANSFERENCIA', _sum: { montoTotal: 200 } },
      ]);
      prisma.pago.count.mockResolvedValueOnce(4);

      const resp = await service.findAll({ limit: 20 });

      expect(resp.totales).toEqual({
        cantidad: 4,
        montoTotal: 500,
        montoEfectivo: 300,
        montoTransferencia: 200,
        promedio: 125,
      });
      // El groupBy corre sobre el MISMO where que la página.
      expect(prisma.pago.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ by: ['metodoPago'] }),
      );
    });
  });

  describe('findOne — alcance por rol', () => {
    it('limita el detalle de pago del cobrador a su propio id', async () => {
      // Esta prueba SÍ necesita que la consulta encuentre un pago: lo que
      // comprueba es con qué filtro se pidió, y sin pago `findOne` lanza
      // «Pago no encontrado» antes de llegar a la comprobación. Se dice aquí,
      // donde se usa, en vez de en el doble compartido: el valor por defecto
      // allí es `null` porque la mayoría de las pruebas registra pagos nuevos.
      prisma.pago.findFirst.mockResolvedValueOnce(PAGO_CREADO);

      await service.findOne('pago-1', {
        id: 'cobrador-propio',
        rol: RolUsuario.COBRADOR,
      });

      expect(prisma.pago.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'pago-1',
            // El alcance ya no es solo `cobradorId`: también cuenta la ruta
            // del pago y la asignación activa del cliente (un cliente que
            // cambió de cobrador dejaba sus pagos viejos en 404).
            OR: [
              { cobradorId: 'cobrador-propio' },
              { ruta: { cobradorId: 'cobrador-propio' } },
              {
                cliente: {
                  asignacionesRuta: {
                    some: {
                      activa: true,
                      OR: [
                        { cobradorId: 'cobrador-propio' },
                        { ruta: { cobradorId: 'cobrador-propio' } },
                      ],
                    },
                  },
                },
              },
            ],
          },
        }),
      );
    });
  });

  describe('create — alcance por rol', () => {
    it('ignora un cobradorId ajeno cuando el actor es cobrador', async () => {
      await service.create(
        {
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-ajeno',
          montoTotal: 110000,
        },
        undefined,
        { id: 'cobrador-propio', rol: RolUsuario.COBRADOR },
      );

      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cobradorId: 'cobrador-propio',
          }),
        }),
      );
    });
  });

  describe('create — concurrencia', () => {
    it('usa el estado fresco del préstamo dentro de la transacción para calcular saldos', async () => {
      const stalePrestamo = {
        ...PRESTAMO_ACTIVO,
        saldoPendiente: 600000,
        totalPagado: 500000,
      };
      const freshPrestamo = {
        ...PRESTAMO_ACTIVO,
        saldoPendiente: 490000,
        totalPagado: 610000,
      };

      prisma.prestamo.findFirst.mockResolvedValue(stalePrestamo);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(freshPrestamo);

      const resultado = await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
      });

      expect(prisma._txMock.$queryRaw).toHaveBeenCalled();
      expect(pagoRegistrado(resultado).descomposicion.saldoAnterior).toBe(
        490000,
      );
      expect(prisma._txMock.prestamo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            totalPagado: 720000,
            saldoPendiente: 380000,
          }),
        }),
      );
    });

    it('atribuye al cobrador de la ruta activa cuando un admin registra el pago sin cobradorId', async () => {
      await service.create(
        { prestamoId: 'prestamo-1', montoTotal: 110000 },
        undefined,
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cobradorId: 'cobrador-ruta',
          }),
        }),
      );
      // El movimiento entra a la caja de la ruta del cobrador, que es de quien
      // es la plata. `creadoPorId` guarda quién ejecutó el registro —el admin—,
      // porque es un dato de auditoría: quien registra no siempre es quien cobra.
      expect(prisma._txMock.transaccion.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            creadoPorId: 'admin-1',
            cajaId: 'caja-1',
          }),
        }),
      );
      // El asiento se registra sobre la caja de la ruta, pero `createdBy` y la
      // auditoría apuntan a quien ejecutó la acción, no a quien cobró.
      expect(mockLedgerService.registrarPago).toHaveBeenCalledWith(
        expect.objectContaining({
          createdBy: 'admin-1',
          cajaReceptora: expect.objectContaining({ id: 'caja-1' }),
        }),
        expect.anything(),
      );
      expect(mockAuditService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          usuarioId: 'admin-1',
        }),
      );
    });

    it('reemplaza el id del admin por el cobrador de la ruta activa si llega como cobradorId', async () => {
      await service.create(
        { prestamoId: 'prestamo-1', cobradorId: 'admin-1', montoTotal: 110000 },
        undefined,
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cobradorId: 'cobrador-ruta',
          }),
        }),
      );
    });

    it('imputa el efectivo de oficina a la ruta del crédito elegido', async () => {
      const prestamo = { ...PRESTAMO_ACTIVO, rutaId: 'ruta-1' };
      prisma.prestamo.findFirst.mockResolvedValue(prestamo);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(prestamo);
      await service.create(
        {
          prestamoId: 'prestamo-1',
          clienteId: 'cliente-1',
          rutaId: 'otra-ruta-del-cliente',
          montoTotal: 110000,
          metodoPago: MetodoPago.EFECTIVO,
        },
        undefined,
        { id: 'coord-1', rol: RolUsuario.COORDINADOR },
      );

      for (const buscar of [
        prisma.asignacionRuta.findFirst,
        prisma._txMock.asignacionRuta.findFirst,
      ]) {
        expect(buscar).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              rutaId: 'ruta-1',
              clienteId: 'cliente-1',
              activa: true,
            }),
          }),
        );
      }
      expect(prisma._txMock.caja.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ codigo: 'CAJA-OFICINA' }),
        }),
      );
      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            origenGestion: 'OFICINA',
            rutaId: 'ruta-1',
          }),
        }),
      );
    });

    it('permite el cobro de oficina sin ruta explícita con una asignación activa', async () => {
      const prestamo = { ...PRESTAMO_ACTIVO, rutaId: null };
      prisma.prestamo.findFirst.mockResolvedValue(prestamo);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(prestamo);

      await service.create(
        {
          prestamoId: 'prestamo-1',
          montoTotal: 110000,
          metodoPago: MetodoPago.EFECTIVO,
        },
        undefined,
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      expect(prisma._txMock.asignacionRuta.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { clienteId: 'cliente-1', activa: true },
        }),
      );
      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            origenGestion: 'OFICINA',
            rutaId: 'ruta-1',
          }),
        }),
      );
    });

    it('ignora el cobradorId del body y atribuye el pago al supervisor que salió a cobrar', async () => {
      await service.create(
        {
          prestamoId: 'prestamo-1',
          cobradorId: 'usuario-oficina-equivocado',
          montoTotal: 110000,
        },
        undefined,
        { id: 'supervisor-1', rol: RolUsuario.SUPERVISOR },
      );

      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cobradorId: 'supervisor-1',
          }),
        }),
      );
      // El movimiento de caja queda a nombre del supervisor, que es quien
      // recibió el dinero y quien responde por él al cierre. El dinero entra a
      // su propia caja operativa, no a la de la ruta.
      expect(prisma._txMock.transaccion.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ creadoPorId: 'supervisor-1' }),
        }),
      );

      // Antes de aceptar el cobro se verifica que la ruta esté bajo su
      // supervisión: un supervisor no puede cobrar en rutas ajenas.
      expect(prisma._txMock.ruta.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ supervisorId: 'supervisor-1' }),
        }),
      );
    });

    it('busca la caja de la asignación activa que coincide con el cobrador del pago', async () => {
      await service.create(
        {
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 110000,
        },
        undefined,
        { id: 'cobrador-1', rol: RolUsuario.COBRADOR },
      );

      // Lo que importa es el filtro: la asignación activa del cliente que
      // corresponde a ese cobrador, sea directo o por la ruta. El `select` no
      // se fija al detalle para que agregar un campo no rompa la prueba.
      expect(prisma._txMock.asignacionRuta.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            clienteId: 'cliente-1',
            activa: true,
            OR: [
              { cobradorId: 'cobrador-1' },
              { ruta: { cobradorId: 'cobrador-1' } },
            ],
          },
        }),
      );
    });
  });

  describe('create — idempotencia', () => {
    it('retorna el pago existente y no crea movimientos cuando se repite la misma idempotencyKey', async () => {
      prisma.pago.findFirst.mockResolvedValue(PAGO_EXISTENTE);

      const resultado = await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
        idempotencyKey: 'offline-op-1',
      });

      expect(pagoRegistrado(resultado).pago.id).toBe('pago-existente-1');
      expect(pagoRegistrado(resultado).idempotentReplay).toBe(true);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma._txMock.pago.create).not.toHaveBeenCalled();
      expect(mockAuditService.create).not.toHaveBeenCalled();
    });

    it('retorna la aprobación existente si se reintenta una transferencia pendiente con la misma idempotencyKey', async () => {
      prisma.pago.findFirst.mockResolvedValue(null);
      prisma.aprobacion.findFirst.mockResolvedValue({
        id: 'approval-existente-1',
        estado: 'PENDIENTE',
      });

      const resultado = await service.create(
        {
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 110000,
          metodoPago: MetodoPago.TRANSFERENCIA,
          idempotencyKey: 'offline-transfer-1',
        },
        // Solo los dos campos que el servicio lee del archivo subido; `Express.Multer.File`
        // declara diez mas que aqui no cambian nada.
        {
          originalname: 'comprobante.jpg',
          mimetype: 'image/jpeg',
        } as Express.Multer.File,
      );

      expect(resultado).toEqual(
        expect.objectContaining({
          pendingVerification: true,
          aprobacionId: 'approval-existente-1',
          idempotentReplay: true,
        }),
      );
      expect(prisma.aprobacion.create).not.toHaveBeenCalled();
      expect(mockNotificacionesService.notifyApprovers).not.toHaveBeenCalled();
    });
  });

  // ── Casos de error ─────────────────────────
  describe('create — validaciones y errores', () => {
    it('lanza BadRequestException si no se proporciona prestamoId', async () => {
      await expect(
        service.create({
          prestamoId: '',
          cobradorId: 'cobrador-1',
          montoTotal: 100000,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException si no se proporciona cobradorId ni existe ruta activa para deducirlo', async () => {
      prisma.asignacionRuta.findFirst.mockResolvedValue(null);

      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: '',
          montoTotal: 100000,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException si el monto no es finito para evitar errores 500 de Prisma', async () => {
      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: Number.NaN,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    /**
     * `tipoRegistro` se recibia desde siempre y se USABA (el minimo del abono, el estado
     * que queda en la visita, la nota de gestion) pero NO se guardaba. Por eso el export
     * de pagos tenia una columna `esAbono` que salia SIEMPRE en false: no habia de donde
     * sacarla. Ahora es columna.
     */
    it('guarda tipoRegistro en el pago', async () => {
      await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 10_000,
        tipoRegistro: 'ABONO',
      });

      expect(prisma._txMock.pago.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tipoRegistro: 'ABONO' }),
        }),
      );
    });

    it('cuando no se envía tipoRegistro se asume PAGO ordinario', async () => {
      // PAGO es la modalidad por defecto: el pago ordinario debe corresponder
      // exactamente al importe exigible. Para otros importes hay que enviar
      // tipoRegistro: 'ABONO' (regla de la sección 5 del pliego).
      await service.create({
        prestamoId: 'prestamo-1',
        cobradorId: 'cobrador-1',
        montoTotal: 110000,
      });

      const [argumento] = prisma._txMock.pago.create.mock.calls.at(-1);
      expect(argumento.data.tipoRegistro).toBe('PAGO');
    });

    it('rechaza un PAGO directo aunque se omita el tipo o se envíe el monto esperado alterado', async () => {
      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          cuotaId: 'cuota-1',
          montoTotal: 30_000,
          montoCuotaEsperado: 30_000,
        }),
      ).rejects.toThrow(/exactamente/);
      expect(prisma._txMock.pago.create).not.toHaveBeenCalled();
    });

    it('rechaza abonos menores a 1000 pesos', async () => {
      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 999,
          tipoRegistro: 'ABONO',
        }),
      ).rejects.toThrow('El abono mínimo permitido es $1.000.');

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('convierte errores de relación inválida de Prisma en BadRequest legible', async () => {
      prisma._txMock.pago.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Foreign key failed', {
          code: 'P2003',
          clientVersion: 'test',
        }),
      );

      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 110000,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza NotFoundException si el préstamo no existe', async () => {
      prisma.prestamo.findFirst.mockResolvedValue(null);
      await expect(
        service.create({
          prestamoId: 'no-existe',
          cobradorId: 'cobrador-1',
          montoTotal: 100000,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('lanza BadRequestException si el préstamo está en estado PAGADO', async () => {
      prisma.prestamo.findFirst.mockResolvedValue({
        ...PRESTAMO_ACTIVO,
        estado: EstadoPrestamo.PAGADO,
      });
      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 110000,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException si clienteId no corresponde al préstamo', async () => {
      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          clienteId: 'cliente-DIFERENTE',
          montoTotal: 110000,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza ConflictException si otro usuario ya pagó la cuota esperada antes de confirmar', async () => {
      prisma._txMock.prestamo.findFirst.mockResolvedValue({
        ...PRESTAMO_ACTIVO,
        cuotas: [
          {
            ...PRESTAMO_ACTIVO.cuotas[1],
            id: 'cuota-2',
            numeroCuota: 2,
            monto: 270000,
            montoPagado: 0,
          },
        ],
      });

      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 270000,
          tipoRegistro: 'PAGO',
          cuotaNumeroEsperada: 1,
          montoCuotaEsperado: 270000,
        }),
      ).rejects.toThrow(ConflictException);

      expect(prisma._txMock.pago.create).not.toHaveBeenCalled();
      expect(prisma._txMock.cuota.update).not.toHaveBeenCalled();
    });

    it('permite completar una cuota con abono parcial si el numero de cuota no cambio', async () => {
      prisma._txMock.prestamo.findFirst.mockResolvedValue({
        ...PRESTAMO_ACTIVO,
        cuotas: [
          {
            ...PRESTAMO_ACTIVO.cuotas[0],
            id: 'cuota-1',
            numeroCuota: 1,
            monto: 92000,
            montoPagado: 90000,
          },
          {
            ...PRESTAMO_ACTIVO.cuotas[1],
            id: 'cuota-2',
            numeroCuota: 2,
            monto: 92000,
            montoPagado: 0,
          },
        ],
      });

      await expect(
        service.create({
          prestamoId: 'prestamo-1',
          cobradorId: 'cobrador-1',
          montoTotal: 92000,
          tipoRegistro: 'ABONO',
          cuotaNumeroEsperada: 1,
        }),
      ).resolves.toBeDefined();

      expect(prisma._txMock.pago.create).toHaveBeenCalled();
      expect(prisma._txMock.cuota.update).toHaveBeenCalled();
    });
  });

  /**
   * El servidor se defiende solo del cobro doble.
   *
   * Medido antes de esto: dos POST /payments simultaneos con el mismo cuerpo y
   * SIN idempotencyKey respondian 201 y 201, y la deuda bajaba 100.000 por dos
   * pagos de 50.000. Lo frenaba solo la pantalla —el modal bloquea el boton
   * mientras envia—, asi que la proteccion entera dependia de que ninguna
   * pantalla futura se olvidara. Y ya paso una vez en produccion: esta contado
   * en el comentario de VistaCobrador.tsx:499.
   */
  /**
   * El servidor se defiende solo del cobro doble.
   *
   * Medido antes de esto: dos POST /payments simultaneos con el mismo cuerpo y
   * SIN idempotencyKey respondian 201 y 201, y la deuda bajaba 100.000 por dos
   * pagos de 50.000. Lo frenaba solo la pantalla, asi que la proteccion entera
   * dependia de que ninguna pantalla futura se olvidara. Y ya paso una vez en
   * produccion: esta contado en el comentario de VistaCobrador.tsx:499.
   *
   * ── Por que una llave derivada y no una consulta ──────────────────────────
   *
   * El primer arreglo fue consultar antes de escribir: «hay ya un pago
   * identico en el ultimo minuto?». Medido, NO funciona: los dos envios llegan
   * a la vez, los dos consultan antes de que ninguno haya guardado, los dos
   * encuentran nada y los dos entran. Ninguna comprobacion de leer-y-despues-
   * escribir le gana a una carrera.
   *
   * Asi que al pago sin llave se le pone una DERIVADA de su contenido —credito,
   * importe, cobrador y un cubo de tiempo—, y el indice unico de
   * `Pago.idempotencyKey` hace el trabajo. Dos envios identicos producen la
   * misma llave: uno entra y el otro recibe el que entro. Eso es atomico,
   * porque no hay comprobacion que adelantar.
   */
  describe('create — el servidor para el pago repetido sin llave', () => {
    const DTO = {
      prestamoId: 'prestamo-1',
      cobradorId: 'cobrador-1',
      montoTotal: 110000,
      metodoPago: MetodoPago.EFECTIVO,
    };

    it('le pone al pago una llave derivada de su contenido', async () => {
      prisma.pago.findFirst.mockResolvedValue(null);

      await service.create(DTO);

      const guardado = prisma._txMock.pago.create.mock.calls[0][0];
      // `auto:` la distingue de una llave que haya traido quien llama, que es
      // lo que permite saber de donde salio al mirar la tabla.
      expect(guardado.data.idempotencyKey).toMatch(/^auto:/);
      expect(guardado.data.idempotencyKey).toContain('prestamo-1');
      expect(guardado.data.idempotencyKey).toContain('110000');
    });

    it('las claves largas nuevas se guardan con SHA-256 y reconocen la anterior sin duplicar el pago', async () => {
      const dto = { ...DTO, prestamoId: 'P'.repeat(90) };
      const reloj = jest.spyOn(Date, 'now').mockReturnValue(0);
      try {
        await service.create(dto);
        const guardada = prisma._txMock.pago.create.mock.calls[0][0].data.idempotencyKey;
        expect(guardada).toMatch(/^auto:[a-f0-9]{64}$/);
        const anterior = 'auto:957410aeebc98a07b2943e3433a8f68385322958';
        jest.clearAllMocks();
        prisma.pago.findMany.mockResolvedValue([{ ...PAGO_EXISTENTE, idempotencyKey: anterior, cobradorId: dto.cobradorId }]);
        expect(pagoRegistrado(await service.create(dto)).idempotentReplay).toBe(true);
        expect(prisma.pago.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ prestamoId: dto.prestamoId, montoTotal: dto.montoTotal,
            creadoEn: { gte: new Date(0), lt: new Date(60_000) } }),
        }));
        await expect(service.create({ ...dto, cobradorId: 'otro' })).rejects.toThrow(ConflictException);
        expect(prisma.$transaction).not.toHaveBeenCalled();
      } finally {
        reloj.mockRestore();
      }
    });

    it('reconoce una transferencia pendiente con clave larga anterior sin duplicar la solicitud', async () => {
      const reloj = jest.spyOn(Date, 'now').mockReturnValue(0);
      try {
        prisma.aprobacion.findMany.mockResolvedValue([{
          id: 'pendiente-1', estado: 'PENDIENTE', solicitadoPorId: DTO.cobradorId,
          idempotencyKey: 'auto:957410aeebc98a07b2943e3433a8f68385322958',
        }]);
        const resultado = await service.create(
          { ...DTO, prestamoId: 'P'.repeat(90), metodoPago: MetodoPago.TRANSFERENCIA },
          { originalname: 'comprobante.jpg', mimetype: 'image/jpeg' } as Express.Multer.File,
        );
        expect(resultado).toMatchObject({ aprobacionId: 'pendiente-1', idempotentReplay: true });
        expect(prisma.aprobacion.create).not.toHaveBeenCalled();
      } finally {
        reloj.mockRestore();
      }
    });

    it('dos pagos iguales seguidos producen la MISMA llave', async () => {
      // Es la propiedad de la que depende todo: si la llave cambiara entre un
      // envio y el siguiente, el indice unico no veria nada que frenar.
      prisma.pago.findFirst.mockResolvedValue(null);

      await service.create(DTO);
      const primera = prisma._txMock.pago.create.mock.calls[0][0].data
        .idempotencyKey as string;

      jest.clearAllMocks();
      prisma.pago.findFirst.mockResolvedValue(null);
      prisma._txMock.pago.create.mockResolvedValue(PAGO_CREADO);

      await service.create(DTO);
      const segunda = prisma._txMock.pago.create.mock.calls[0][0].data
        .idempotencyKey as string;

      expect(segunda).toBe(primera);
    });

    it('dos pagos DISTINTOS producen llaves distintas', async () => {
      // Lo contrario tambien importa: si dos pagos legitimos compartieran
      // llave, el segundo se perderia en silencio. Se cambia el importe, que
      // es lo minimo que distingue un pago de otro.
      prisma.pago.findFirst.mockResolvedValue(null);

      await service.create(DTO);
      const unaLlave = prisma._txMock.pago.create.mock.calls[0][0].data
        .idempotencyKey as string;

      jest.clearAllMocks();
      prisma.pago.findFirst.mockResolvedValue(null);
      prisma.prestamo.findFirst.mockResolvedValue(PRESTAMO_ACTIVO);
      prisma._txMock.prestamo.findFirst.mockResolvedValue(PRESTAMO_ACTIVO);
      prisma._txMock.pago.create.mockResolvedValue(PAGO_CREADO);

      // 120.000 no coincide con el exigible (110.000): es un abono, no un
      // pago ordinario. La llave sigue derivando del contenido.
      await service.create({
        ...DTO,
        montoTotal: 120000,
        tipoRegistro: 'ABONO',
      });
      const otraLlave = prisma._txMock.pago.create.mock.calls[0][0].data
        .idempotencyKey as string;

      expect(otraLlave).not.toBe(unaLlave);
    });

    it('si la llave derivada ya esta usada, devuelve el pago que entro', async () => {
      // El doble clic en SERIE: el segundo envio llega cuando el primero ya
      // guardo. No se crea un segundo pago y no se cobra dos veces.
      prisma.pago.findFirst.mockResolvedValue(PAGO_EXISTENTE);

      const resultado = await service.create(DTO);

      expect(pagoRegistrado(resultado).idempotentReplay).toBe(true);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma._txMock.pago.create).not.toHaveBeenCalled();
    });

    it('el choque del indice unico en paralelo sale como conflicto, no como 500', async () => {
      // El doble clic en PARALELO: los dos pasan la consulta y los dos llegan
      // a escribir. El indice unico deja entrar uno; el otro recibe un P2002,
      // que tiene que llegar explicado y no como «error inesperado».
      prisma.pago.findFirst.mockResolvedValue(null);
      prisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('llave repetida', {
          code: 'P2002',
          clientVersion: 'prueba',
          meta: { target: ['idempotencyKey'] },
        }),
      );

      await expect(service.create(DTO)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('con idempotencyKey propia NO se deriva ninguna: la llave ya decidio', async () => {
      // La cola offline reusa la MISMA llave que intento en linea, asi que un
      // reintento de red entra por aqui y queda cubierto. Derivar otra encima
      // romperia esa garantia.
      prisma.pago.findFirst.mockResolvedValue(null);

      await service.create({ ...DTO, idempotencyKey: 'llave-propia-1' });

      const guardado = prisma._txMock.pago.create.mock.calls[0][0];
      expect(guardado.data.idempotencyKey).toBe('llave-propia-1');
    });
  });

  describe('create — importes que no son pesos', () => {
    const conMonto = (montoTotal: number) => ({
      prestamoId: 'prestamo-1',
      cobradorId: 'cobrador-1',
      montoTotal,
      metodoPago: MetodoPago.EFECTIVO,
    });

    const IMPOSIBLES: [string, number][] = [
      ['con centavos', 1000.57],
      ['con una fraccion minima', 1000.004],
      ['negativo', -50000],
      ['cero', 0],
      ['mas grande de lo que cabe en la columna', 1e15],
    ];

    for (const [nombre, monto] of IMPOSIBLES) {
      it(`rechaza un pago ${nombre} sin tocar el dinero`, async () => {
        prisma.pago.findFirst.mockResolvedValue(null);

        await expect(service.create(conMonto(monto))).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });
    }

    it('el motivo explica que el peso no tiene centavos', async () => {
      prisma.pago.findFirst.mockResolvedValue(null);

      // «Importe invalido» dejaria a la persona mirando el monto sin entender
      // que sobra la coma.
      await expect(service.create(conMonto(1000.57))).rejects.toThrow(
        /centavos/i,
      );
    });

    it('un importe entero sigue entrando', async () => {
      prisma.pago.findFirst.mockResolvedValue(null);

      await expect(service.create(conMonto(110000))).resolves.toBeDefined();
    });
  });
});
