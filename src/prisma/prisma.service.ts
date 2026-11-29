import { AsyncLocalStorage } from 'node:async_hooks';
import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { esEntornoHistoricoAislado } from '../common/entorno-historico-aislado';

/**
 * Lectores del `args` y del `result` del hook de Prisma.
 *
 * `$allOperations` recibe el `args` de CUALQUIER operacion de CUALQUIER modelo, o sea la
 * union de cientos de tipos; lo mismo el `result`. Ni `data` ni `where.id` existen en
 * todos, y por eso el codigo los leia con `as any`, que apagaba la comprobacion entera.
 *
 * Estos tres comprueban de verdad antes de leer: si el campo no esta, devuelven
 * `undefined` en vez de fingir que si.
 */
const leerData = (args: unknown): Record<string, unknown> | undefined => {
  if (!args || typeof args !== 'object' || !('data' in args)) return undefined;
  const data = (args as { data?: unknown }).data;
  return data && typeof data === 'object'
    ? (data as Record<string, unknown>)
    : undefined;
};

const leerIdDeWhere = (args: unknown): unknown => {
  if (!args || typeof args !== 'object' || !('where' in args)) return undefined;
  const where = (args as { where?: unknown }).where;
  if (!where || typeof where !== 'object' || !('id' in where)) return undefined;
  return (where as { id?: unknown }).id;
};

const leerId = (valor: unknown): unknown => {
  if (!valor || typeof valor !== 'object' || !('id' in valor)) return undefined;
  return (valor as { id?: unknown }).id;
};

function crearClienteExtendido(eventEmitter: EventEmitter2, colaTrasConfirmar: AsyncLocalStorage<Array<() => void>>) {
  const replicaHabilitada = !esEntornoHistoricoAislado();

  /**
   * Tamaño del pool configurable por entorno.
   *
   * Neon Free limita a 100 conexiones totales, pero con el plan Serverless
   * cada conección tiene latencia; Render Free tiene un proceso. El default
   * de pg (10) es adecuado para el entorno actual. Para el servidor físico
   * y el VPS, se puede subir con DATABASE_POOL_MAX.
   *
   * DATABASE_POOL_MAX   — máximo de conexiones simultáneas (default: 10)
   * DATABASE_POOL_MIN   — mínimo en el pool (default: 0)
   * DATABASE_POOL_IDLE  — ms antes de cerrar una conexión inactiva (default: 10000)
   * DATABASE_POOL_ACQUIRE — ms para obtener conexión antes de error (default: 30000)
   */
  const poolMax = parseInt(process.env.DATABASE_POOL_MAX ?? '10', 10);
  const poolMin = parseInt(process.env.DATABASE_POOL_MIN ?? '0', 10);
  const poolIdle = parseInt(process.env.DATABASE_POOL_IDLE ?? '10000', 10);
  // 10s por defecto: falla rápido si el pool está exhausto en lugar de acumular
  // peticiones en espera que consumen memoria. Con DATABASE_POOL_MAX=3 y procesos
  // concurrentes (mora + loans + clients), 30s era suficiente para que Node
  // acumulara suficientes peticiones pendientes y superara 512MB.
  const poolAcquire = parseInt(process.env.DATABASE_POOL_ACQUIRE ?? '10000', 10);

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: poolMax,
    min: poolMin,
    idleTimeoutMillis: poolIdle,
    connectionTimeoutMillis: poolAcquire,
  });

  const adapter = new PrismaPg(pool);
  const basePrisma = new PrismaClient({ adapter });

  // Envolver PrismaClient para interceptar TODAS las escrituras de DB y disparar eventos
  return basePrisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ operation, model, args, query }) {
          const datosDeLaEscritura = leerData(args);
          const isCajaBalanceMutation =
            model === 'Caja' &&
            ['update', 'updateMany', 'upsert'].includes(operation) &&
            !!datosDeLaEscritura &&
            Object.prototype.hasOwnProperty.call(
              datosDeLaEscritura,
              'saldoActual',
            );

          if (isCajaBalanceMutation) {
            const saldoActual = datosDeLaEscritura?.saldoActual;
            const esDeltaLedger =
              saldoActual &&
              typeof saldoActual === 'object' &&
              (Object.prototype.hasOwnProperty.call(saldoActual, 'increment') ||
                Object.prototype.hasOwnProperty.call(saldoActual, 'decrement'));

            if (!esDeltaLedger) {
              throw new BadRequestException(
                'Caja.saldoActual no se puede sobrescribir directamente. Use movimientos/asientos contables para ajustar la caja.',
              );
            }
          }

          const result = await query(args);
          const watchActions = [
            'create',
            'update',
            'delete',
            'upsert',
            'createMany',
            'updateMany',
            'deleteMany',
          ];

          // La base de aceptación conserva sus datos, pero no los encola ni emite avisos de operación.
          if (replicaHabilitada && watchActions.includes(operation) && model) {
            const notificar = () => {
            if (model !== 'OutboxEvent') {
              // Solo sirve un id suelto. En deleteMany/updateMany el
              // `where.id` suele ser un objeto ({ in: [...] }, { not: x })
              // y Prisma rechazaba el create entero: cada borrado masivo
              // dejaba un "[OUTBOX] Error creando evento" en el registro
              // y se perdia el evento.
              const idDelResultado = leerId(result);
              const idDelWhere = Array.isArray(result)
                ? undefined
                : leerIdDeWhere(args);

              const aggregateId =
                typeof idDelResultado === 'string'
                  ? idDelResultado
                  : typeof idDelWhere === 'string'
                    ? idDelWhere
                    : undefined;

              basePrisma.outboxEvent
                ?.create({
                  data: {
                    eventType: `${model}.${operation}`,
                    aggregateType: model,
                    aggregateId,
                    payload: {
                      model,
                      action: operation,
                      data: result,
                    },
                  },
                })
                .catch((error: Error) => {
                  console.error(
                    '[OUTBOX] Error creando evento:',
                    error.message,
                  );
                });
            }

            // Lanzar evento asíncrono para BullMQ
            if (process.env.IS_MIRROR_VPS !== 'true') {
              eventEmitter.emit('database.write.success', {
                model,
                action: operation,
                data: result,
              });
            }

            //Tiempo real universal: cuando se CREA cualquier Aprobacion,
            // emitir evento para que el Gateway lo transmita via WebSocket.
            // Cubre TODO tipo de revisión: préstamos nuevos, reprogramaciones,
            // prórrogas, cuentas vencidas, solicitudes contables, etc.
            if (model === 'Aprobacion') {
              if (operation === 'create' || operation === 'createMany') {
                eventEmitter.emit('aprobacion.created', { data: result });
              }
              if (
                operation === 'update' ||
                operation === 'updateMany' ||
                operation === 'upsert' ||
                operation === 'delete' ||
                operation === 'deleteMany'
              ) {
                eventEmitter.emit('aprobacion.updated', { data: result });
              }
            }
            };
            const pendientes = colaTrasConfirmar.getStore();
            if (pendientes) pendientes.push(notificar);
            else notificar();
          }

          return result;
        },
      },
    },
  });
}

