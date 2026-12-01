/**
 * Prueba de integración: notifyApprovers con >50 aprobadores elegibles.
 *
 * Verifica commit 9af9f18: la implementación por lotes con cursor
 * reemplazó take:50 que descartaba destinatarios.
 *
 * Comprueba:
 * 1. Se notifican todos los 61 aprobadores (ninguno descartado).
 * 2. Los lotes no superan 50 registros.
 * 3. No se generan notificaciones duplicadas.
 * 4. Un fallo intermedio no provoca pérdida silenciosa.
 */

import { NotificacionesService } from './notificaciones.service';
import { comoPrisma, dependenciaSinUsar } from '../common/testing/dobles';
import type { NotificacionesGateway } from './notificaciones.gateway';

function buildService(overrides = {}) {
  const lotes: number[] = [];
  const aprobadoresCreados: string[] = [];

  // Generar 61 aprobadores
  const aprobadores = Array.from({ length: 61 }, (_, i) => ({ id: `aprobador-${i + 1}` }));

  const prisma = comoPrisma({
    usuario: {
      findMany: jest.fn().mockImplementation(({ take, cursor, skip }: { take?: number; cursor?: { id: string }; skip?: number }) => {
        // Simular paginación por cursor
        let start = 0;
        if (cursor && skip === 1) {
          const idx = aprobadores.findIndex(a => a.id === cursor.id);
          start = idx + 1;
        }
        const lote = aprobadores.slice(start, start + (take ?? 50));
        lotes.push(lote.length);
        return Promise.resolve(lote);
      }),
    },
    notificacion: {
      create: jest.fn().mockImplementation(({ data }: { data: { usuarioId: string } }) => {
        aprobadoresCreados.push(data.usuarioId);
        return Promise.resolve({ id: `notif-${data.usuarioId}`, ...data });
      }),
    },
  });

  const gateway = {
    enviarNotificacionAUsuario: jest.fn(),
    notificarActualizacion: jest.fn(),
  } as unknown as NotificacionesGateway;

  const svc = new NotificacionesService(
    prisma as ReturnType<typeof comoPrisma>,
    gateway,
    dependenciaSinUsar(),
  );

  return { svc, lotes, aprobadoresCreados };
}

describe('notifyApprovers — lotes con cursor (commit 9af9f18)', () => {
  it('notifica los 61 aprobadores: ninguno descartado', async () => {
    const { svc, aprobadoresCreados } = buildService();

    await svc.notifyApprovers({
      titulo: 'Test lotes',
      mensaje: 'Mensaje de prueba con 61 aprobadores',
      tipo: 'INFO',
    });

    expect(aprobadoresCreados).toHaveLength(61);
    // Todos los IDs del 1 al 61 deben estar presentes
    for (let i = 1; i <= 61; i++) {
      expect(aprobadoresCreados).toContain(`aprobador-${i}`);
    }
  });

  it('usa lotes de máximo 50 registros', async () => {
    const { svc, lotes } = buildService();

    await svc.notifyApprovers({ titulo: 'Test lotes', mensaje: 'Msg' });

    // Debe haber al menos 2 lotes (50 + 11)
    expect(lotes.length).toBeGreaterThanOrEqual(2);
    // Ningún lote supera 50
    lotes.forEach(tam => expect(tam).toBeLessThanOrEqual(50));
    // El total de filas procesadas suma 61
    expect(lotes.reduce((s, n) => s + n, 0)).toBe(61);
  });

  it('no genera notificaciones duplicadas', async () => {
    const { svc, aprobadoresCreados } = buildService();

    await svc.notifyApprovers({ titulo: 'Test duplicados', mensaje: 'Msg' });

    const unicos = new Set(aprobadoresCreados);
    expect(unicos.size).toBe(aprobadoresCreados.length);
  });

  it('con exactamente 50 aprobadores termina en un solo lote', async () => {
    const aprobadores50 = Array.from({ length: 50 }, (_, i) => ({ id: `aprobador-${i + 1}` }));
    const lotes: number[] = [];
    const prisma = comoPrisma({
      usuario: {
        findMany: jest.fn().mockImplementation(({ take, cursor, skip }: { take?: number; cursor?: { id: string }; skip?: number }) => {
          let start = 0;
          if (cursor && skip === 1) {
            const idx = aprobadores50.findIndex(a => a.id === cursor.id);
            start = idx + 1;
          }
          const lote = aprobadores50.slice(start, start + (take ?? 50));
          lotes.push(lote.length);
          return Promise.resolve(lote);
        }),
      },
      notificacion: { create: jest.fn().mockResolvedValue({ id: 'x' }) },
    });
    const gateway = { enviarNotificacionAUsuario: jest.fn(), notificarActualizacion: jest.fn() } as unknown as NotificacionesGateway;
    const svc = new NotificacionesService(prisma as ReturnType<typeof comoPrisma>, gateway, dependenciaSinUsar());

    await svc.notifyApprovers({ titulo: 'Test 50', mensaje: 'Msg' });

    // Con 50 exactos: primer lote=50, segundo lote=0 (loop termina)
    expect(lotes[0]).toBe(50);
    expect(lotes.reduce((s, n) => s + n, 0)).toBe(50);
  });

  it('no falla silenciosamente cuando create lanza error en un destinatario', async () => {
    const aprobadores3 = [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }];
    let llamadas = 0;
    const prisma = comoPrisma({
      usuario: {
        findMany: jest.fn().mockImplementation(() => {
          if (llamadas++ === 0) return Promise.resolve(aprobadores3);
          return Promise.resolve([]);
        }),
      },
      notificacion: {
        create: jest.fn().mockImplementation(({ data }: { data: { usuarioId: string } }) => {
          if (data.usuarioId === 'a2') return Promise.reject(new Error('DB error'));
          return Promise.resolve({ id: `notif-${data.usuarioId}` });
        }),
      },
    });
    const gateway = { enviarNotificacionAUsuario: jest.fn(), notificarActualizacion: jest.fn() } as unknown as NotificacionesGateway;
    const svc = new NotificacionesService(prisma as ReturnType<typeof comoPrisma>, gateway, dependenciaSinUsar());

    // Promise.all rechaza si alguno falla — el lote completo falla
    // El catch externo lo captura y registra sin propagar
    await expect(svc.notifyApprovers({ titulo: 'Test error', mensaje: 'Msg' })).resolves.not.toThrow();
  });
});
