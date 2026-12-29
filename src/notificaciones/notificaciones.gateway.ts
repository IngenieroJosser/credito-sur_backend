import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, forwardRef, Inject } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { RolUsuario } from '@prisma/client';
import { OnEvent } from '@nestjs/event-emitter';
import { NotificacionesService } from './notificaciones.service';
import { PrismaService } from '../prisma/prisma.service';
import { codigoDeError, mensajeDeError } from '../common/error.util';
import { getBogotaDayKey, getBogotaStartEndOfDay } from '../utils/date-utils';
import { RoutesService } from '../routes/routes.service';
import { ActividadDeConexion } from './actividad-de-conexion';

@WebSocketGateway({
  cors: {
    origin: [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'https://credito-sur-frontend.onrender.com',
      'https://creditos-del-sur.vercel.app',
    ],
    credentials: true,
  },
  transports: ['websocket', 'polling'],
})
export class NotificacionesGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  constructor(
    @Inject(forwardRef(() => NotificacionesService))
    private notificacionesService: NotificacionesService,
    private prisma: PrismaService,
    private jwtService: JwtService,
    @Inject(forwardRef(() => RoutesService))
    private routesService: RoutesService,
  ) {
    this.actividad = new ActividadDeConexion(prisma, () =>
      this.logger.warn('No se pudo registrar la última actividad de la conexión.'),
    );
  }

  private logger: Logger = new Logger('NotificacionesGateway');
  private readonly actividad: ActividadDeConexion;
  // Almacenar el mapeo de userId -> socketId(s)
  private userSockets = new Map<string, Set<string>>();

  afterInit(server: Server) {
    // El middleware de Socket.IO espera una función que no devuelva promesa.
    // La verificación del token sí es asíncrona, así que se envuelve y se
    // descarta la promesa explícitamente: el try/catch de adentro cubre todos
    // los caminos y siempre llama a `next()`, de modo que nunca queda colgada.
    server.use((client, next) => {
      void (async () => {
        try {
          const authorization = client.handshake.headers.authorization;
          const token =
            client.handshake.auth?.token ||
            (authorization?.startsWith('Bearer ')
              ? authorization.slice('Bearer '.length)
              : undefined);

          if (!token) throw new WsException('Autenticación requerida');

          const payload = await this.jwtService.verifyAsync<{
            sub?: string;
            exp?: number;
          }>(token);
          if (!payload.sub) throw new WsException('Sesión inválida');

          const usuario = await this.prisma.usuario.findUnique({
            where: { id: payload.sub },
            select: { id: true, rol: true, estado: true },
          });
          if (!usuario || usuario.estado !== 'ACTIVO') {
            throw new WsException('Sesión inválida');
          }

          client.data.user = usuario;
          client.data.expiraEn = (payload.exp ?? 0) * 1000;
          next();
        } catch {
          next(new WsException('Autenticación requerida'));
        }
      })();
    });
    this.logger.log('WebSocket Gateway Inicializado');
  }

  handleConnection(client: Socket, ..._args: unknown[]) {
    const usuarioId = client.data.user?.id;
    if (typeof usuarioId === 'string' && typeof client.data.expiraEn === 'number') {
      this.actividad.observar(client, usuarioId, client.data.expiraEn);
    }
    this.logger.log(`Cliente conectado: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Cliente desconectado: ${client.id}`);

    // Limpiar el socket de los registros de usuario
    for (const [userId, sockets] of this.userSockets.entries()) {
      if (sockets.has(client.id)) {
        sockets.delete(client.id);
        if (sockets.size === 0) {
          this.userSockets.delete(userId);
        }
        break;
      }
    }
  }

  /**
   * El frontend debe emitir esto al conectar, pasándole su ID de usuario
   */
  @SubscribeMessage('register')
  handleRegister(
    @MessageBody() data: { userId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const userId = client.data.user?.id as string | undefined;
    if (!userId || (data?.userId && data.userId !== userId)) {
      throw new WsException('Identidad de usuario inválida');
    }

    if (!this.userSockets.has(userId)) {
      this.userSockets.set(userId, new Set());
    }
    this.userSockets.get(userId)!.add(client.id);

    // Opcional: unirlo a una sala con su propio ID para emisiones directas.
    // `join` devuelve promesa con adaptadores externos (Redis); aquí no se
    // espera a propósito: el registro no depende de que la sala ya esté lista.
    void client.join(`user_${userId}`);

    this.logger.log(`Usuario ${userId} registrado con socket ${client.id}`);
    return { success: true };
  }

  /**
   * Recibir evento del cobrador al finalizar ruta y alertar a todos
   */
  @SubscribeMessage('ruta_completada_emit')
  async handleRutaCompletadaEmit(
    @MessageBody()
    data: {
      rutaNombre: string;
      cobradorNombre: string;
      recaudo: number;
      meta: number;
      efectividad: number;
      clientesFaltantes: number;
      clientesAusentes?: number;
      rutaId?: string;
      actorId?: string;
      actorRol?: string;
    },
    @ConnectedSocket() client: Socket,
  ) {
    this.logger.log(`El cobrador completó la ruta: ${data.rutaNombre}`);

    try {
      const fechaOperativa = getBogotaDayKey(new Date());
      let cierreCalculado = {
        recaudo: Number(data.recaudo || 0),
        meta: Number(data.meta || 0),
        efectividad: Number(data.efectividad || 0),
        clientesFaltantes: Number(data.clientesFaltantes || 0),
        clientesAusentes: Number(data.clientesAusentes || 0),
      };

      // 1. Registrar el cierre de ruta en BD (trazabilidad de descuadre)
      try {
        if (data.rutaId) {
          // Regla: registrar "CIERRE_RUTA" cuando el cobrador completa la ruta.
          // Si aún faltan clientes por cobrar/visitar, se registra igual el cierre para
          // indicar que el cobrador cerró su jornada.
          const cajaDeLaRuta = await this.prisma.caja.findFirst({
            where: { rutaId: data.rutaId, tipo: 'RUTA' },
          });
          if (cajaDeLaRuta) {
            const { startDate: inicioHoy, endDate: finHoy } =
              getBogotaStartEndOfDay(new Date());

            // Validar actor contra base de datos (no confiar en actorRol del frontend)
            const actor = client.data.user as {
              id: string;
              rol: RolUsuario;
            };
            const actorCierre = { id: actor.id, rol: actor.rol };

            // Validar si puede cerrar la jornada actual (verifica cierre pendiente anterior)
            try {
              await this.routesService.assertPuedeCerrarJornadaActual(
                data.rutaId,
                actorCierre,
              );
            } catch (error) {
              this.logger.warn(
                `Bloqueo de cierre por jornada pendiente: rutaId=${data.rutaId}`,
                mensajeDeError(error),
              );
              // Retornar error al frontend
              return {
                success: false,
                code: codigoDeError(error) ?? 'RUTA_ANTERIOR_PENDIENTE_CIERRE',
                message: mensajeDeError(
                  error,
                  'Existe una jornada anterior pendiente de cierre.',
                ),
              };
            }

            const yaCerroHoy = await this.prisma.transaccion.findFirst({
              where: {
                cajaId: cajaDeLaRuta.id,
                tipoReferencia: 'CIERRE_RUTA',
                fechaTransaccion: { gte: inicioHoy, lte: finHoy },
              },
              select: { id: true },
            });

            if (yaCerroHoy?.id) {
              this.logger.warn(
                `Cierre de ruta duplicado ignorado: rutaId=${data.rutaId} cajaId=${cajaDeLaRuta.id} transaccionId=${yaCerroHoy.id}`,
              );
              return {
                success: false,
                code: 'CIERRE_DUPLICADO',
                message: 'La ruta ya fue cerrada hoy.',
              };
            }

            const detalleDia = await this.routesService.getDailyVisits(
              data.rutaId,
              fechaOperativa,
              actorCierre,
            );
            const resumen = detalleDia?.resumen || {};
            const visitas = Array.isArray(detalleDia?.visitas)
              ? detalleDia.visitas
              : [];
            const recaudoBackend = Number(
              resumen.recaudoOperativo || resumen.recaudo || 0,
            );
            const metaBackend = Number(resumen.meta || 0);
            const efectividadBackend =
              metaBackend > 0
                ? Math.round((recaudoBackend / metaBackend) * 1000) / 10
                : Number(resumen.efectividad || 0);
            // Se lee `estadoVisita`, no `estadoGestion`.
            //
            // `estadoGestion` NO existe en una visita: se escribe en los creditos
            // de dentro, y `getDailyVisits` devuelve las visitas tal cual. Con el
            // nombre viejo, `String(undefined || '')` daba siempre '', asi que el
            // conteo de AUSENTES salia siempre en 0 y el de faltantes contaba
            // tambien a los ausentes, los reprogramados y los que ya habian
            // pagado, porque sus tres condiciones de estado eran constantes.
            //
            // `estadoVisita` es el campo que si se rellena, desde el
            // RegistroVisita del dia, y sus valores —'ausente', 'reprogramado',
            // 'pagado'— encajan uno a uno con los tres `includes` de aqui abajo.
            // Es el mismo campo que usa `shouldExcludeVisitaFromOperationalMeta`
            // en el frontend para lo mismo.
            const clientesAusentesBackend = visitas.filter((v) =>
              String(v.estadoVisita || '')
                .toUpperCase()
                .includes('AUSENTE'),
            ).length;
            const clientesFaltantesBackend = visitas.filter((v) => {
              const estado = String(v.estadoVisita || '').toUpperCase();
              const recaudoVisita = Number(v.recaudadoDelDia || 0);
              return (
                recaudoVisita <= 0 &&
                !estado.includes('PAGO') &&
                !estado.includes('AUSENTE') &&
                !estado.includes('REPROGRAM')
              );
            }).length;

            cierreCalculado = {
              recaudo: recaudoBackend,
              meta: metaBackend,
              efectividad: efectividadBackend,
              clientesFaltantes: clientesFaltantesBackend,
              clientesAusentes: clientesAusentesBackend,
            };

            const saldoAlCierre = Number(cajaDeLaRuta.saldoActual || 0);
            const deudaPorFaltantes = 0;
            const deudaTotal = Math.max(deudaPorFaltantes + saldoAlCierre, 0);
            const hayDescuadre = deudaTotal > 0;

            // Codificamos los datos en referenciaId agregando SD
            const referenciaId = `RC:${cierreCalculado.recaudo}|MT:${cierreCalculado.meta}|EF:${cierreCalculado.efectividad}|CF:${cierreCalculado.clientesFaltantes}|CO:${data.cobradorNombre}|SD:${saldoAlCierre}`;

            const cierreTransaccion = await this.prisma.transaccion.create({
              data: {
                numeroTransaccion: `CR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                cajaId: cajaDeLaRuta.id,
                tipo: 'TRANSFERENCIA',
                monto: 0,
                descripcion: hayDescuadre
                  ? `Cierre de ruta con descuadre: $${deudaTotal.toLocaleString('es-CO')} pendientes (saldo en caja: $${saldoAlCierre.toLocaleString('es-CO')}, faltantes: $${deudaPorFaltantes.toLocaleString('es-CO')}). Recaudó: $${cierreCalculado.recaudo.toLocaleString('es-CO')}.`
                  : `Cierre de ruta exitoso: sin saldo pendiente. Recaudó $${cierreCalculado.recaudo.toLocaleString('es-CO')} (${cierreCalculado.efectividad}% META).`,
                tipoReferencia: 'CIERRE_RUTA',
                referenciaId,
                creadoPorId: actorCierre.id,
              },
            });

            await this.prisma.rutaJornada.upsert({
              where: {
                rutaId_fechaOperativa: {
                  rutaId: data.rutaId,
                  fechaOperativa,
                },
              },
              create: {
                rutaId: data.rutaId,
                cajaId: cajaDeLaRuta.id,
                fechaOperativa,
                estado: 'CERRADA',
                cierreTransaccionId: cierreTransaccion.id,
                activadaEn: new Date(),
                cerradaEn: new Date(),
              },
              update: {
                estado: 'CERRADA',
                cierreTransaccionId: cierreTransaccion.id,
                cerradaEn: new Date(),
              },
            });

            // Regla de negocio: si hay descuadre (dinero retenido o clientes faltantes), se registra la deuda formal.
            if (hayDescuadre) {
              const deuda = deudaTotal;
              const refDeuda = `DD:${deuda}|SD:${saldoAlCierre}|FD:${deudaPorFaltantes}|${referenciaId}`;
              await this.prisma.transaccion.create({
                data: {
                  numeroTransaccion: `DC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                  cajaId: cajaDeLaRuta.id,
                  tipo: 'EGRESO',
                  monto: deuda,
                  descripcion: `Deuda del cobrador por cierre de ruta: $${deuda.toLocaleString('es-CO')} (saldo en caja: $${saldoAlCierre.toLocaleString('es-CO')}, faltantes: $${deudaPorFaltantes.toLocaleString('es-CO')})`,
                  tipoReferencia: 'DEUDA_COBRADOR',
                  referenciaId: refDeuda,
                  creadoPorId: actorCierre.id,
                },
              });
            }
            this.logger.log(
              `Cierre de ruta registrado en caja ${cajaDeLaRuta.id} — descuadre: ${hayDescuadre}`,
            );

            await this.prisma.registroAuditoria.create({
              data: {
                usuarioId: actorCierre.id,
                rolUsuario: actorCierre.rol,
                accion: 'JORNADA_CERRADA',
                entidad: 'RutaJornada',
                entidadId: data.rutaId,
                valoresNuevos: {
                  rutaId: data.rutaId,
                  rutaNombre: data.rutaNombre,
                  cobradorNombre: data.cobradorNombre,
                  fechaOperativa,
                  estado: 'CERRADA',
                  transaccionCierreId: cierreTransaccion.id,
                  recaudo: cierreCalculado.recaudo,
                  meta: cierreCalculado.meta,
                  efectividad: cierreCalculado.efectividad,
                  clientesFaltantes: cierreCalculado.clientesFaltantes,
                  clientesAusentes: cierreCalculado.clientesAusentes,
                  saldoCaja: saldoAlCierre,
                  deudaCobrador: hayDescuadre ? deudaTotal : 0,
                },
              },
            });
          }
        }
      } catch (err) {
        this.logger.error('Error registrando cierre de ruta en BD:', err);
        return {
          success: false,
          code: 'ERROR_REGISTRO_CIERRE',
          message: 'Error al registrar el cierre de ruta en base de datos.',
        };
      }

      // 2. Alerta al Coordinador/Supervisor (Sistematizado + Push)
      await this.notificacionesService.notifyApprovers({
        titulo: 'Cierre de Ruta Completo',
        mensaje: `Cobrador: ${data.cobradorNombre} cerró la ruta ${data.rutaNombre}. Recaudo Final: $${cierreCalculado.recaudo.toLocaleString('es-CO')} (${cierreCalculado.efectividad}% META). ${cierreCalculado.clientesFaltantes > 0 ? 'Faltaron ' + cierreCalculado.clientesFaltantes + ' clientes' : 'Todos visitados'}.`,
        tipo: 'SISTEMA',
        entidad: 'Ruta',
        entidadId: data.rutaId,
        metadata: {
          tipoEvento: 'CIERRE_RUTA',
          rutaId: data.rutaId || null,
          rutaNombre: data.rutaNombre,
          cobradorNombre: data.cobradorNombre,
          fechaOperativa,
          recaudoFinal: cierreCalculado.recaudo,
          meta: cierreCalculado.meta,
          efectividad: cierreCalculado.efectividad,
          clientesFaltantes: cierreCalculado.clientesFaltantes,
          clientesAusentes: cierreCalculado.clientesAusentes,
        },
      });

      // Retornar éxito al frontend
      return {
        success: true,
        message: 'Ruta cerrada correctamente.',
      };
    } catch (error) {
      this.logger.error('Error en handleRutaCompletadaEmit:', error);
      return {
        success: false,
        code: codigoDeError(error) ?? 'ERROR_CIERRE_RUTA',
        message: mensajeDeError(error, 'No se pudo cerrar la ruta.'),
      };
    }
  }

  /**
   * Emisión defensiva.
   *
   * `server` solo existe cuando Nest levantó el servidor de websockets. En un
   * contexto sin HTTP —un script, una migración, una prueba— no está, y hasta
   * ahora eso reventaba a quien avisara: rechazar una aprobación devolvía la
   * plata a caja, guardaba el asiento de reversa, y después moría al emitir el
   * evento. El usuario veía un error sobre una operación que sí se había hecho.
   *
   * Avisar es un efecto secundario. Si falla, se anota y se sigue: nunca puede
   * tumbar la operación que ya movió dinero.
   */
  private emitir(evento: string, payload: unknown) {
    try {
      if (!this.server) {
        this.logger.warn(`Sin servidor de websockets: no se emitió ${evento}`);
        return;
      }
      this.server.emit(evento, payload);
    } catch (error) {
      this.logger.warn(`No se pudo emitir ${evento}: ${error}`);
    }
  }

  /** Igual que `emitir`, pero a la sala de un usuario. */
  private emitirA(sala: string, evento: string, payload: unknown) {
    try {
      if (!this.server) {
        this.logger.warn(`Sin servidor de websockets: no se emitió ${evento}`);
        return;
      }
      this.server.to(sala).emit(evento, payload);
    } catch (error) {
      this.logger.warn(`No se pudo emitir ${evento}: ${error}`);
    }
  }

  /**
   * Enviar notificación a un usuario específico
   */
  /**
   * El tipo declara SOLO lo que este metodo lee. El resto del objeto viaja al
   * cliente sin que el gateway tenga que saber que trae, y por eso no se declara:
   * escribir aqui la forma completa de la notificacion seria una segunda copia de
   * algo que vive en el servicio y que se quedaria atras.
   */
  enviarNotificacionAUsuario(
    userId: string,
    notificacion: { titulo?: string | null },
  ) {
    this.logger.log(
      `Emitiendo notificación a user_${userId}: ${notificacion.titulo}`,
    );
    // Emitimos a la sala específica del usuario
    this.emitirA(`user_${userId}`, 'nueva_notificacion', notificacion);
  }

  /**
   * Enviar evento estructurado a un usuario para indicar que la cuenta de notificaciones no leidas cambió
   */
  notificarActualizacion(userId: string) {
    this.emitirA(`user_${userId}`, 'notificaciones_actualizadas', {
      timestamp: new Date(),
    });
  }

  /**
   * Enviar a todos los usuarios
   */
  enviarNotificacionATodos(notificacion: unknown) {
    this.emitir('nueva_notificacion_global', notificacion);
  }

  broadcastUsuariosActualizados(payload?: unknown) {
    this.logger.log('Emitiendo evento usuarios_actualizados');
    this.emitir('usuarios_actualizados', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastClientesActualizados(payload?: unknown) {
    this.logger.log('Emitiendo evento clientes_actualizados');
    this.emitir('clientes_actualizados', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastAprobacionesActualizadas(payload?: unknown) {
    this.logger.log('Emitiendo evento aprobaciones_actualizadas');
    this.emitir('aprobaciones_actualizadas', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastPrestamosActualizados(payload?: unknown) {
    this.logger.log('Emitiendo evento prestamos_actualizados');
    this.emitir('prestamos_actualizados', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastPagosActualizados(payload?: unknown) {
    this.logger.log('Emitiendo evento pagos_actualizados');
    this.emitir('pagos_actualizados', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastRutasActualizadas(payload?: unknown) {
    this.logger.log('Emitiendo evento rutas_actualizadas');
    this.emitir('rutas_actualizadas', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastJornadasActualizadas(payload?: unknown) {
    this.logger.log('Emitiendo evento jornadas_actualizadas');
    this.emitir('jornadas_actualizadas', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastDashboardsActualizados(payload?: unknown) {
    this.logger.log('Emitiendo evento dashboards_actualizados');
    this.emitir('dashboards_actualizados', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  broadcastInventarioActualizado(payload?: unknown) {
    this.logger.log('Emitiendo evento inventario_actualizado');
    this.emitir('inventario_actualizado', {
      timestamp: new Date(),
      ...(payload || {}),
    });
  }

  /**
   * Listener universal: cada vez que PrismaService crea una Aprobacion
   * (sin importar el endpoint que la origine), se emite automáticamente
   * el evento WebSocket a todos los clientes conectados.
   * Esto actualiza el badge de revisiones pendientes en el sidebar en tiempo real.
   */
  @OnEvent('aprobacion.created')
  @OnEvent('aprobacion.updated')
  handleAprobacionChanged(payload?: { data?: unknown }) {
    this.logger.log(
      'Aprobacion creada/actualizada → broadcastAprobacionesActualizadas (via EventEmitter)',
    );
    this.broadcastAprobacionesActualizadas(payload?.data || {});
  }

  @OnEvent('database.write.success')
  handleArchivedDatabaseWrite(payload?: {
    /**
     * El nombre del modelo de Prisma que cambio. Es texto: quien emite el evento
     * lo arma con `payload?.model || event.aggregateType`, y `aggregateType` es
     * string. Declararlo `unknown` obligaba a un String() que eslint marca con
     * razon, porque sobre un objeto daria "[object Object]".
     */
    model?: string;
    data?: unknown;
  }) {
    const model = String(payload?.model || '');
    if (model !== 'RegistroAuditoria' && model !== 'ArchivadoOculto') return;

    this.logger.log(
      `Cambio en ${model} -> broadcastDashboardsActualizados para archivados/auditoria`,
    );
    this.broadcastDashboardsActualizados({
      action: 'archived_audit_updated',
      model,
      data: payload?.data,
    });
  }
}