type ClienteExtendido = ReturnType<typeof crearClienteExtendido>;

/**
 * El cliente que se recibe DENTRO de una transacción.
 *
 * No sirve `Prisma.TransactionClient`: ese es el tipo del cliente sin extender, y
 * el nuestro lleva la extensión que intercepta las escrituras. Al firmar los
 * métodos con el tipo equivocado, TypeScript no podía casar el callback de
 * `$transaction` y se quedaba con la sobrecarga que recibe un array, cuyo
 * resultado es `any[]`: de ahí salía, en cascada, buena parte del `any` de los
 * servicios que escriben en transacción.
 */
export type TransaccionPrisma = Omit<
  ClienteExtendido,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

/**
 * La clase y la interfaz de abajo se fusionan a proposito.
 *
 * `no-unsafe-declaration-merging` avisa de esto porque, en general, fusionar una
 * clase con una interfaz promete metodos que el prototipo no tiene. Aqui es
 * justo lo que hace falta y es seguro: el constructor devuelve un Proxy que
 * reenvia al cliente extendido cualquier propiedad que la clase no tenga, asi
 * que en ejecucion todo lo que la interfaz declara existe de verdad.
 *
 * La alternativa era el `[key: string]: any` que habia antes, que hacia que TODO
 * acceso al cliente devolviera `any`: el resultado de cada consulta, el `tx` de
 * cada transaccion y, en cascada, los parametros de cada `.map()` colgado de
 * ellos. Eran 305 de los 365 avisos de `noImplicitAny` del backend.
 */
@Injectable()
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly colaTrasConfirmar = new AsyncLocalStorage<Array<() => void>>();

  constructor(private eventEmitter: EventEmitter2) {
    const prisma = crearClienteExtendido(eventEmitter, this.colaTrasConfirmar);

    // Devolvemos un Proxy para que NestJS pueda inyectar PrismaService
    // y redirija cualquier llamada (this.prisma.user.findMany) al cliente extendido.
    return new Proxy(this, {
      get: (target, prop) => {
        if (prop === '$transaction') {
          // Sobrescribe $transaction para que los eventos Outbox de TODAS las
          // escrituras dentro de la transacción se publiquen SOLO si esta se
          // confirma. Antes solo importaciones.service usaba el wrapper manual
          // (conEventosTrasConfirmar); el resto de módulos financieros llamaba
          // $transaction directamente y un rollback dejaba el OutboxEvent ya
          // creado con datos que la base descartó.
          //
          // La sobrecarga con array (await prisma.$transaction([op1, op2])) no
          // se toca: se reenvía tal cual.
          return (arg: unknown, opciones?: unknown) => {
            if (typeof arg === 'function') {
              return target
                .conEventosTrasConfirmar(() =>
                  (prisma as unknown as { $transaction: (fn: (tx: unknown) => Promise<unknown>, op?: unknown) => Promise<unknown> }).$transaction(
                    arg as (tx: unknown) => Promise<unknown>,
                    opciones,
                  ),
                )
                .then((r) => r);
            }
            return (prisma as unknown as Record<string, (a: unknown, o?: unknown) => unknown>)['$transaction'](arg, opciones);
          };
        }
        if (prop in target)
          return (target as Record<string, unknown>)[prop as string];
        return (prisma as Record<string, unknown>)[prop as string];
      },
    });
  }

  // Evita que una reversión de la transacción publique cambios que no se guardaron.
  async conEventosTrasConfirmar<T>(transaccion: () => Promise<T>): Promise<T> {
    const pendientes: Array<() => void> = [];
    const resultado = await this.colaTrasConfirmar.run(pendientes, transaccion);
    for (const publicar of pendientes) {
      try {
        publicar();
      } catch {
        Logger.error('No se pudo publicar un evento después de confirmar la transacción.', PrismaService.name);
      }
    }
    return resultado;
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/* eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging,
   @typescript-eslint/no-empty-object-type -- la fusion es intencionada, ver
   arriba; y la interfaz esta vacia a proposito: solo existe para darle a la
   clase el tipo del cliente extendido. */
export interface PrismaService extends ClienteExtendido {}
