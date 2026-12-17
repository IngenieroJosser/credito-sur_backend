import { Injectable, Logger, forwardRef, Inject } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, RolUsuario } from '@prisma/client';
import { objetoDeJson } from '../common/json.util';
import { NotificacionesGateway } from './notificaciones.gateway';
import { PushService } from '../push/push.service';

/**
 * Lo que el armador de datos de notificacion lee de un prestamo.
 *
 * Es una forma estructural, no el tipo de Prisma: asi vale con cualquier consulta que
 * traiga estos campos, sin pedir el `include` exacto. Los montos se aceptan como
 * `Decimal | number` porque todos entran por `Number(...)` unas lineas mas abajo; no se
 * convierten aqui para no mover el comportamiento.
 */
interface PrestamoParaNotificacion {
  id: string;
  numeroPrestamo: string;
  clienteId: string;
  cliente?: {
    nombres?: string | null;
    apellidos?: string | null;
    dni?: string | null;
    telefono?: string | null;
  } | null;
  producto?: { nombre?: string | null } | null;
  tipoPrestamo?: string | null;
  monto?: Prisma.Decimal | number | null;
  cuotaInicial?: Prisma.Decimal | number | null;
  interesTotal?: Prisma.Decimal | number | null;
  tasaInteres?: Prisma.Decimal | number | null;
  cantidadCuotas?: number | null;
  plazoMeses?: number | null;
  frecuenciaPago?: string | null;
  fechaInicio?: Date | null;
  fechaFin?: Date | null;
  notas?: string | null;
  garantia?: string | null;
}

/**
 * Los campos que se leen de `datosSolicitud`, el JSON de la aprobacion. Van permisivos a
 * proposito: vienen de un blob y se usan como respaldo de los del prestamo.
 */
interface DatosSolicitudParaNotificacion {
  monto?: string | number | null;
  cuotaInicial?: string | number | null;
  cuotas?: string | number | null;
  cantidadCuotas?: string | number | null;
  plazoMeses?: string | number | null;
  frecuenciaPago?: string | null;
  articulo?: string | null;
  notas?: string | null;
  garantia?: string | null;
}

/**
 * Lo que el enriquecedor de la UI lee de una notificacion. Los seis campos salieron de
 * recolectar todos los accesos `notif.x` del metodo; los dos ultimos los destapo tsc al
 * poner el tipo.
 */
interface MetadataNotificacion {
  nivel?: string;
  tipoEvento?: string;
  pagoId?: string;
  rutaId?: string;
  fechaOperativaRuta?: string;
  /** El resto del blob pasa de largo. */
  [clave: string]: unknown;
}

interface NotificacionParaUi {
  entidadId?: string | null;
  titulo?: string | null;
  mensaje?: string | null;
  metadata?: Prisma.JsonValue;
  detalles?: Prisma.JsonValue;
  entidad?: string | null;
}

/**
 * La aprobacion que se adjunta a una notificacion, derivada de su propia consulta.
 *
 * El `select` va en este objeto y la consulta lo usa con spread, asi que el tipo y la
 * consulta no pueden separarse: quitar un campo del `select` rompe el codigo que lo lee.
 * Antes el destino era `let aprobacionReal: any = null`.
 */
const SELECT_APROBACION_NOTIFICACION =
  Prisma.validator<Prisma.AprobacionDefaultArgs>()({
    select: {
      estado: true,
      tipoAprobacion: true,
      datosSolicitud: true,
      comentarios: true,
      referenciaId: true,
      tablaReferencia: true,
      solicitadoPor: { select: { nombres: true, apellidos: true } },
      aprobadoPor: { select: { nombres: true, apellidos: true } },
    },
  });

type AprobacionParaNotificacion = Prisma.AprobacionGetPayload<
  typeof SELECT_APROBACION_NOTIFICACION
>;

