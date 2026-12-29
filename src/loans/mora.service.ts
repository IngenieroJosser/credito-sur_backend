import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { mensajeDeError } from '../common/error.util';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { PushService } from '../push/push.service';
import { MetricasService } from '../common/metricas.service';
import { aplicarCambioNivelRiesgo } from './mora-nivel-riesgo';
import { notificarMoraCliente } from './notificar-mora-cliente';
import { consultarMoraCliente } from './consultar-mora-cliente';
export { calcularDiasMoraOperativos } from './dias-mora-operativos';
import { materializarCuotasPlanAgotado } from '../payments/materializar-cuotas-plan-agotado';
import {
  formatBogotaOffsetIso,
  getBogotaDayKey,
} from '../utils/date-utils';

import {
  diasMaximosDeMora,
  etiquetaMora,
  filtroCuotasVencidas,
  nivelMoraNumerico,
  nivelRiesgoPorDias,
  recalcularResumenMoraCliente,
  type MoraDbClient,
} from './resumen-mora-cliente';
export {
  etiquetaMora,
  MORA_THRESHOLDS,
  nivelRiesgoPorDias,
  recalcularResumenMoraCliente,
  type MoraDbClient,
} from './resumen-mora-cliente';



export interface ResultadoProcesarMora {
  cuotasVencidas: number;
  prestamosEnMoraActualizados: number;
  prestamosActivosRecuperados: number;
  clientesRiesgoActualizado: number;
  notificacionesEnviadas: number;
  errores: string[];
  procesadoEn: string;
}

