import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';
import * as webpush from 'web-push';
import { estadoDeError } from '../common/error.util';
import { formatBogotaOffsetIso } from '../utils/date-utils';
import { SendPushNotificationDto } from './dto/send-push-notification.dto';

// La forma de este cuerpo vive ahora en `dto/send-push-notification.dto.ts`, como CLASE
// con decoradores. Antes estaba aqui como interfaz, y una interfaz no existe en tiempo de
// ejecucion: el ValidationPipe no puede validar contra ella, asi que el controlador recibia
// el cuerpo crudo. Se reexporta para no romper a quien la importaba de aqui.
export { SendPushNotificationDto };

/** Resultado de un envío, para poder comprobar desde la app si llegó. */
export interface ResultadoEnvioPush {
  /** Si hay llaves VAPID configuradas. Sin ellas no se envía nada. */
  configurado: boolean;
  suscripciones: number;
  enviadas: number;
  /** Rechazadas por el servicio push con 404/410: el registro venció y se desactiva. */
  desactivadas: number;
  fallidas: number;
}

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private isInitialized = false;
  /**
   * Caché de suscripciones y usuarios-por-rol.
   *
   * Incidente 8dd0357: cada cliente en mora que sube de nivel dispara 2
   * llamadas push; cada una ejecuta findMany de TODAS las suscripciones +
   * findMany de usuarios cuando hay roleFilter. Con N clientes son 2N pares
   * de consultas idénticas compitiendo por 3 conexiones del pool mientras
   * las solicitudes HTTP esperan (29 adquisiciones pendientes observadas).
   * Con TTL de 30s las consultas se hacen una vez por ráfaga de mora.
   */
  private cacheSubs: {
    datos: { usuarioId: string; endpoint: string; p256dh: string; auth: string }[];
    expira: number;
  } | null = null;
  private cacheUsuariosRol = new Map<string, { ids: string[]; expira: number }>();
  private static readonly TTL_CACHE_MS = 30_000;

  constructor(private prisma: PrismaService) {
    // Configurar llaves VAPID
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    const mailto =
      process.env.VAPID_MAILTO || 'mailto:erickmanuel238@gmail.com';

    if (publicKey && privateKey) {
      try {
        webpush.setVapidDetails(mailto, publicKey, privateKey);
        this.isInitialized = true;
      } catch (error) {
        this.logger.error('Error al configurar llaves VAPID:', error);
      }
    } else {
      this.logger.warn(
        'Notificaciones Push desactivadas: Faltan las variables de entorno VAPID_PUBLIC_KEY o VAPID_PRIVATE_KEY',
      );
    }
  }

  async sendPushNotification(
    data: SendPushNotificationDto,
  ): Promise<ResultadoEnvioPush> {
    const resultado: ResultadoEnvioPush = {
      configurado: this.isInitialized,
      suscripciones: 0,
      enviadas: 0,
      desactivadas: 0,
      fallidas: 0,
    };
    if (!this.isInitialized) {
      this.logger.warn(
        'Intento de enviar notificación push pero el servicio no está configurado',
      );
      return resultado;
    }
    try {
      // Obtener suscripciones con caché de 30s (ver nota de la declaración)
      let subscriptions;
      const ahora = Date.now();
      if (this.cacheSubs && this.cacheSubs.expira > ahora) {
        subscriptions = [...this.cacheSubs.datos];
      } else {
        const filas = await this.prisma.pushSubscription.findMany({
          where: { activa: true },
        });
        this.cacheSubs = {
          datos: filas.map((f) => ({
            usuarioId: f.usuarioId,
            endpoint: f.endpoint,
            p256dh: f.p256dh,
            auth: f.auth,
          })),
          expira: ahora + PushService.TTL_CACHE_MS,
        };
        subscriptions = [...this.cacheSubs.datos];
      }

      // Filtrar por usuario si se especifica
      if (data.userId) {
        subscriptions = subscriptions.filter(
          (sub) => sub.usuarioId === data.userId,
        );
      }

      // Filtrar por rol si se especifica — con caché por combinación de roles
      if (data.roleFilter && data.roleFilter.length > 0) {
        const claveRol = [...data.roleFilter].sort((a, b) => a.localeCompare(b)).join(',');
        let usuarioIds: string[];
        const cache = this.cacheUsuariosRol.get(claveRol);
        if (cache && cache.expira > ahora) {
          usuarioIds = cache.ids;
        } else {
          const usuarios = await this.prisma.usuario.findMany({
            where: {
              rol: { in: data.roleFilter },
              estado: 'ACTIVO',
            },
            select: { id: true },
          });
          usuarioIds = usuarios.map((u) => u.id);
          this.cacheUsuariosRol.set(claveRol, {
            ids: usuarioIds,
            expira: ahora + PushService.TTL_CACHE_MS,
          });
        }
        subscriptions = subscriptions.filter((sub) =>
          usuarioIds.includes(sub.usuarioId),
        );
      }

      // Enviar notificaciones a cada suscripción
      const payload = {
        title: data.title,
        body: data.body,
        icon: data.icon || '/android-chrome-192x192.png',
        badge: data.badge || '/android-chrome-192x192.png',
        // Sin tag por defecto. Antes todo iba con 'general' y el service worker
        // usa el tag tal cual: cada notificación reemplazaba a la anterior, así
        // que de varios avisos de mora solo quedaba visible el último.
        tag: data.tag,
        data: {
          ...data.data,
          timestamp: formatBogotaOffsetIso(new Date()),
        },
      };

      resultado.suscripciones = subscriptions.length;
      for (const subscription of subscriptions) {
        const pushSub = {
          endpoint: subscription.endpoint,
          keys: {
            p256dh: subscription.p256dh,
            auth: subscription.auth,
          },
        };
        const estado = await this.sendToSubscription(pushSub, payload);
        resultado[estado]++;
      }

      this.logger.log(
        `Push: ${resultado.enviadas} enviadas, ${resultado.desactivadas} desactivadas y ${resultado.fallidas} fallidas de ${subscriptions.length}`,
      );
    } catch (error) {
      this.logger.error('Error sending push notification:', error);
    }
    return resultado;
  }

  /*
   * El endpoint de una suscripción push es una URL de capacidad: quien la
   * tenga puede enviar avisos al dispositivo. No va en los logs — solo una
   * huella corta para poder correlacionar líneas del mismo envío.
   */
  private huellaEndpoint(endpoint: string): string {
    return crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 12);
  }

  private async sendToSubscription(
    // `webpush.PushSubscription` es lo que `sendNotification` pide de verdad
    // (@types/web-push:19). El payload es un objeto que se serializa con JSON.stringify.
    subscription: webpush.PushSubscription,
    payload: Record<string, unknown>,
  ): Promise<'enviadas' | 'desactivadas' | 'fallidas'> {
    const huella = this.huellaEndpoint(subscription.endpoint);
    try {
      this.logger.log(`Enviando push real a: ${huella}`);
      await webpush.sendNotification(subscription, JSON.stringify(payload));
      return 'enviadas';
    } catch (error) {
      const estado = estadoDeError(error);
      if (estado === 410 || estado === 404) {
        this.logger.warn(
          `Suscripción expirada o inválida, eliminando: ${huella}`,
        );
        await this.prisma.pushSubscription.update({
          where: { endpoint: subscription.endpoint },
          data: { activa: false },
        });
        // Invalidar caché: esta suscripción ya no debe volver a enviarse
        this.cacheSubs = null;
        return 'desactivadas';
      }
      this.logger.error(`Error enviando a ${huella}:`, error);
      return 'fallidas';
    }
  }

  // La suscripcion que manda el navegador: endpoint mas las dos claves. Se leen esos
  // tres campos y nada mas, y con `any` un `subscription.keys.p256dh` ausente reventaba
  // en ejecucion en vez de avisar aqui.
  async subscribeUser(
    userId: string,
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  ) {
    // La suscripción se comprueba antes de usarla. El tipo declarado arriba no
    // comprueba nada en tiempo de ejecución —el controlador recibe un `@Body()`
    // sin DTO—, así que un cuerpo sin `subscription` llegaba aquí como
    // `undefined` y reventaba en `subscription.endpoint` con un
    // `TypeError: Cannot read properties of undefined (reading 'endpoint')`.
    // Medido en la matriz de rutas: 500 para los siete roles.
    //
    // Importa más de lo que parece: por aquí pasa el registro del dispositivo
    // de cada persona, y un navegador puede entregar una suscripción a medias.
    // Con el 500, quien se queda sin avisos no tiene forma de saber por qué.
    if (
      !subscription ||
      typeof subscription.endpoint !== 'string' ||
      !subscription.endpoint ||
      !subscription.keys ||
      typeof subscription.keys.p256dh !== 'string' ||
      typeof subscription.keys.auth !== 'string'
    ) {
      throw new BadRequestException(
        'La suscripción de avisos llegó incompleta: hacen falta `endpoint` y las claves `p256dh` y `auth`.',
      );
    }

    try {
      const saved = await this.prisma.pushSubscription.upsert({
        where: { endpoint: subscription.endpoint },
        update: {
          usuarioId: userId,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          activa: true,
        },
        create: {
          endpoint: subscription.endpoint,
          usuarioId: userId,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          activa: true,
        },
      });

      this.logger.log(`User ${userId} subscribed to push notifications`);
      // Invalidar caché para que la nueva suscripción reciba el próximo push
      this.cacheSubs = null;
      return {
        id: saved.id,
        userId: saved.usuarioId,
        endpoint: saved.endpoint,
        createdAt: saved.creadoEn,
      };
    } catch (error) {
      this.logger.error('Error subscribing user:', error);
      throw error;
    }
  }

  async getUserSubscriptions(userId: string) {
    const subscriptions = await this.prisma.pushSubscription.findMany({
      where: {
        usuarioId: userId,
        activa: true,
      },
      select: {
        id: true,
        usuarioId: true,
        endpoint: true,
        creadoEn: true,
      },
      orderBy: { creadoEn: 'desc' },
    });

    return subscriptions.map((subscription) => ({
      id: subscription.id,
      userId: subscription.usuarioId,
      endpoint: subscription.endpoint,
      createdAt: subscription.creadoEn,
    }));
  }

  async unsubscribeUser(endpoint: string, userId: string): Promise<void> {
    try {
      await this.prisma.pushSubscription.updateMany({
        where: { endpoint, usuarioId: userId },
        data: { activa: false },
      });

      this.logger.log(`Unsubscribed: ${this.huellaEndpoint(endpoint)}`);
      // El caché de 30s seguiría viendo la suscripción como activa y le
      // mandaría avisos a un dispositivo que ya se dio de baja.
      this.cacheSubs = null;
    } catch (error) {
      this.logger.error('Error unsubscribing:', error);
    }
  }
}