@Injectable()
export class NotificacionesService {
  private readonly logger = new Logger(NotificacionesService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => NotificacionesGateway))
    private notificacionesGateway: NotificacionesGateway,
    private pushService: PushService,
  ) {}

  /**
   * Acepta la ausencia y la deja pasar tal cual: el titulo y el mensaje son opcionales, y
   * antes esta funcion devolvia el valor nulo aunque su tipo dijera `string`. Se conserva
   * ese comportamiento y se corrige el tipo, no al contrario.
   */
  private cleanNotificationText<T extends string | null | undefined>(
    txt: T,
  ): T | string {
    if (!txt) return txt;
    return txt
      .replace(/préstamo por artículo/gi, 'crédito por un artículo')
      .replace(/préstamo de artículo/gi, 'crédito por un artículo')
      .replace(/préstamo por un artículo/gi, 'crédito por un artículo')
      .replace(
        /solicitado un préstamo por artículo/gi,
        'solicitado un crédito por un artículo',
      )
      .replace(/préstamo en efectivo/gi, 'préstamo');
  }

  private buildPrestamoDatosExtra(
    p: PrestamoParaNotificacion,
    datos: DatosSolicitudParaNotificacion = {},
  ) {
    const interesTotal = Number(p?.interesTotal || 0);
    const tasaInteres = Number(p?.tasaInteres || 0);
    const cuotaInicial = Number(p?.cuotaInicial || datos?.cuotaInicial || 0);
    const monto = Number(p?.monto || datos?.monto || 0);
    const cantidadCuotas = Number(
      p?.cantidadCuotas || datos?.cuotas || datos?.cantidadCuotas || 0,
    );

    return {
      prestamoId: p.id,
      numeroPrestamo: p.numeroPrestamo,

      clienteId: p.clienteId,
      cliente:
        `${p.cliente?.nombres || ''} ${p.cliente?.apellidos || ''}`.trim(),
      nombreCliente:
        `${p.cliente?.nombres || ''} ${p.cliente?.apellidos || ''}`.trim(),
      clienteNombre:
        `${p.cliente?.nombres || ''} ${p.cliente?.apellidos || ''}`.trim(),
      cedula: String(p.cliente?.dni || ''),
      dni: String(p.cliente?.dni || ''),
      telefono: String(p.cliente?.telefono || ''),

      tipoPrestamo: p.tipoPrestamo,
      tipo: p.tipoPrestamo,

      monto,
      capitalSolicitado: monto,
      valorArticulo:
        String(p.tipoPrestamo || '').toUpperCase() === 'ARTICULO'
          ? monto + cuotaInicial
          : monto,

      cuotaInicial,
      cuotas: cantidadCuotas,
      cantidadCuotas,
      numCuotas: cantidadCuotas,

      plazoMeses: Number(p.plazoMeses || datos?.plazoMeses || 1),
      frecuenciaPago: p.frecuenciaPago || datos?.frecuenciaPago || 'DIARIO',

      tasaInteres,
      porcentaje: tasaInteres,
      interesTotal,
      montoTotal: monto + interesTotal,
      totalAPagar: monto + interesTotal,
      totalPagar: monto + interesTotal,

      fechaInicio: p.fechaInicio,
      fechaFin: p.fechaFin,

      articulo: p.producto?.nombre || datos?.articulo || '',
      notas: p.notas || datos?.notas || '',
      garantia: p.garantia || datos?.garantia || '',
    };
  }

  private async enrichNotificationForUi(notif: NotificacionParaUi) {
    const rawMeta = notif.metadata;
    const meta =
      typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta || {};

    // El tipo se DERIVA de lo que se le asigna, en vez de `any`: es la notificacion mas
    // los campos que este metodo agrega al enriquecerla.
    let enrichedNotif: NotificacionParaUi & Record<string, unknown> = {
      ...notif,
      titulo: this.cleanNotificationText(notif.titulo),
      mensaje: this.cleanNotificationText(notif.mensaje),
    };

    try {
      let datosExtra = {};
      // Declarado, no inferido: `let x = null` sin anotacion es un `any` EVOLUTIVO que
      // `noImplicitAny` no marca. El tipo se DERIVA del `select` de la consulta de abajo
      // —que usa este mismo objeto— asi que los dos no pueden separarse.
      let aprobacionReal: AprobacionParaNotificacion | null = null;

      // 1. Intentar buscar como Aprobación (solo si tiene entidadId)
      if (notif.entidadId) {
        const aprobacion = await this.prisma.aprobacion.findUnique({
          where: { id: notif.entidadId },
          ...SELECT_APROBACION_NOTIFICACION,
        });

        if (aprobacion) {
          aprobacionReal = aprobacion;
          const rawDatos = aprobacion.datosSolicitud;
          const datos =
            typeof rawDatos === 'string'
              ? JSON.parse(rawDatos)
              : rawDatos || {};

          // Si la aprobación apunta a un préstamo, cargar datos reales
          if (
            aprobacion.referenciaId &&
            (aprobacion.tablaReferencia === 'Prestamo' ||
              aprobacion.tipoAprobacion === 'NUEVO_PRESTAMO')
          ) {
            const p = await this.prisma.prestamo.findUnique({
              where: { id: aprobacion.referenciaId },
              include: {
                cliente: true,
                producto: {
                  select: {
                    nombre: true,
                    precios: true,
                  },
                },
              },
            });
            if (p) {
              datosExtra = {
                ...this.buildPrestamoDatosExtra(p, datos),
                planesArticulo: Array.isArray(p.producto?.precios)
                  ? p.producto?.precios
                      .filter((pr) => pr.activo && pr.meses > 0)
                      .map((pr) => ({
                        meses: pr.meses,
                        precioTotal: Number(pr.precio),
                      }))
                  : undefined,
              };
            }
          }

          const nombreSolicitante = aprobacion.solicitadoPor
            ? `${aprobacion.solicitadoPor.nombres} ${aprobacion.solicitadoPor.apellidos}`.trim()
            : undefined;
          const nombreRevisor = aprobacion.aprobadoPor
            ? `${aprobacion.aprobadoPor.nombres} ${aprobacion.aprobadoPor.apellidos}`.trim()
            : undefined;
          const descOriginal =
            datos.descripcion || datos.motivo || datos.razon || undefined;

          const enrichedMetadata = {
            ...meta,
            ...datos,
            ...datosExtra,
            tipoAprobacion: meta.tipoAprobacion || aprobacion.tipoAprobacion,
            estadoAprobacion: aprobacion.estado,
            solicitadoPor: meta.solicitadoPor || nombreSolicitante,
            revisadoPor: nombreRevisor,
            motivoRechazo: aprobacion.comentarios,
            descSolicitud: descOriginal,
          };

          enrichedNotif = {
            ...enrichedNotif,
            metadata: enrichedMetadata,
            detalles: {
              ...objetoDeJson(notif.detalles),
              ...datos,
              ...datosExtra,
            },
            datosSolicitud: {
              ...datos,
              ...datosExtra,
            },
            aprobacion: aprobacionReal
              ? {
                  ...aprobacionReal,
                  datosSolicitud: {
                    ...datos,
                    ...datosExtra,
                  },
                }
              : undefined,
          };
        }
      }

      // Fallback explícito para préstamo (funciona incluso sin entidadId)
      const prestamoIdFromMeta =
        meta?.prestamoId || meta?.idPrestamo || meta?.referenciaId || null;

      const possiblePrestamoId =
        aprobacionReal?.referenciaId ||
        prestamoIdFromMeta ||
        (String(notif.entidad || '').toUpperCase() === 'PRESTAMO'
          ? notif.entidadId
          : null);

      if (possiblePrestamoId && !aprobacionReal) {
        const p = await this.prisma.prestamo.findUnique({
          where: { id: possiblePrestamoId },
          include: {
            cliente: true,
            producto: {
              select: {
                nombre: true,
                precios: true,
              },
            },
          },
        });

        if (p) {
          datosExtra = {
            ...datosExtra,
            ...this.buildPrestamoDatosExtra(p, meta),
            planesArticulo: Array.isArray(p.producto?.precios)
              ? p.producto?.precios
                  .filter((pr) => pr.activo && pr.meses > 0)
                  .map((pr) => ({
                    meses: pr.meses,
                    precioTotal: Number(pr.precio),
                  }))
              : undefined,
          };

          enrichedNotif = {
            ...enrichedNotif,
            metadata: {
              ...meta,
              ...datosExtra,
            },
            detalles: {
              ...(typeof enrichedNotif.detalles === 'object'
                ? enrichedNotif.detalles
                : {}),
              ...datosExtra,
            },
            datosSolicitud: {
              ...datosExtra,
            },
            aprobacion: undefined,
          };
        }
      }
    } catch (error) {
      this.logger.error('Error in notification enrichment:', error);
    }

    // Aplicamos la limpieza de texto al final para asegurarnos de que el texto enriquecido
    // o el original queden estandarizados.
    return {
      ...enrichedNotif,
      titulo: this.cleanNotificationText(enrichedNotif.titulo),
      mensaje: this.cleanNotificationText(enrichedNotif.mensaje),
    };
  }

  /**
   * Crea una notificación persistente y la emite en tiempo real a través de WebSockets y Push.
   */
  async create(data: {
    usuarioId: string;
    titulo: string;
    mensaje: string;
    tipo?: string;
    entidad?: string;
    entidadId?: string;
    metadata?: Prisma.InputJsonValue;
  }) {
    try {
      const cleanTitulo = this.cleanNotificationText(data.titulo);
      const cleanMensaje = this.cleanNotificationText(data.mensaje);

      const map: Record<string, string> = {
        INFO: 'INFORMATIVO',
        WARNING: 'ADVERTENCIA',
        CRITICAL: 'CRITICO',
      };
      const incoming = (data.tipo || '').toUpperCase();
      const isSeverity = incoming in map;
      const tipoFinal = isSeverity ? 'SISTEMA' : data.tipo || 'SISTEMA';
      // `InputJsonValue` admite primitivos y arreglos, y de esos no se puede esparcir:
      // se comprueba que sea un objeto antes. Antes el tipo era `any` y no se veia.
      // `objetoDeJson` (de `common/json.util`) devuelve el objeto o `{}`: ni
      // `InputJsonValue` ni `JsonValue` se pueden esparcir, porque admiten tambien
      // primitivos y arreglos. Con `any` ese caso no se veia.
      const metadataBase = objetoDeJson(data.metadata) as MetadataNotificacion;
      const metadataFinal: MetadataNotificacion = {
        ...metadataBase,
        nivel: isSeverity ? map[incoming] : undefined,
      };
      const notificacion = await this.prisma.notificacion.create({
        data: {
          usuarioId: data.usuarioId,
          titulo: cleanTitulo,
          mensaje: cleanMensaje,
          tipo: tipoFinal,
          entidad: data.entidad,
          entidadId: data.entidadId,
          metadata: metadataFinal,
        },
      });

      // Enriquecer la notificación antes de emitirla por socket
      const notificacionEnriquecida =
        await this.enrichNotificationForUi(notificacion);

      // Emitir evento en tiempo real (WebSockets) con notificación enriquecida
      this.notificacionesGateway.enviarNotificacionAUsuario(
        data.usuarioId,
        notificacionEnriquecida,
      );
      this.notificacionesGateway.notificarActualizacion(data.usuarioId);

      // Enviar notificación Push (PWA)
      this.pushService
        .sendPushNotification({
          userId: data.usuarioId,
          title: cleanTitulo,
          body: cleanMensaje,
          data: {
            tipo: tipoFinal,
            entidadId: data.entidadId,
            entidad: data.entidad,
            tipoEvento: metadataFinal?.tipoEvento,
            pagoId: metadataFinal?.pagoId,
            rutaId: metadataFinal?.rutaId,
            fechaOperativaRuta: metadataFinal?.fechaOperativaRuta,
            link: notificacion.id ? `/notificaciones` : undefined, // Ajustar según necesidad
          },
        })
        .catch((err) => this.logger.error('Error enviando push:', err));

      return notificacionEnriquecida;
    } catch (error) {
      this.logger.error(
        `Error creando notificación para el usuario ${data.usuarioId}:`,
        error,
      );
      // No lanzamos error para no interrumpir el flujo principal del negocio (ej. si falla el socket)
    }
  }

  async createDeduped(data: {
    usuarioId: string;
    titulo: string;
    mensaje: string;
    tipo?: string;
    entidad?: string;
    entidadId?: string;
    metadata?: Prisma.InputJsonValue;
    dedupeKey: string;
  }) {
    const dedupeKey = String(data.dedupeKey || '').trim();
    if (!dedupeKey) return this.create(data);

    const existing = await this.prisma.notificacion.findFirst({
      where: {
        usuarioId: data.usuarioId,
        archivar: false,
        metadata: {
          path: ['dedupeKey'],
          equals: dedupeKey,
        },
      },
      orderBy: { creadoEn: 'desc' },
    });

    if (existing?.id) {
      const existingMeta =
        typeof existing.metadata === 'string'
          ? JSON.parse(existing.metadata)
          : existing.metadata || {};

      const incomingMeta = {
        ...objetoDeJson(data.metadata),
        dedupeKey,
      };

      const mergedMetadata = {
        ...existingMeta,
        ...incomingMeta,
      };

      const cleanTitulo = this.cleanNotificationText(data.titulo);
      const cleanMensaje = this.cleanNotificationText(data.mensaje);

      const shouldUpdate =
        JSON.stringify(existingMeta) !== JSON.stringify(mergedMetadata) ||
        this.cleanNotificationText(existing.titulo) !== cleanTitulo ||
        this.cleanNotificationText(existing.mensaje) !== cleanMensaje;

      if (shouldUpdate) {
        const updated = await this.prisma.notificacion.update({
          where: { id: existing.id },
          data: {
            titulo: cleanTitulo,
            mensaje: cleanMensaje,
            tipo: data.tipo || existing.tipo,
            entidad: data.entidad || existing.entidad,
            entidadId: data.entidadId || existing.entidadId,
            metadata: mergedMetadata,
          },
        });

        const notificacionEnriquecida =
          await this.enrichNotificationForUi(updated);

        this.notificacionesGateway.enviarNotificacionAUsuario(
          data.usuarioId,
          notificacionEnriquecida,
        );
        this.notificacionesGateway.notificarActualizacion(data.usuarioId);

        return notificacionEnriquecida;
      }

      return this.enrichNotificationForUi(existing);
    }

    return this.create({
      ...data,
      metadata: {
        ...objetoDeJson(data.metadata),
        dedupeKey,
      },
    });
  }

  async notifyRolesDeduped(data: {
    roles: RolUsuario[];
    titulo: string;
    mensaje: string;
    tipo?: string;
    entidad?: string;
    entidadId?: string;
    metadata?: Prisma.InputJsonValue;
    dedupeKey: string;
  }) {
    try {
      const roles = Array.from(new Set(data.roles || []));
      if (roles.length === 0) return;

      const usuarios = await this.prisma.usuario.findMany({
        where: {
          rol: { in: roles },
          estado: 'ACTIVO',
        },
        select: { id: true },
      });

      await Promise.all(
        usuarios.map((user) =>
          this.createDeduped({
            usuarioId: user.id,
            titulo: data.titulo,
            mensaje: data.mensaje,
            tipo: data.tipo,
            entidad: data.entidad,
            entidadId: data.entidadId,
            metadata: data.metadata,
            dedupeKey: `${data.dedupeKey}:${user.id}`,
          }),
        ),
      );
    } catch (error) {
      this.logger.error('Error notifying roles with dedupe:', error);
    }
  }

  /**
   * Notifica a todos los coordinadores activos del sistema.
   */
  async notifyCoordinator(data: {
    titulo: string;
    mensaje: string;
    tipo?: string;
    entidad?: string;
    entidadId?: string;
    metadata?: Prisma.InputJsonValue;
  }) {
    try {
      // 1. Buscar todos los coordinadores
      const coordinadores = await this.prisma.usuario.findMany({
        where: {
          rol: RolUsuario.COORDINADOR,
          estado: 'ACTIVO',
        },
      });

      this.logger.log(
        `Notificando a ${coordinadores.length} coordinadores: ${data.titulo}`,
      );

      // 2. Crear notificación para cada uno (esto dispara sockets y push automáticamente en this.create)
      await Promise.all(
        coordinadores.map((coord) =>
          this.create({
            usuarioId: coord.id,
            ...data,
          }),
        ),
      );
    } catch (error) {
      this.logger.error('Error notifying coordinators:', error);
    }
  }

  async notifyApprovers(data: {
    titulo: string;
    mensaje: string;
    tipo?: string;
    entidad?: string;
    entidadId?: string;
    metadata?: Prisma.InputJsonValue;
  }) {
    try {
      // Procesamiento por lotes: sin límite hard que descarte destinatarios.
      // Con take:50 y >50 aprobadores activos, los restantes nunca recibían
      // la notificación. Ahora se procesan todos en lotes de 50 para no
      // saturar el event loop con N creates simultáneos.
      const LOTE = 50;
      let cursor: string | undefined;
      let totalNotificados = 0;

      while (true) {
        const lote = await this.prisma.usuario.findMany({
          where: {
            rol: {
              in: [
                RolUsuario.SUPER_ADMINISTRADOR,
                RolUsuario.ADMIN,
                RolUsuario.COORDINADOR,
                RolUsuario.SUPERVISOR,
              ],
            },
            estado: 'ACTIVO',
          },
          take: LOTE,
          ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
          orderBy: { id: 'asc' },
          select: { id: true },
        });

        if (!lote.length) break;
        cursor = lote[lote.length - 1].id;

        await Promise.all(
          lote.map((user) =>
            this.create({
              usuarioId: user.id,
              ...data,
            }),
          ),
        );
        totalNotificados += lote.length;
        if (lote.length < LOTE) break;
      }

      this.logger.log(
        `Notified ${totalNotificados} approvers: ${data.titulo}`,
      );
    } catch (error) {
      this.logger.error('Error notifying approvers:', error);
    }
  }

  async findAll(userId: string) {
    const [notificaciones, alertasActivas, notifsAlertasActivas] =
      await Promise.all([
        this.prisma.notificacion.findMany({
          where: { usuarioId: userId, archivar: false },
          orderBy: { creadoEn: 'desc' },
          take: 50,
        }),
        // Los ids de las alertas "cliente no ubicado" que siguen ACTIVA: su
        // notificacion se fija arriba de la lista mientras el caso siga abierto,
        // aunque lleguen notificaciones mas nuevas.
        this.prisma.alertaCliente.findMany({
          where: { estado: 'ACTIVA' },
          select: { id: true },
        }),
        // Aparte del `take: 50`: una alerta activa vieja no puede quedar fuera
        // del listado solo porque haya notificaciones mas nuevas.
        this.prisma.notificacion.findMany({
          where: {
            usuarioId: userId,
            archivar: false,
            tipo: 'ALERTA_CLIENTE_NO_UBICADO',
          },
          orderBy: { creadoEn: 'desc' },
        }),
      ]);
    const idsAlertasActivas = new Set(alertasActivas.map((a) => a.id));
    const idsYaEnPagina = new Set(notificaciones.map((n) => n.id));

    // Une la pagina normal con las notificaciones de alerta activa que hayan
    // quedado fuera del `take: 50`, sin duplicar.
    const filas = [
      ...notificaciones,
      ...notifsAlertasActivas.filter(
        (n) =>
          n.entidadId &&
          idsAlertasActivas.has(n.entidadId) &&
          !idsYaEnPagina.has(n.id),
      ),
    ];

    // La particion va sobre las filas CRUDAS (que si tienen `tipo` y
    // `entidadId`): `enrichNotificationForUi` devuelve un tipo mas estrecho.
    const esAlertaActiva = (n: (typeof filas)[number]) =>
      n.tipo === 'ALERTA_CLIENTE_NO_UBICADO' &&
      !!n.entidadId &&
      idsAlertasActivas.has(n.entidadId);

    const ordenadas = [
      ...filas.filter(esAlertaActiva),
      ...filas.filter((n) => !esAlertaActiva(n)),
    ];

    // Enriquecer notificaciones usando la función reutilizable
    return Promise.all(
      ordenadas.map((notif) => this.enrichNotificationForUi(notif)),
    );
  }

  async markAsRead(id: string, usuarioId?: string) {
    // updateMany con el dueño en el where: si la notificación no es del
    // usuario, no cambia nada (count 0) en vez de marcar la de otro.
    const res = await this.prisma.notificacion.updateMany({
      where: { id, ...(usuarioId ? { usuarioId } : {}) },
      data: { leida: true },
    });
    return { actualizadas: res.count };
  }
}