export class MoraService implements OnModuleInit {
  private readonly logger = new Logger(MoraService.name);
  /** Previene ejecuciones simultáneas del proceso de mora. */
  private procesando = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificacionesService: NotificacionesService,
    @Inject(forwardRef(() => NotificacionesGateway))
    private readonly notificacionesGateway: NotificacionesGateway,
    private readonly pushService: PushService,
    private readonly metricas: MetricasService,
  ) {}

  private filtroCuotasVencidas(hoy: Date): Prisma.CuotaWhereInput {
    return filtroCuotasVencidas(this.prisma, hoy);
  }

  async recalcularNivelRiesgoCliente(
    clienteId: string,
    db: MoraDbClient = this.prisma,
  ): Promise<{
    clienteId: string;
    diasEnMora: number;
    nivelRiesgo: 'VERDE' | 'AMARILLO' | 'ROJO';
    actualizado: boolean;
  } | null> {
    return recalcularResumenMoraCliente(db, clienteId);
  }

  /**
   * En produccion corre el proceso de mora al arrancar, ademas de la corrida
   * diaria (`procesarMoraDiaria`). Fuera de produccion no corre, para no
   * notificar desde entornos de desarrollo.
   *
   * Arrancar ya no vuelve a notificar a todos: el ultimo nivel de cada cliente
   * esta guardado en `Cliente.nivelMoraNotificado`.
   */
  async onModuleInit() {
    if (process.env.NODE_ENV !== 'production') return;
    // Se dispara sin `await` para no retrasar el arranque del servidor.
    // El proceso de mora puede tardar varios segundos con una cartera grande:
    // bloquearlo aquí retrasaba la disponibilidad HTTP.
    // Los errores se registran pero no tumban el proceso.
    void this.procesarMoraAutomatica()
      .then((result) => {
        this.logger.log(
          `✅ [MORA] Completado: ${result.cuotasVencidas} cuotas vencidas, ` +
            `${result.prestamosEnMoraActualizados} préstamos → EN_MORA, ` +
            `${result.prestamosActivosRecuperados} recuperados, ` +
            `${result.notificacionesEnviadas} notificaciones enviadas`,
        );
      })
      .catch((err) => {
        this.logger.error(
          `❌ [MORA] Error al arranque: ${mensajeDeError(err)}`,
        );
      });
    this.logger.log('⏰ [MORA] Procesando mora automática en background...');
  }

  /**
   * Corrida diaria del proceso de mora a las 6:00 a. m. de Bogota, antes de que
   * salgan las rutas.
   *
   * Sin esta corrida el nivel de riesgo y las notificaciones solo se
   * actualizaban cuando el servidor se reiniciaba. La zona horaria va
   * explicita: el repo no fija TZ y un cron sin `timeZone` usa el reloj del
   * proceso, que en un servidor UTC seria otra hora.
   */
  @Cron('0 6 * * *', { name: 'mora-diaria', timeZone: 'America/Bogota' })
  async procesarMoraDiaria() {
    if (process.env.NODE_ENV !== 'production') return;
    try {
      const result = await this.procesarMoraAutomatica();
      /*
       * Una corrida A MEDIAS no se puede ver igual que una completa.
       *
       * Los cinco pasos tienen su propio `try`, asi que un fallo no tumba el
       * proceso: se apunta en `resultado.errores` y el siguiente paso sigue.
       * Eso esta bien -que falle el nivel de riesgo no es razon para dejar las
       * cuotas sin vencer-, pero `errores` no lo miraba NADIE: el endpoint lo
       * devuelve y el cron lo tiraba. Visto en los registros de la prueba de
       * carga: «Error en Paso 4: Connection terminated due to connection
       * timeout» y, dos lineas mas abajo, «Fin» y el aviso a las pantallas
       * para que refrescaran. Nada decia que el nivel de riesgo de los
       * clientes se habia quedado sin actualizar ese dia.
       */
      if (result.errores.length) {
        this.logger.error(
          `[MORA] Corrida diaria INCOMPLETA (${result.errores.length} de 5 ` +
            `pasos con error): ${result.errores.join(' | ')}. Lo que si se ` +
            `hizo: ${result.cuotasVencidas} cuotas vencidas, ` +
            `${result.notificacionesEnviadas} notificaciones enviadas`,
        );
      } else {
        this.logger.log(
          `[MORA] Corrida diaria: ${result.cuotasVencidas} cuotas vencidas, ` +
            `${result.notificacionesEnviadas} notificaciones enviadas`,
        );
      }
    } catch (err) {
      this.logger.error(
        `[MORA] Error en la corrida diaria: ${mensajeDeError(err)}`,
      );
    }
  }

  /**
   * Proceso principal de mora.
   * Se ejecuta al arrancar el servidor (produccion), todos los dias a las 6:00
   * a. m. de Bogota (`procesarMoraDiaria`) y manualmente via endpoint.
   *
   * Pasos:
   * 1. Marcar cuotas PENDIENTE/PARCIAL vencidas como VENCIDA
   * 2. Préstamos ACTIVOS con cuotas VENCIDAS → EN_MORA
   * 3. Préstamos EN_MORA sin cuotas VENCIDAS → ACTIVO (ya pagaron)
   * 4. Actualizar nivelRiesgo del cliente + enviar notificaciones al cambiar de nivel
   * 5. Broadcast WebSocket para refrescar el frontend
   */
  async procesarMoraAutomatica(): Promise<ResultadoProcesarMora> {
    if (this.procesando) {
      this.logger.warn(
        '[MORA] Ya hay un proceso de mora en curso. Se omite esta ejecución.',
      );
      return {
        cuotasVencidas: 0,
        prestamosEnMoraActualizados: 0,
        prestamosActivosRecuperados: 0,
        clientesRiesgoActualizado: 0,
        notificacionesEnviadas: 0,
        errores: ['Ejecución omitida: proceso ya en curso'],
        procesadoEn: formatBogotaOffsetIso(new Date()),
      };
    }
    this.procesando = true;
    try {
      return await this._ejecutarProcesoDeMora();
    } finally {
      this.procesando = false;
    }
  }

  private async _ejecutarProcesoDeMora(): Promise<ResultadoProcesarMora> {
    const hoy = new Date();
    const exigibles = this.filtroCuotasVencidas(hoy);

    const memInicio = process.memoryUsage();
    this.logger.log(
      `[MORA] Inicio — heap: ${Math.round(memInicio.heapUsed / 1024 / 1024)} MB / ` +
        `${Math.round(memInicio.heapTotal / 1024 / 1024)} MB, RSS: ${Math.round(memInicio.rss / 1024 / 1024)} MB`,
    );
    // snapRss por paso: identifica cuál paso produce el incremento de RSS anónimo
    // observado (224 → 466 MB en 13 segundos según logs de Render)
    this.metricas.snapRss('mora-inicio');

    const resultado: ResultadoProcesarMora = {
      cuotasVencidas: 0,
      prestamosEnMoraActualizados: 0,
      prestamosActivosRecuperados: 0,
      clientesRiesgoActualizado: 0,
      notificacionesEnviadas: 0,
      errores: [],
      procesadoEn: formatBogotaOffsetIso(new Date()),
    };

    // ─── PASO 0: Materializar cuotas por saldo descubierto ───────────────────
    // Créditos cuyo plan ya no cubre la deuda (cartera cargada a mano con
    // solo las cuotas pagadas de la tarjeta) no tienen cuota pendiente que el
    // cobrador pueda ver. Aquí se les agregan cuotas del mismo valor hasta
    // cubrir el saldo — sin tocar la deuda — para que el paso 1 las marque
    // VENCIDA si corresponde y el cliente reaparezca en la ruta.
    try {
      const materializadas = await materializarCuotasPlanAgotado(this.prisma);
      if (materializadas.creditos > 0) {
        this.logger.log(
          `[MORA] Paso 0: ${materializadas.cuotasCreadas} cuotas materializadas en ${materializadas.creditos} créditos.`,
        );
      }
    } catch (err) {
      resultado.errores.push(`Paso 0: ${mensajeDeError(err)}`);
      this.logger.error('[MORA] Error en Paso 0:', mensajeDeError(err));
    }
    this.metricas.snapRss('mora-p0-fin');

    // ─── PASO 1: Marcar cuotas vencidas ──────────────────────────────────────
    try {
      const cuotasUpdate = await this.prisma.cuota.updateMany({
        where: {
          ...exigibles,
          estado: { in: ['PENDIENTE', 'PARCIAL', 'PRORROGADA'] },
          prestamo: {
            estado: { in: ['ACTIVO', 'EN_MORA'] },
            eliminadoEn: null,
            // Excluir solo los créditos no aprobados (borradores de expedientes
            // de prueba). Los históricos de producción tienen estadoAprobacion
            // = 'APROBADO' y participan normalmente en mora.
            estadoAprobacion: 'APROBADO',
            soloPruebaHistorica: false,
          },
        },
        data: { estado: 'VENCIDA' },
      });
      resultado.cuotasVencidas = cuotasUpdate.count;
      this.logger.log(`[MORA] Paso 1: ${cuotasUpdate.count} cuotas → VENCIDA`);
    } catch (err) {
      resultado.errores.push(`Paso 1: ${mensajeDeError(err)}`);
      this.logger.error('[MORA] Error en Paso 1:', mensajeDeError(err));
    }
    this.metricas.snapRss('mora-p1-fin');

    // ─── PASO 2: Préstamos ACTIVOS con cuotas vencidas → EN_MORA ─────────────
    // updateMany directo: evita el findMany + N updates individuales.
    try {
      const paso2 = await this.prisma.prestamo.updateMany({
        where: {
          estado: 'ACTIVO',
          eliminadoEn: null,
          estadoAprobacion: 'APROBADO',
          soloPruebaHistorica: false,
          cuotas: { some: exigibles },
        },
        data: { estado: 'EN_MORA' },
      });
      resultado.prestamosEnMoraActualizados = paso2.count;
      this.logger.log(`[MORA] Paso 2: ${paso2.count} préstamos → EN_MORA`);
    } catch (err) {
      resultado.errores.push(`Paso 2: ${mensajeDeError(err)}`);
      this.logger.error('[MORA] Error en Paso 2:', mensajeDeError(err));
    }
    this.metricas.snapRss('mora-p2-fin');

    // ─── PASO 3: Préstamos EN_MORA sin cuotas VENCIDAS → ACTIVO ──────────────
    // updateMany directo: evita el findMany + M updates individuales.
    try {
      const paso3 = await this.prisma.prestamo.updateMany({
        where: {
          estado: 'EN_MORA',
          eliminadoEn: null,
          estadoAprobacion: 'APROBADO',
          soloPruebaHistorica: false,
          cuotas: { none: exigibles },
          saldoPendiente: { gt: 0 },
        },
        data: { estado: 'ACTIVO' },
      });
      resultado.prestamosActivosRecuperados = paso3.count;
      this.logger.log(
        `[MORA] Paso 3: ${paso3.count} préstamos recuperados → ACTIVO`,
      );
    } catch (err) {
      resultado.errores.push(`Paso 3: ${mensajeDeError(err)}`);
      this.logger.error('[MORA] Error en Paso 3:', mensajeDeError(err));
    }
    this.metricas.snapRss('mora-p3-fin');

    // ─── PASO 4: Actualizar nivelRiesgo + notificaciones ─────────────────────
    // Procesamiento por lotes con cursor: nunca carga toda la tabla en memoria.
    // Lotes de 50 clientes; al terminar cada lote el GC puede liberar la memoria.
    // Si dos ejecuciones se solapan, la lógica es idempotente: el segundo proceso
    // encontrará los niveles ya actualizados y no hará cambios redundantes.
    const LOTE_CLIENTES = 50;
    try {
      let cursor: string | undefined;

      while (true) {
        const lote = await this.prisma.cliente.findMany({
          where: {
            enListaNegra: false,
            prestamos: {
              some: {
                estado: { in: ['ACTIVO', 'EN_MORA'] },
                eliminadoEn: null,
                estadoAprobacion: 'APROBADO',
                soloPruebaHistorica: false,
              },
            },
          },
          select: {
            id: true,
            nombres: true,
            apellidos: true,
            dni: true,
            telefono: true,
            nivelRiesgo: true,
            nivelMoraNotificado: true,
            asignacionesRuta: {
              where: { activa: true },
              take: 1,
              select: {
                ruta: {
                  select: {
                    id: true,
                    nombre: true,
                    zona: true,
                    cobrador: {
                      select: { id: true, nombres: true, apellidos: true },
                    },
                  },
                },
              },
            },
            prestamos: {
              where: {
                estado: { in: ['ACTIVO', 'EN_MORA'] },
                eliminadoEn: null,
                estadoAprobacion: 'APROBADO',
                soloPruebaHistorica: false,
              },
              select: {
                numeroPrestamo: true,
                saldoPendiente: true,
                frecuenciaPago: true,
                cuotas: {
                  where: exigibles,
                  select: {
                    fechaVencimiento: true,
                    fechaVencimientoProrroga: true,
                    monto: true,
                  },
                },
              },
            },
          },
          orderBy: { id: 'asc' },
          take: LOTE_CLIENTES,
          ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        });

        if (lote.length === 0) break;
        cursor = lote[lote.length - 1].id;

        for (const cliente of lote) {
          try {
            const diasMoraMax = diasMaximosDeMora(cliente.prestamos, hoy);

            const nuevoNivelPrisma =
              diasMoraMax > 0 ? nivelRiesgoPorDias(diasMoraMax) : 'VERDE';
            const nuevaEtiqueta = etiquetaMora(diasMoraMax);
            const nuevoNivelNumerico = nivelMoraNumerico(diasMoraMax);
            const nivelNumericoAnterior = cliente.nivelMoraNotificado;

            const subioDeNivel =
              nivelNumericoAnterior != null &&
              nuevoNivelNumerico > nivelNumericoAnterior &&
              diasMoraMax > 0;
            const esNuevoEnMora =
              nivelNumericoAnterior === 1 && nuevoNivelNumerico > 1;
            const cambioRiesgo = cliente.nivelRiesgo !== nuevoNivelPrisma;
            const cambioNivelMora =
              nivelNumericoAnterior !== nuevoNivelNumerico;

            if (cambioRiesgo || cambioNivelMora) {
              const datosCliente = {
                ...(cambioRiesgo
                  ? {
                      nivelRiesgo: nuevoNivelPrisma,
                      ultimaActualizacionRiesgo: new Date(),
                    }
                  : {}),
                ...(cambioNivelMora
                  ? { nivelMoraNotificado: nuevoNivelNumerico }
                  : {}),
              };
              if (cambioRiesgo) {
                // Solo el cambio efectivo del nivel de riesgo genera evento;
                // el proceso corre a diario y sin cambio no debe llenar
                // Auditorías de ruido. Update+auditoria van en una
                // transaccion corta por cliente: el proceso sigue sin
                // transaccion global, pero un cambio persistido nunca queda
                // sin su registro.
                await aplicarCambioNivelRiesgo(this.prisma, { // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
                  clienteId: cliente.id,
                  datosCliente,
                  valoresAnteriores: {
                    nivelRiesgo: cliente.nivelRiesgo,
                    nivelMoraNotificado: nivelNumericoAnterior,
                  },
                  valoresNuevos: {
                    nivelRiesgo: nuevoNivelPrisma,
                    nivelMoraNotificado: nuevoNivelNumerico,
                    etiquetaMora: nuevaEtiqueta,
                    diasEnMora: diasMoraMax,
                  },
                  cambios: { origen: 'PROCESO_MORA_DIARIO' },
                });
              } else {
                await this.prisma.cliente.update({ // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
                  where: { id: cliente.id },
                  data: datosCliente,
                });
              }
              if (cambioRiesgo) resultado.clientesRiesgoActualizado++;
            }

            if (subioDeNivel || esNuevoEnMora) {
              await notificarMoraCliente(
                { logger: this.logger, notificacionesService: this.notificacionesService, pushService: this.pushService },
                cliente,
                { diasMoraMax, nuevaEtiqueta, nuevoNivelPrisma },
                resultado,
              );
            }
          } catch (err) {
            resultado.errores.push(
              `Cliente ${cliente.id}: ${mensajeDeError(err)}`,
            );
          }
        }

        if (lote.length < LOTE_CLIENTES) break;

        /*
         * Contrapresión: si hay solicitudes HTTP activas esperando conexiones
         * del pool, el siguiente lote espera 200ms para no competir con ellas.
         * Incidente 8dd0357: pool 3/3 con 29 esperas mientras la mora procesaba
         * notificaciones + push + OutboxEvents. Sin esta pausa, las 5 HTTP
         * activas (dashboard con 14+ queries) no conseguían conexión hasta que
         * terminara toda la mora.
         */
        const httpActivas = this.metricas ? this.metricas.httpActuales : 0;
        if (httpActivas > 0) {
          this.logger.log(
            `[MORA] ${httpActivas} HTTP activas — esperando 200ms antes del siguiente lote`,
          );
          await new Promise((r) => setTimeout(r, 200));
        }
      }

      // Clientes que ya no tienen préstamos EN_MORA aprobados → regresar a VERDE.
      const clientesVerde = await this.prisma.cliente.findMany({
        where: {
          nivelRiesgo: { in: ['AMARILLO', 'ROJO'] },
          enListaNegra: false,
          prestamos: {
            none: {
              estado: 'EN_MORA',
              eliminadoEn: null,
              estadoAprobacion: 'APROBADO',
              soloPruebaHistorica: false,
            },
          },
        },
        select: { id: true, nivelRiesgo: true },
      });

      if (clientesVerde.length > 0) {
        // Una transaccion corta por cliente en vez de updateMany+auditorias
        // sueltas: cada cambio de nivel queda con su registro de forma
        // atomica. El proceso sigue sin transaccion global.
        for (const clienteVerde of clientesVerde) {
          await aplicarCambioNivelRiesgo(this.prisma, { // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
            clienteId: clienteVerde.id,
            datosCliente: {
              nivelRiesgo: 'VERDE',
              ultimaActualizacionRiesgo: new Date(),
            },
            valoresAnteriores: { nivelRiesgo: clienteVerde.nivelRiesgo },
            valoresNuevos: { nivelRiesgo: 'VERDE', diasEnMora: 0 },
            cambios: {
              origen: 'PROCESO_MORA_DIARIO',
              motivo: 'SIN_PRESTAMOS_EN_MORA',
            },
          });
        }
      }

      // Clientes que ya no tienen prestamos aprobados activos ni en mora: su
      // nivel de mora vuelve a 1 para que, si reciben un credito nuevo y se
      // atrasan, se les vuelva a notificar.
      await this.prisma.cliente.updateMany({
        where: {
          nivelMoraNotificado: { gt: 1 },
          prestamos: {
            none: {
              estado: { in: ['ACTIVO', 'EN_MORA'] },
              eliminadoEn: null,
              estadoAprobacion: 'APROBADO',
              soloPruebaHistorica: false,
            },
          },
        },
        data: { nivelMoraNotificado: 1 },
      });

      this.logger.log(
        `[MORA] Paso 4: ${resultado.clientesRiesgoActualizado} clientes riesgo actualizado, ` +
          `${resultado.notificacionesEnviadas} notificaciones enviadas`,
      );
    } catch (err) {
      resultado.errores.push(`Paso 4: ${mensajeDeError(err)}`);
      this.logger.error('[MORA] Error en Paso 4:', mensajeDeError(err));
    }
    this.metricas.snapRss('mora-p4-fin');

    // ─── PASO 5: Broadcast WebSocket ─────────────────────────────────────────
    try {
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'MORA_PROCESADA',
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({
        origen: 'MORA',
      });
    } catch (err) {
      this.logger.warn('[MORA] Error broadcast WS:', mensajeDeError(err));
    }

    const memFin = process.memoryUsage();
    // «Fin» a secas se lee como «termino bien». Si algun paso fallo, lo dice
    // aqui tambien: este es el renglon que se busca en los registros cuando se
    // pregunta si la mora de anoche corrio.
    const comoAcabo = resultado.errores.length
      ? `Fin CON ${resultado.errores.length} ERROR(ES) — ${resultado.errores.join(' | ')}`
      : 'Fin';
    this.logger.log(
      `[MORA] ${comoAcabo} — heap: ${Math.round(memFin.heapUsed / 1024 / 1024)} MB / ` +
        `${Math.round(memFin.heapTotal / 1024 / 1024)} MB, RSS: ${Math.round(memFin.rss / 1024 / 1024)} MB`,
    );
    this.metricas.snapRss('mora-fin');

    return resultado;
  }

  /**
   * Devuelve a PENDIENTE las cuotas que se marcaron VENCIDA el mismo día en que
   * vencen, sin ningún abono.   *
   * Una cuota que vence hoy todavía se puede cobrar hoy. Si un corte de fecha
   * mal calculado la marca vencida antes de tiempo, el cliente aparece en mora
   * sin estarlo. Después reactiva los préstamos EN_MORA que quedaron sin
   * cuotas vencidas.
   *
   * Con `dryRun` solo cuenta lo que repararía, sin escribir nada.
   */
  async repararFalsosVencidosHoy(params?: {
    prestamoId?: string;
    dryRun?: boolean;
  }): Promise<{
    dayKeyBogota: string;
    cuotasDetectadas: number;
    cuotasReparadas: number;
    prestamosReactivados: number;
  }> {
    const dryRun = params?.dryRun === true;

    const hoyKeyBogota = getBogotaDayKey(new Date());
    if (!hoyKeyBogota) {
      throw new Error('No se pudo calcular el dayKey de Bogotá');
    }

    const inicioHoyUTC = new Date(`${hoyKeyBogota}T00:00:00.000Z`);
    const inicioMananaUTC = new Date(inicioHoyUTC.getTime() + 86_400_000);

    // Se considera "falso vencido": cuota marcada VENCIDA el mismo día calendario (Bogotá)
    // con montoPagado=0 (no hay abonos) → típicamente por corte de fecha.
    const whereCuotas: Prisma.CuotaWhereInput = {
      estado: 'VENCIDA',
      montoPagado: 0,
      fechaVencimiento: {
        gte: inicioHoyUTC,
        lt: inicioMananaUTC,
      },
      prestamo: {
        eliminadoEn: null,
      },
    };
    if (params?.prestamoId) whereCuotas.prestamoId = params.prestamoId;

    const cuotasDetectadas = await this.prisma.cuota.count({
      where: whereCuotas,
    });
    let cuotasReparadas = 0;
    if (!dryRun && cuotasDetectadas > 0) {
      const upd = await this.prisma.cuota.updateMany({
        where: whereCuotas,
        data: { estado: 'PENDIENTE' },
      });
      cuotasReparadas = upd.count;
    }

    let prestamosReactivados = 0;
    if (!dryRun) {
      const prestamosEnMora = await this.prisma.prestamo.findMany({
        where: {
          ...(params?.prestamoId ? { id: params.prestamoId } : {}),
          estado: 'EN_MORA',
          eliminadoEn: null,
          cuotas: { none: { estado: 'VENCIDA' } },
          saldoPendiente: { gt: 0 },
        },
        select: { id: true },
      });

      if (prestamosEnMora.length > 0) {
        await this.prisma.prestamo.updateMany({
          where: { id: { in: prestamosEnMora.map((p) => p.id) } },
          data: { estado: 'ACTIVO' },
        });
        prestamosReactivados = prestamosEnMora.length;
      }
    }

    this.logger.log(
      `[MORA][REPAIR] day=${hoyKeyBogota} dryRun=${dryRun} cuotasDetectadas=${cuotasDetectadas} cuotasReparadas=${cuotasReparadas} prestamosReactivados=${prestamosReactivados}`,
    );

    return {
      dayKeyBogota: hoyKeyBogota,
      cuotasDetectadas,
      cuotasReparadas,
      prestamosReactivados,
    };
  }

  /**
   * Calcula el resumen de mora de un cliente específico
   * (días en mora, nivel, etiqueta) sin modificar nada en DB.
   */
  async getResumenMoraCliente(
    clienteId: string,
    actor?: { id?: string; rol?: string } | null,
  ) {
    return consultarMoraCliente(this.prisma, clienteId, actor);
  }
}
