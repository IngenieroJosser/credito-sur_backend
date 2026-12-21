import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '@prisma/client';
import { MirrorEnvioService } from '../mirror/mirror-envio.service';
import { esEntornoHistoricoAislado } from '../common/entorno-historico-aislado';

type OutboxPayload = {
  model?: string;
  action?: string;
  data?: unknown;
};

@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);

  /**
   * Cuantas veces se intenta antes de rendirse.
   *
   * Eran 10, y con una vuelta cada 30 segundos eso son cinco minutos: con el
   * espejo caido una hora, los eventos se abandonaban. BullMQ, que es lo que
   * se quito de en medio, reintentaba 1000 veces con espera exponencial.
   *
   * Con el backoff de abajo (tope de una hora), 80 intentos cubrian solo 74
   * horas: un puente largo o una semana del VPS apagado dejaba eventos
   * abandonados para siempre. Se mantienen los 1000 intentos de BullMQ: unos
   * 41 dias con una peticion por hora, suficiente para cualquier caida
   * operativa, y el abandono se registra en el log.
   */
  private readonly maxAttempts = 1000;
  private processing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly mirror: MirrorEnvioService,
  ) {}

  /**
   * Cuanto hay que esperar antes de volver a intentar, segun los intentos.
   *
   * Exponencial desde 30 segundos y con tope en una hora, que es lo que hacia
   * BullMQ. Sin esto, los 18 intentos se gastarian en nueve minutos y el
   * evento quedaria abandonado aunque el espejo volviera despues.
   *
   *   1 intento   30 s        6 intentos  16 min
   *   2 intentos   1 min      7 intentos  32 min
   *   3 intentos   2 min      8 o mas      1 h  (tope)
   *
   * Las siete primeras esperas suman 63 minutos; de la octava en adelante va
   * una hora por intento. Con 1000 intentos se cubren unos 41 dias desde el
   * primero.
   */
  protected esperaTrasFallo(attempts: number): number {
    const UNA_HORA = 60 * 60 * 1000;
    const base = 30 * 1000 * Math.pow(2, Math.max(0, attempts - 1));
    return Math.min(base, UNA_HORA);
  }

  @Cron('*/30 * * * * *')
  async handleOutboxTick() {
    if (esEntornoHistoricoAislado()) return;
    await this.processPending();
    await this.pruneProcessed();
  }

  async processPending(limit = 100) {
    if (this.processing || esEntornoHistoricoAislado()) return;
    this.processing = true;

    try {
      const staleBefore = new Date(Date.now() - 10 * 60 * 1000);
      const ahora = Date.now();

      // El backoff se filtra en la consulta, no despues de `take(limit)`:
      // antes se traian 100 eventos FAILED en espera y los PENDING nuevos se
      // quedaban fuera del lote hasta que venciera su hora. La espera depende
      // solo de `attempts` (tope una hora desde el intento 8), asi que se
      // expresa como rangos por intento.
      const fallidosListos: Prisma.OutboxEventWhereInput[] = [];
      for (let intento = 1; intento <= 7; intento += 1) {
        fallidosListos.push({
          status: 'FAILED',
          attempts: intento,
          updatedAt: {
            lte: new Date(ahora - this.esperaTrasFallo(intento)),
          },
        });
      }
      fallidosListos.push({
        status: 'FAILED',
        attempts: { gte: 8, lt: this.maxAttempts },
        updatedAt: { lte: new Date(ahora - this.esperaTrasFallo(8)) },
      });

      const events = await this.prisma.outboxEvent.findMany({
        where: {
          OR: [
            { status: 'PENDING' },
            ...fallidosListos,
            { status: 'PROCESSING', updatedAt: { lt: staleBefore } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        take: limit,
      });

      for (const event of events) {
        /*
         * La consulta ya trae solo los FAILED cuya espera vencio. Esta
         * comprobacion evita procesar una fila que cambio entre el `findMany`
         * y el claim. `updatedAt` es `@updatedAt` en el esquema, asi que lleva
         * la hora del ultimo intento sin necesidad de una columna nueva.
         */
        if (event.status === 'FAILED' && event.attempts > 0) {
          const desdeElUltimo = ahora - new Date(event.updatedAt).getTime();
          if (desdeElUltimo < this.esperaTrasFallo(event.attempts)) continue;
        }
        await this.processEvent(event);
      }
    } finally {
      this.processing = false;
    }
  }

  private async processEvent(event: {
    id: string;
    eventType: string;
    aggregateType: string;
    payload: unknown;
    attempts: number;
  }) {
    // Un PROCESSING viejo es un intento que murio a mitad (caida del proceso
    // entre el claim y el cierre). La consulta ya lo selecciona por `stale`,
    // pero si el claim no lo admite aqui la fila se re-lee en cada vuelta y no
    // se reintenta nunca: el evento se pierde en silencio.
    const staleBefore = new Date(Date.now() - 10 * 60 * 1000);
    const claimed = await this.prisma.outboxEvent.updateMany({
      where: {
        id: event.id,
        OR: [
          { status: { in: ['PENDING', 'FAILED'] } },
          { status: 'PROCESSING', updatedAt: { lt: staleBefore } },
        ],
      },
      data: {
        status: 'PROCESSING',
        attempts: { increment: 1 },
        lastError: null,
      },
    });

    if (claimed.count !== 1) return;

    try {
      await this.publish(event);

      await this.prisma.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: 'PROCESSED',
          processedAt: new Date(),
          lastError: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[OUTBOX] Error procesando ${event.eventType} (${event.id}): ${message}`,
      );

      await this.prisma.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: 'FAILED',
          lastError: message,
        },
      });
      if (event.attempts + 1 >= this.maxAttempts) {
        this.logger.error(
          `[OUTBOX] Evento abandonado tras ${this.maxAttempts} intentos: ${event.eventType} (${event.id}): ${message}`,
        );
      }
    }
  }

  private async pruneProcessed() {
    await this.prisma.outboxEvent.deleteMany({
      where: {
        status: 'PROCESSED',
        processedAt: { lt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      },
    });
  }

  private async publish(event: { aggregateType: string; payload: unknown }) {
    const payload = event.payload as OutboxPayload;
    const model = payload?.model || event.aggregateType;
    const action = payload?.action;

    /*
     * La replica al espejo se manda AQUI, directamente.
     *
     * Antes esto emitia `database.write.success` y un escucha de
     * `MirrorSyncModule` encolaba en BullMQ. Medido: cada escritura encolaba
     * DOS trabajos, porque `PrismaService` emite el mismo evento en el acto al
     * escribir y este lo emitia otra vez 30 segundos despues al publicar la
     * fila. El receptor es idempotente, asi que no se veia; lo que se pagaba
     * era el doble de operaciones de Redis.
     *
     * Ahora el envio es trabajo del outbox y de nadie mas: si falla, se lanza,
     * la fila queda FAILED con el motivo y se reintenta con el backoff de
     * arriba. El evento se sigue emitiendo porque lo escucha el gateway de
     * notificaciones, que es quien manda los avisos en tiempo real.
     *
     * En el espejo no se hace ninguna de las dos cosas: `IS_MIRROR_VPS` lo
     * distingue, y sin eso el espejo se reenviaria a si mismo lo que acaba de
     * recibir.
     */
    if (process.env.IS_MIRROR_VPS !== 'true') {
      await this.eventEmitter.emitAsync('database.write.success', {
        model,
        action,
        data: payload?.data,
      });

      if (action) {
        await this.mirror.enviar({ model, action, data: payload?.data });
      }
    }

    if (model === 'Aprobacion') {
      if (action === 'create' || action === 'createMany') {
        await this.eventEmitter.emitAsync('aprobacion.created', {
          data: payload?.data,
        });
      }
      if (
        ['update', 'updateMany', 'upsert', 'delete', 'deleteMany'].includes(
          String(action),
        )
      ) {
        await this.eventEmitter.emitAsync('aprobacion.updated', {
          data: payload?.data,
        });
      }
    }
  }
}
