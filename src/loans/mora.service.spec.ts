import { MoraService } from './mora.service';
import { diasMaximosDeMora } from './resumen-mora-cliente';
import {
  comoDependencia,
  comoPrisma,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { PushService } from '../push/push.service';
import type { ArgsDePrismaEnMock } from '../common/testing/prisma-mock.types';

const mockNotifications = {
  notifyApprovers: jest.fn().mockResolvedValue(undefined),
  create: jest.fn().mockResolvedValue(undefined),
};

const mockGateway = {
  broadcastPrestamosActualizados: jest.fn(),
  broadcastDashboardsActualizados: jest.fn(),
};

const mockPush = {
  sendPushNotification: jest.fn().mockResolvedValue(undefined),
};

function makeService(prisma: DobleDePrisma) {
  const mockMetricas = { snapRss: jest.fn() } as unknown as import('../common/metricas.service').MetricasService;
  // El proceso de mora audita los cambios efectivos de nivel de riesgo como
  // filas sueltas (la decision medida es no usar transaccion); los dobles que
  // no declaran `registroAuditoria` la reciben aqui.
  const completo: DobleDePrisma = {
    registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
    ...prisma,
  };
  return new MoraService(
    comoPrisma(completo),
    comoDependencia<NotificacionesService>(mockNotifications),
    comoDependencia<NotificacionesGateway>(mockGateway),
    comoDependencia<PushService>(mockPush),
    mockMetricas,
  );
}

describe('MoraService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('toma la mayor mora entre créditos y respeta la prórroga y el domingo', () => {
    const hoy = new Date('2026-06-08T15:00:00Z');
    const prestamos = [
      {
        frecuenciaPago: 'SEMANAL',
        cuotas: [{
          fechaVencimiento: new Date('2026-05-01T05:00:00Z'),
          fechaVencimientoProrroga: new Date('2026-06-07T05:00:00Z'),
        }],
      },
      {
        frecuenciaPago: 'DIARIO',
        cuotas: [{ fechaVencimiento: new Date('2026-06-05T05:00:00Z') }],
      },
    ];
    expect(diasMaximosDeMora(prestamos, hoy)).toBe(2);
    expect(diasMaximosDeMora([], hoy)).toBe(0);
  });

  it('calcula mora diaria excluyendo domingos antes de subir riesgo', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-08T15:00:00.000Z'));

    const prisma = {
      cuota: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      prestamo: {
        findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      cliente: {
        // Primera llamada: el lote del paso 4. Segunda: la consulta de
        // clientesVerde, que en Postgres real filtraria por nivelRiesgo —el
        // cliente del fixture ya esta en VERDE— y aqui devuelve vacio.
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              id: 'cliente-1',
              nombres: 'Cliente',
              apellidos: 'Diario',
              dni: '123',
              telefono: '300',
              nivelRiesgo: 'VERDE',
              nivelMoraNotificado: 1,
              asignacionesRuta: [],
              prestamos: [
                {
                  numeroPrestamo: 'P-1',
                  saldoPendiente: 100000,
                  frecuenciaPago: 'DIARIO',
                  cuotas: [
                    {
                      fechaVencimiento: new Date('2026-06-05T05:00:00.000Z'),
                      monto: 50000,
                    },
                  ],
                },
              ],
            },
          ])
          .mockResolvedValue([]),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    const resultado = await makeService(prisma).procesarMoraAutomatica();
    expect(resultado.errores).toEqual([]);

    // Leve (2 dias) no sube el riesgo: sigue en VERDE. Lo unico que se guarda
    // es el nivel de mora, para no volver a notificarlo tras un reinicio.
    expect(prisma.cliente.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ nivelRiesgo: expect.anything() }),
      }),
    );
    expect(prisma.cliente.update).toHaveBeenCalledWith({
      where: { id: 'cliente-1' },
      data: { nivelMoraNotificado: 2 },
    });
    expect(mockNotifications.notifyApprovers).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          diasEnMora: 2,
          etiquetaMora: 'Leve',
          nivelRiesgo: 'VERDE',
        }),
      }),
    );
    expect(mockPush.sendPushNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          diasEnMora: 2,
          etiqueta: 'Leve',
        }),
      }),
    );
  });

  it('recalcula un cliente a verde cuando ya no quedan cuotas vencidas', async () => {
    const auditoriaCreate = jest.fn().mockResolvedValue({});
    const prisma = {
      registroAuditoria: { create: auditoriaCreate },
      cliente: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cliente-1',
          nivelRiesgo: 'AMARILLO',
          nivelMoraNotificado: 4,
          enListaNegra: false,
          prestamos: [
            {
              frecuenciaPago: 'DIARIO',
              cuotas: [],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const result =
      await makeService(prisma).recalcularNivelRiesgoCliente('cliente-1');

    expect(result).toEqual({
      clienteId: 'cliente-1',
      diasEnMora: 0,
      nivelRiesgo: 'VERDE',
      actualizado: true,
    });
    expect(prisma.cliente.update).toHaveBeenCalledWith({
      where: { id: 'cliente-1' },
      data: expect.objectContaining({
        nivelRiesgo: 'VERDE',
        ultimaActualizacionRiesgo: expect.any(Date),
      }),
    });
    // El cambio de nivel queda auditado como operacion del sistema: sin
    // usuario detras y con el valor anterior y el nuevo.
    expect(auditoriaCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        usuarioId: null,
        accion: 'NIVEL_RIESGO_ACTUALIZADO',
        entidad: 'Cliente',
        entidadId: 'cliente-1',
        valoresAnteriores: expect.objectContaining({ nivelRiesgo: 'AMARILLO' }),
        valoresNuevos: expect.objectContaining({ nivelRiesgo: 'VERDE' }),
      }),
    });
  });

  describe('nivel de mora guardado en la base', () => {
    const clienteEnMora = (nivelMoraNotificado: number | null) => ({
      id: 'cliente-2',
      nombres: 'Cliente',
      apellidos: 'Mora',
      dni: '456',
      telefono: '300',
      nivelRiesgo: 'ROJO',
      nivelMoraNotificado,
      asignacionesRuta: [],
      prestamos: [
        {
          numeroPrestamo: 'P-2',
          saldoPendiente: 100000,
          frecuenciaPago: 'SEMANAL',
          cuotas: [
            {
              // 9 dias de atraso al 2026-06-10: nivel Critico (5)
              fechaVencimiento: new Date('2026-06-01T05:00:00.000Z'),
              monto: 50000,
            },
          ],
        },
      ],
    });

    // La "base" es el mismo objeto cliente: lo que se guarda con update queda
    // disponible para la siguiente instancia, como pasa tras un reinicio.
    const prismaCon = (cliente: ReturnType<typeof clienteEnMora>) => {
      // Primera findMany: el lote del paso 4. Las siguientes (p. ej. la
      // consulta de clientesVerde) devuelven vacio, como haria Postgres con
      // los filtros reales.
      let primeraLlamada = true;
      return {
        cuota: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        prestamo: {
          findMany: jest.fn().mockResolvedValue([]),
          update: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        cliente: {
          findMany: jest.fn().mockImplementation(async () => {
            if (!primeraLlamada) return [];
            primeraLlamada = false;
            return [cliente];
          }),
          update: jest
            .fn()
            .mockImplementation(async ({ data }: ArgsDePrismaEnMock) =>
              Object.assign(cliente, data),
            ),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };
    };

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-10T15:00:00.000Z'));
    });

    it('no vuelve a notificar el mismo nivel tras un reinicio', async () => {
      const cliente = clienteEnMora(1);

      await makeService(prismaCon(cliente)).procesarMoraAutomatica();
      expect(mockNotifications.notifyApprovers).toHaveBeenCalledTimes(1);
      expect(cliente.nivelMoraNotificado).toBe(5);

      // Reinicio: instancia nueva, mismo cliente leido de la base.
      await makeService(prismaCon(cliente)).procesarMoraAutomatica();
      expect(mockNotifications.notifyApprovers).toHaveBeenCalledTimes(1);
      expect(mockPush.sendPushNotification).toHaveBeenCalledTimes(1);
    });

    it('siembra sin notificar a los clientes sin nivel previo', async () => {
      const cliente = clienteEnMora(null);

      await makeService(prismaCon(cliente)).procesarMoraAutomatica();

      expect(mockNotifications.notifyApprovers).not.toHaveBeenCalled();
      expect(mockPush.sendPushNotification).not.toHaveBeenCalled();
      expect(cliente.nivelMoraNotificado).toBe(5);
    });

    it('notifica cuando el cliente sube respecto del nivel guardado', async () => {
      const cliente = clienteEnMora(3);

      await makeService(prismaCon(cliente)).procesarMoraAutomatica();

      expect(mockNotifications.notifyApprovers).toHaveBeenCalledTimes(1);
      expect(cliente.nivelMoraNotificado).toBe(5);
    });
  });
});
