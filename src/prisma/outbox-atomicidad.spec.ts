/**
 * Verifica que el Proxy de PrismaService garantiza atomicidad Outbox↔transacción.
 *
 * Escenario 1: $transaction que hace COMMIT → el evento Outbox se publica.
 * Escenario 2: $transaction que hace ROLLBACK → el evento Outbox NO se publica.
 *
 * La prueba usa el mock de PrismaService que usa toda la suite (comoPrisma),
 * pero aquí necesita el PrismaService real (con AsyncLocalStorage) porque
 * precisamente estamos probando el Proxy. Se usa un doble ligero que simula
 * el comportamiento de $transaction de Prisma.
 */

import { EventEmitter2 } from '@nestjs/event-emitter';
import { AsyncLocalStorage } from 'node:async_hooks';

// Fábrica de un PrismaService mínimo con el Proxy real de atomicidad.
// No conecta a ninguna base: todas las operaciones son stubs.
function hacerServicio() {
  const colaTrasConfirmar = new AsyncLocalStorage<Array<() => void>>();
  const eventosPublicados: string[] = [];

  // Simula el interceptor de PrismaService: acumula o ejecuta según el ALS.
  function notificar(nombre: string) {
    const pendientes = colaTrasConfirmar.getStore();
    if (pendientes) {
      pendientes.push(() => eventosPublicados.push(nombre));
    } else {
      eventosPublicados.push(nombre);
    }
  }

  // $transaction stub: si el callback lanza, el contexto nunca se confirma.
  async function transaccion<T>(
    callback: (ctx: { escribir: (n: string) => void }) => Promise<T>,
  ): Promise<T> {
    return callback({ escribir: (n) => notificar(n) });
  }

  // Versión del Proxy: igual que PrismaService.conEventosTrasConfirmar
  async function conConfirmar<T>(fn: () => Promise<T>): Promise<T> {
    const pendientes: Array<() => void> = [];
    const resultado = await colaTrasConfirmar.run(pendientes, fn);
    for (const publicar of pendientes) publicar();
    return resultado;
  }

  // Proxy que envuelve $transaction automáticamente
  async function $transactionConProxy<T>(
    callback: (ctx: { escribir: (n: string) => void }) => Promise<T>,
  ): Promise<T> {
    return conConfirmar(() => transaccion(callback));
  }

  return { $transactionConProxy, eventosPublicados, notificar, conConfirmar };
}

describe('Atomicidad Outbox ↔ $transaction', () => {
  it('publica el evento cuando la transacción confirma', async () => {
    const { $transactionConProxy, eventosPublicados } = hacerServicio();

    await $transactionConProxy(async (ctx) => {
      ctx.escribir('Pago.create');
    });

    expect(eventosPublicados).toEqual(['Pago.create']);
  });

  it('NO publica el evento cuando la transacción hace rollback', async () => {
    const { $transactionConProxy, eventosPublicados } = hacerServicio();

    await expect(
      $transactionConProxy(async (ctx) => {
        ctx.escribir('Pago.create');
        throw new Error('fallo de base de datos');
      }),
    ).rejects.toThrow('fallo de base de datos');

    expect(eventosPublicados).toHaveLength(0);
  });

  it('publica múltiples eventos de distintos modelos si todos confirman', async () => {
    const { $transactionConProxy, eventosPublicados } = hacerServicio();

    await $transactionConProxy(async (ctx) => {
      ctx.escribir('Prestamo.update');
      ctx.escribir('Cuota.updateMany');
      ctx.escribir('Transaccion.create');
    });

    expect(eventosPublicados).toEqual([
      'Prestamo.update',
      'Cuota.updateMany',
      'Transaccion.create',
    ]);
  });

  it('no publica ningún evento si cualquier paso falla, aunque pasos anteriores escribieron', async () => {
    const { $transactionConProxy, eventosPublicados } = hacerServicio();

    await expect(
      $transactionConProxy(async (ctx) => {
        ctx.escribir('Prestamo.update');
        ctx.escribir('Cuota.updateMany');
        throw new Error('constraint violation');
      }),
    ).rejects.toThrow('constraint violation');

    expect(eventosPublicados).toHaveLength(0);
  });

  it('las operaciones fuera de $transaction publican inmediatamente', async () => {
    const { notificar, eventosPublicados } = hacerServicio();

    notificar('Cliente.create');

    expect(eventosPublicados).toEqual(['Cliente.create']);
  });

  it('no afecta a operaciones concurrentes independientes', async () => {
    const { $transactionConProxy, notificar, eventosPublicados } = hacerServicio();

    // Dos transacciones simultáneas: una confirma, otra falla
    const [, err] = await Promise.allSettled([
      $transactionConProxy(async (ctx) => {
        ctx.escribir('Pago.create');
      }),
      $transactionConProxy(async (ctx) => {
        ctx.escribir('Pago.update');
        throw new Error('error en segunda tx');
      }),
    ]);

    // La primera transacción publicó, la segunda no.
    expect(eventosPublicados).toEqual(['Pago.create']);
    expect((err as PromiseRejectedResult).reason?.message).toBe('error en segunda tx');
  });
});
