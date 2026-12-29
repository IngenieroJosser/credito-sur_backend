import { EventEmitter } from 'node:events';
import { ActividadDeConexion } from './actividad-de-conexion';
import { comoPrisma, comoSocket } from '../common/testing/dobles';

const inicio = Date.parse('2026-12-27T23:58:35Z');

function preparar() {
  const ejecutar = jest.fn().mockResolvedValue(1);
  const error = jest.fn();
  const actividad = new ActividadDeConexion(comoPrisma({ $executeRaw: ejecutar }), error);
  function conectar(expiraEn = inicio + 180_000) {
    const conn = new EventEmitter();
    const socket = new EventEmitter();
    const cliente = { id: 'socket-1', conn, once: socket.once.bind(socket) };
    actividad.observar(comoSocket(cliente), 'usuario-1', expiraEn);
    return { conn, socket };
  }
  return { conectar, ejecutar, error };
}

describe('Última actividad de la conexión', () => {
  beforeEach(() => jest.useFakeTimers({ now: inicio }));
  afterEach(() => jest.useRealTimers());

  it('registra el minuto confirmado una sola vez entre dos pestañas', () => {
    const { conectar, ejecutar } = preparar();
    const a = conectar();
    const b = conectar();
    a.conn.emit('packet', { type: 'message' });
    expect(ejecutar).toHaveBeenCalledTimes(1);
    jest.setSystemTime(inicio + 30_000);
    a.conn.emit('packet', { type: 'pong' });
    b.conn.emit('packet', { type: 'pong' });
    expect(ejecutar).toHaveBeenCalledTimes(2);
    expect(ejecutar.mock.calls[1][1]).toEqual(new Date('2026-12-27T23:59:00Z'));
    expect(ejecutar.mock.calls[1][2]).toBe('usuario-1');
  });

  it('no inventa actividad en el minuto de detección de una caída', () => {
    const { conectar, ejecutar } = preparar();
    const { conn, socket } = conectar();
    jest.setSystemTime(inicio + 30_000);
    socket.emit('disconnect', 'ping timeout');
    conn.emit('packet', { type: 'pong' });
    expect(ejecutar).toHaveBeenCalledTimes(1);
    expect(conn.listenerCount('packet')).toBe(0);
  });

  it('registra el cierre explícito y deja de contar al vencer la sesión', () => {
    const { conectar, ejecutar } = preparar();
    const a = conectar(inicio + 60_000);
    jest.setSystemTime(inicio + 30_000);
    a.socket.emit('disconnect', 'client namespace disconnect');
    expect(ejecutar).toHaveBeenCalledTimes(2);
    const b = conectar(inicio + 60_000);
    jest.setSystemTime(inicio + 90_000);
    b.conn.emit('packet', { type: 'pong' });
    expect(ejecutar).toHaveBeenCalledTimes(2);
  });

  it('permite reintentar el mismo minuto después de una escritura fallida', async () => {
    const { conectar, ejecutar, error } = preparar();
    ejecutar.mockRejectedValueOnce(new Error('fallo'));
    const { conn } = conectar();
    await Promise.resolve();
    expect(error).toHaveBeenCalledTimes(1);
    conn.emit('packet', { type: 'pong' });
    expect(ejecutar).toHaveBeenCalledTimes(2);
  });
});
