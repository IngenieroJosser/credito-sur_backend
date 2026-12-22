import { MoraService } from './mora.service';
import {
  comoDependencia,
  comoPrisma,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { PushService } from '../push/push.service';
import type { MetricasService } from '../common/metricas.service';

/**
 * Una corrida de mora a medias no puede verse igual que una completa.
 *
 * ── Lo que paso ───────────────────────────────────────────────────────────
 *
 * En los registros de la prueba de carga sostenida, con el pool agotado:
 *
 *     ERROR [MoraService] [MORA] Error en Paso 4: Connection terminated due
 *                                to connection timeout
 *     LOG   [MoraService] [MORA] Fin - heap: 118 MB / 140 MB, RSS: 193 MB
 *     ... y el aviso a las pantallas para que refrescaran
 *
 * Los cinco pasos tienen su propio `try` a proposito: que falle el nivel de
 * riesgo no es razon para dejar las cuotas sin vencer. El defecto es que el
 * fallo se apuntaba en `resultado.errores` y a `errores` no lo miraba NADIE:
 * el cron registraba «Corrida diaria: N cuotas vencidas» y se quedaba tan
 * ancho. Nada decia que el nivel de riesgo de los clientes no se actualizo.
 *
 * Lo que estas pruebas fijan es que el renglon que alguien va a leer -el del
 * cron y el «Fin»- diga que falto algo, y que diga QUE falto.
 */

const gateway = {
  broadcastPrestamosActualizados: jest.fn(),
  broadcastDashboardsActualizados: jest.fn(),
};

function servicio(prisma: Partial<DobleDePrisma>) {
  return new MoraService(
    comoPrisma(prisma),
    comoDependencia<NotificacionesService>({
      notifyApprovers: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue(undefined),
    }),
    comoDependencia<NotificacionesGateway>(gateway),
    comoDependencia<PushService>({
      sendPushNotification: jest.fn().mockResolvedValue(undefined),
    }),
    comoDependencia<MetricasService>({ snapRss: jest.fn() }),
  );
}

/** El doble donde TODO va bien menos el paso que se pida. */
function prismaConUnPasoRoto(rompe: 1 | 2 | 3 | 4 | null) {
  const err = new Error('Connection terminated due to connection timeout');
  let llamadasAPrestamo = 0;
  return {
    cuota: {
      updateMany: jest
        .fn()
        .mockImplementation(() =>
          rompe === 1 ? Promise.reject(err) : Promise.resolve({ count: 7 }),
        ),
    },
    prestamo: {
      // Paso 0 (materialización de cuotas) lee candidatos; sin datos no hace nada.
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockImplementation(() => {
        llamadasAPrestamo += 1;
        // Primera llamada = paso 2, segunda = paso 3.
        if (rompe === 2 && llamadasAPrestamo === 1) return Promise.reject(err);
        if (rompe === 3 && llamadasAPrestamo === 2) return Promise.reject(err);
        return Promise.resolve({ count: 1 });
      }),
    },
    cliente: {
      findMany: jest
        .fn()
        .mockImplementation(() =>
          rompe === 4 ? Promise.reject(err) : Promise.resolve([]),
        ),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  } as unknown as Partial<DobleDePrisma>;
}

describe('una corrida de mora a medias se distingue de una completa', () => {
  beforeEach(() => jest.clearAllMocks());

  it('cada paso roto deja su motivo en `errores` y no tumba los demas', async () => {
    for (const paso of [1, 2, 3, 4] as const) {
      const r = await servicio(
        prismaConUnPasoRoto(paso),
      ).procesarMoraAutomatica();

      expect(r.errores).toHaveLength(1);
      expect(r.errores[0]).toContain(`Paso ${paso}`);
      // Y el motivo real, no un «undefined»: es lo que se va a leer.
      expect(r.errores[0]).toContain('Connection terminated');
      // Los pasos de antes si corrieron: el 1 vence cuotas salvo que sea el roto.
      expect(r.cuotasVencidas).toBe(paso === 1 ? 0 : 7);
    }
  });

  it('con un paso roto, el renglon «Fin» dice que fallo y cual', async () => {
    const svc = servicio(prismaConUnPasoRoto(4));
    const registros: string[] = [];
    jest
      .spyOn(
        (svc as unknown as { logger: { log: (m: string) => void } }).logger,
        'log',
      )
      .mockImplementation((m: string) => registros.push(m));

    await svc.procesarMoraAutomatica();

    const fin = registros.find((m) => m.includes('[MORA] Fin'));
    expect(fin).toBeDefined();
    expect(fin).toContain('CON 1 ERROR');
    expect(fin).toContain('Paso 4');
  });

  it('sin ningun paso roto, «Fin» sigue siendo «Fin» a secas', async () => {
    /*
     * Al reves, que es la mitad que importa: si el renglon avisara siempre,
     * dejaria de significar nada y nadie volveria a mirarlo.
     */
    const svc = servicio(prismaConUnPasoRoto(null));
    const registros: string[] = [];
    jest
      .spyOn(
        (svc as unknown as { logger: { log: (m: string) => void } }).logger,
        'log',
      )
      .mockImplementation((m: string) => registros.push(m));

    const r = await svc.procesarMoraAutomatica();

    expect(r.errores).toEqual([]);
    const fin = registros.find((m) => m.includes('[MORA] Fin'));
    expect(fin).toBeDefined();
    expect(fin).not.toContain('ERROR');
  });

  it('la corrida diaria registra el fallo como ERROR, no como un renglon normal', async () => {
    /*
     * Este es el sitio donde de verdad se lee. El cron llamaba a
     * `procesarMoraAutomatica`, registraba «Corrida diaria: N cuotas» y tiraba
     * `errores`: una corrida incompleta se veia IGUAL que una completa.
     */
    const svc = servicio(prismaConUnPasoRoto(4));
    const anterior = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const errores: string[] = [];
    const normales: string[] = [];
    const logger = (
      svc as unknown as {
        logger: { log: (m: string) => void; error: (m: string) => void };
      }
    ).logger;
    jest
      .spyOn(logger, 'error')
      .mockImplementation((m: string) => errores.push(m));
    jest
      .spyOn(logger, 'log')
      .mockImplementation((m: string) => normales.push(m));

    try {
      await svc.procesarMoraDiaria();
    } finally {
      process.env.NODE_ENV = anterior;
    }

    const aviso = errores.find((m) => m.includes('Corrida diaria'));
    expect(aviso).toBeDefined();
    expect(aviso).toContain('INCOMPLETA');
    expect(aviso).toContain('Paso 4');
    // Y lo que SI se hizo sigue dicho: la mora parcial no es «no paso nada».
    expect(aviso).toContain('7 cuotas vencidas');
    // Y no se registro ademas como corrida normal.
    expect(normales.filter((m) => m.includes('Corrida diaria'))).toEqual([]);
  });
});
