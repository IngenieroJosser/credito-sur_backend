import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { mensajeDeError } from '../common/error.util';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { PushService } from '../push/push.service';
import { MetricasService } from '../common/metricas.service';
import { aplicarCambioNivelRiesgo } from './mora-nivel-riesgo';
import { materializarCuotasPlanAgotado } from '../payments/materializar-cuotas-plan-agotado';
import {
  formatBogotaOffsetIso,
  getBogotaDayKey,
  getBogotaStartEndOfDay,
} from '../utils/date-utils';

/**
 * Umbrales de días en mora para cada nivel de mora.
 *
 * Mínimo    → 0 días (estado por defecto, sin retraso) → VERDE
 * Leve      → 1 a 2 días                              → VERDE
 * Precaución→ 3 a 4 días                              → AMARILLO
 * Moderado  → 5 a 7 días                              → AMARILLO
 * Crítico   → 8 o más días                            → ROJO
 */
export const MORA_THRESHOLDS = {
  LEVE: 1, // 1 día  → Leve, sigue en VERDE
  PRECAUCION: 3, // 3 días → Precaución, sube a AMARILLO
  MODERADO: 5, // 5 días → Moderado, sigue en AMARILLO
  CRITICO: 8, // 8+ días→ Crítico, sube a ROJO
};

/**
 * Etiqueta legible de mora según días vencidos.
 * "Mínimo" es el estado base (0 días = al día, siempre VERDE).
 */
export function etiquetaMora(dias: number): string {
  if (dias >= MORA_THRESHOLDS.CRITICO) return 'Crítico'; // 8+
  if (dias >= MORA_THRESHOLDS.MODERADO) return 'Moderado'; // 5-7
  if (dias >= MORA_THRESHOLDS.PRECAUCION) return 'Precaución'; // 3-4
  if (dias >= MORA_THRESHOLDS.LEVE) return 'Leve'; // 1-2
  return 'Mínimo'; // 0 días → siempre verde, estado base
}

/** Emoji de alerta según etiqueta */
function emojiMora(etiqueta: string): string {
  switch (etiqueta) {
    case 'Crítico':
      return '🔴';
    case 'Moderado':
      return '🟠';
    case 'Precaución':
      return '🟡';
    case 'Leve':
      return '🟢';
    default:
      return '✅';
  }
}

/**
 * Nivel de riesgo del schema Prisma (VERDE / AMARILLO / ROJO) según días en mora.
 *
 * Exportada para que el cálculo DERIVADO del expediente del cliente use esta
 * misma escala y no una copia que se desincronice.
 */
export function nivelRiesgoPorDias(
  dias: number,
): 'VERDE' | 'AMARILLO' | 'ROJO' {
  if (dias >= MORA_THRESHOLDS.CRITICO) return 'ROJO'; // 8+
  if (dias >= MORA_THRESHOLDS.PRECAUCION) return 'AMARILLO'; // 3-7
  return 'VERDE'; // 0-2 → Mínimo / Leve, siguen en verde
}

/**
 * Determina el "nivel mora interno" (1-5) para detectar cambios de sub-nivel
 * aunque el nivelRiesgo del schema sea el mismo (ej: Precaución y Moderado son AMARILLO).
 */
function nivelMoraNumerico(dias: number): number {
  if (dias >= MORA_THRESHOLDS.CRITICO) return 5; // Crítico
  if (dias >= MORA_THRESHOLDS.MODERADO) return 4; // Moderado
  if (dias >= MORA_THRESHOLDS.PRECAUCION) return 3; // Precaución
  if (dias >= MORA_THRESHOLDS.LEVE) return 2; // Leve
  return 1; // Mínimo
}

/*
 * `buildBogotaNoon`, `shiftBogotaKey` y el import de `getBogotaWeekday` se
 * fueron con el bucle:
 * existian solo para avanzar dia a dia contando domingos. La forma cerrada de
 * `calcularDiasMoraOperativos` no los necesita, y dejarlos ahi seria codigo
 * muerto que el siguiente lector tomaria por util. `getBogotaWeekday` sigue
 * exportado desde `date-utils` para quien lo use de verdad.
 */

/**
 * El numero de dia de una clave `YYYY-MM-DD`, para restar dias con enteros.
 *
 * Vale porque Colombia **no tiene horario de verano**: la clave ya es la fecha
 * del calendario de Bogota, y convertirla asi no mete ningun desplazamiento.
 * `Date.UTC` solo se usa de calculadora; no representa un instante.
 */
function numeroDeDia(key: string): number {
  const [anio, mes, dia] = key.split('-').map(Number);
  return Math.floor(Date.UTC(anio, mes - 1, dia) / 86_400_000);
}

/**
 * El dia de la semana de una clave (0 = domingo), sin formateadores.
 *
 * `getBogotaWeekday` hace lo mismo con `Intl`, que es correcto pero cuesta;
 * aqui se necesita dentro de una cuenta que se repite por cada cliente del
 * listado. Comprobado contra el: `mora-sin-recorrer-los-dias.spec.ts`.
 */
function diaDeLaSemanaDeClave(key: string): number {
  const [anio, mes, dia] = key.split('-').map(Number);
  return new Date(Date.UTC(anio, mes - 1, dia)).getUTCDay();
}

/**
 * Días de atraso de una cuota, contados como los cuenta la operación.
 *
 *  - Frecuencia DIARIO: se cuentan días hábiles de ruta, SIN domingos. El
 *    domingo no hay jornada, así que un cliente diario no puede atrasarse ese
 *    día; contarlo lo haría subir de nivel por un cobro que nadie salió a hacer.
 *  - Resto de frecuencias: días calendario.
 *
 * Se compara por clave de día de Bogotá y se ancla cada día al mediodía
 * (`buildBogotaNoon`): así la resta de fechas nunca cae en el borde de
 * medianoche, donde el desfase con UTC cambiaría el día.
 *
 * Devuelve 0 si la cuota vence hoy o después.
 */
export function calcularDiasMoraOperativos(
  fechaVencimiento: Date,
  hoy: Date,
  frecuenciaPago?: string | null,
): number {
  const vencimientoKey = getBogotaDayKey(fechaVencimiento);
  const hoyKey = getBogotaDayKey(hoy);
  if (!vencimientoKey || !hoyKey || vencimientoKey >= hoyKey) return 0;

  /*
   * Los dias de calendario salen de restar NUMEROS DE DIA, no fechas.
   *
   * Es lo mismo que hacia antes `buildBogotaNoon` en las dos claves y restar:
   * las dos quedaban al mediodia con el mismo desplazamiento, asi que la resta
   * era exacta. Aqui se hace con enteros y sin construir ninguna fecha.
   */
  const diasCalendario = numeroDeDia(hoyKey) - numeroDeDia(vencimientoKey);

  if (String(frecuenciaPago || '').toUpperCase() !== 'DIARIO') {
    return Math.max(0, diasCalendario);
  }

  /*
   * DIARIO: los dias del rango menos los domingos, en forma cerrada.
   *
   * ── Lo que habia, y lo que costaba ─────────────────────────────────────
   *
   * Esto era un bucle DIA POR DIA desde el vencimiento hasta hoy, y cada
   * vuelta llamaba a `shiftBogotaKey` -que construye una fecha y formatea con
   * `Intl`-, otra vez a `buildBogotaNoon`, y a `getBogotaWeekday`, que formatea
   * otra vez. Dos llamadas a `Intl` por dia de atraso.
   *
   * Medido con una sonda dentro del servicio, sobre 2.000 clientes y 3.000
   * creditos: el listado de clientes tardaba **12,6-14,7 s**, de los cuales
   * **11,9-14,1 s (el 94%) estaban en el `map` que transforma cada cliente**,
   * y dentro de el en esta cuenta. Unos 6 ms por cliente, con clientes de
   * 160-264 dias de atraso: ~320 llamadas a `Intl` cada uno, 640.000 en una
   * sola peticion. Y empeora con la antiguedad de la cartera, que es justo lo
   * que crece con el tiempo.
   *
   * ── Por que la forma cerrada da LO MISMO ───────────────────────────────
   *
   * El bucle contaba los dias que NO son domingo en el rango cerrado
   * [vencimiento+1, hoy]. Ese rango tiene `diasCalendario` dias, y los domingos
   * que caen dentro se cuentan con aritmetica: se busca el primer domingo a
   * partir del inicio y se avanza de siete en siete.
   *
   * Colombia **no tiene horario de verano** -por eso todo el repo usa el
   * mediodia de Bogota, `-05:00` fijo-, asi que una clave de dia se puede
   * convertir a numero de dia y a dia de la semana con aritmetica exacta, sin
   * formateadores.
   *
   * La equivalencia no se razona, se comprueba: `mora-sin-recorrer-los-dias.
   * spec.ts` corre el bucle original como referencia y compara las dos
   * implementaciones dia a dia sobre varios años y todas las frecuencias.
   */
  if (diasCalendario <= 0) return 0;

  // Dia de la semana del PRIMER dia del rango, que es el siguiente al
  // vencimiento.
  const diaSemanaInicio = (diaDeLaSemanaDeClave(vencimientoKey) + 1) % 7;
  // Cuantos dias hay que avanzar desde el inicio para caer en domingo (0 si el
  // propio inicio ya es domingo).
  const hastaElPrimerDomingo = (7 - diaSemanaInicio) % 7;
  const domingos =
    hastaElPrimerDomingo > diasCalendario - 1
      ? 0
      : 1 + Math.floor((diasCalendario - 1 - hastaElPrimerDomingo) / 7);

  return diasCalendario - domingos;
}

export interface ResultadoProcesarMora {
  cuotasVencidas: number;
  prestamosEnMoraActualizados: number;
  prestamosActivosRecuperados: number;
  clientesRiesgoActualizado: number;
  notificacionesEnviadas: number;
  errores: string[];
  procesadoEn: string;
}

export type MoraDbClient = PrismaService | TransaccionPrisma;

/**
 * Recalcula `Cliente.nivelRiesgo`, `diasEnMora` y `nivelMoraNotificado` desde
 * las cuotas exigibles de sus créditos vigentes — la MISMA cuenta que hace el
 * proceso de mora diario, pero para UN cliente y en el momento.
 *
 * La usa el proceso de mora por lotes (a través de `MoraService`) y también
 * las correcciones administrativas (fecha de cuota, edición del plan,
 * reapertura/baja de crédito), que cambian la mora al instante y no deben
 * esperar a la corrida de las 6 a. m.
 *
 * `db` puede ser la transacción que produjo el cambio: el recálculo queda
 * atómico con él y ve sus escrituras.
 */
export async function recalcularResumenMoraCliente(
  db: MoraDbClient,
  clienteId: string,
): Promise<{
  clienteId: string;
  diasEnMora: number;
  nivelRiesgo: 'VERDE' | 'AMARILLO' | 'ROJO';
  actualizado: boolean;
} | null> {
  if (!clienteId) return null;
  // Tolerante a dobles de prueba sin el delegado `cliente` (mismo criterio
  // que `auditoria-solicitud.ts`): sin delegado no hay resumen que tocar y la
  // operación que lo invocó no debe romperse por él.
  const delegadoCliente = (
    db as { cliente?: { findUnique?: unknown } }
  ).cliente;
  if (typeof delegadoCliente?.findUnique !== 'function') return null;

  const hoy = new Date();

  const cliente = await db.cliente.findUnique({
    where: { id: clienteId },
    select: {
      id: true,
      nivelRiesgo: true,
      nivelMoraNotificado: true,
      enListaNegra: true,
      prestamos: {
        where: {
          estado: { in: ['ACTIVO', 'EN_MORA'] },
          eliminadoEn: null,
        },
        select: {
          frecuenciaPago: true,
          cuotas: {
            where: filtroCuotasVencidas(db, hoy),
            select: {
              fechaVencimiento: true,
              fechaVencimientoProrroga: true,
            },
          },
        },
      },
    },
  });

  if (!cliente || cliente.enListaNegra) return null;

  let diasMoraMax = 0;
  for (const prestamo of cliente.prestamos) {
    for (const cuota of prestamo.cuotas) {
      const dias = calcularDiasMoraOperativos(
        cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
        hoy,
        prestamo.frecuenciaPago,
      );
      if (dias > diasMoraMax) diasMoraMax = dias;
    }
  }

  const nuevoNivel =
    diasMoraMax > 0 ? nivelRiesgoPorDias(diasMoraMax) : 'VERDE';

  const cambioRiesgo = cliente.nivelRiesgo !== nuevoNivel;

  // Esto corre despues de un pago o una correccion, donde el nivel de mora
  // solo puede bajar o moverse por la decision del administrador. Se guarda
  // SOLO la bajada: si se guardara una subida, el proceso de mora la tomaria
  // como ya conocida y nunca la notificaria. Un NULL se deja intacto para que
  // el proceso de mora lo siembre.
  const nuevoNivelMora = nivelMoraNumerico(diasMoraMax);
  const bajoNivelMora =
    cliente.nivelMoraNotificado != null &&
    nuevoNivelMora < cliente.nivelMoraNotificado;

  if (cambioRiesgo) {
    // El par update+auditoria va junto: dentro del tx del cambio quedan
    // atomicos con el; sueltos, una fila de auditoria nunca queda huerfana
    // ni un cambio de riesgo sin registro.
    await aplicarCambioNivelRiesgo(db, {
      clienteId: cliente.id,
      datosCliente: {
        nivelRiesgo: nuevoNivel,
        ultimaActualizacionRiesgo: new Date(),
        ...(bajoNivelMora ? { nivelMoraNotificado: nuevoNivelMora } : {}),
      },
      valoresAnteriores: {
        nivelRiesgo: cliente.nivelRiesgo,
        nivelMoraNotificado: cliente.nivelMoraNotificado,
      },
      valoresNuevos: {
        nivelRiesgo: nuevoNivel,
        nivelMoraNotificado: bajoNivelMora
          ? nuevoNivelMora
          : cliente.nivelMoraNotificado,
        diasEnMora: diasMoraMax,
      },
      cambios: { origen: 'RECALCULO_TRAS_PAGO' },
    });
  } else if (bajoNivelMora) {
    await db.cliente.update({
      where: { id: cliente.id },
      data: { nivelMoraNotificado: nuevoNivelMora },
    });
  }

  return {
    clienteId: cliente.id,
    diasEnMora: diasMoraMax,
    nivelRiesgo: nuevoNivel,
    actualizado: cliente.nivelRiesgo !== nuevoNivel,
  };
}

function filtroCuotasVencidas(
  db: MoraDbClient,
  hoy: Date,
): Prisma.CuotaWhereInput {
  const { startDate } = getBogotaStartEndOfDay(hoy);
  return {
    estado: { in: ['PENDIENTE', 'PARCIAL', 'VENCIDA', 'PRORROGADA'] },
    monto: { gt: (db as PrismaService).cuota?.fields?.montoPagado ?? 0 },
    OR: [
      { fechaVencimientoProrroga: { lt: startDate } },
      { fechaVencimientoProrroga: null, fechaVencimiento: { lt: startDate } },
    ],
  };
}

@Injectable()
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
            let diasMoraMax = 0;
            for (const prestamo of cliente.prestamos) {
              for (const cuota of prestamo.cuotas) {
                const dias = calcularDiasMoraOperativos(
                  cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
                  hoy,
                  prestamo.frecuenciaPago,
                );
                if (dias > diasMoraMax) diasMoraMax = dias;
              }
            }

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
              const nombreCliente = `${cliente.nombres} ${cliente.apellidos}`;
              const asignacion = cliente.asignacionesRuta[0];
              const ruta = asignacion?.ruta;
              const cobrador = ruta?.cobrador;
              const emoji = emojiMora(nuevaEtiqueta);

              const tituloNotif = `${emoji} Cliente en mora: ${nuevaEtiqueta}`;
              const mensajeNotif =
                `${nombreCliente} (C.C. ${cliente.dni}) tiene ${diasMoraMax} día${diasMoraMax !== 1 ? 's' : ''} en mora` +
                ` y está en nivel ${nuevaEtiqueta}.` +
                (ruta
                  ? ` Ruta: ${ruta.nombre} (${ruta.zona}).`
                  : ' Sin ruta asignada.') +
                (cobrador
                  ? ` Cobrador: ${cobrador.nombres} ${cobrador.apellidos}.`
                  : '');

              const metadataNotif = {
                clienteId: cliente.id,
                clienteNombre: nombreCliente,
                clienteDni: cliente.dni,
                diasEnMora: diasMoraMax,
                etiquetaMora: nuevaEtiqueta,
                nivelRiesgo: nuevoNivelPrisma,
                rutaId: ruta?.id,
                rutaNombre: ruta?.nombre,
                rutaZona: ruta?.zona,
                cobradorId: cobrador?.id,
                cobradorNombre: cobrador
                  ? `${cobrador.nombres} ${cobrador.apellidos}`
                  : null,
              };

              try {
                await this.notificacionesService.notifyApprovers({
                  titulo: tituloNotif,
                  mensaje: mensajeNotif,
                  tipo: 'ALERTA',
                  entidad: 'Cliente',
                  entidadId: cliente.id,
                  metadata: metadataNotif,
                });
                resultado.notificacionesEnviadas++;
              } catch (err) {
                this.logger.warn(
                  `[MORA] Error notif interna cliente ${cliente.id}: ${mensajeDeError(err)}`,
                );
              }

              if (cobrador?.id) {
                try {
                  await this.notificacionesService.create({
                    usuarioId: cobrador.id,
                    titulo: tituloNotif,
                    mensaje:
                      `Tu cliente ${nombreCliente} tiene ${diasMoraMax} día${diasMoraMax !== 1 ? 's' : ''} ` +
                      `en mora (nivel ${nuevaEtiqueta}). Por favor gestionar el cobro.`,
                    tipo: 'ALERTA',
                    entidad: 'Cliente',
                    entidadId: cliente.id,
                    metadata: metadataNotif,
                  });
                  resultado.notificacionesEnviadas++;
                } catch (err) {
                  this.logger.warn(
                    `[MORA] Error notif cobrador ${cobrador.id}: ${mensajeDeError(err)}`,
                  );
                }
              }

              try {
                await this.pushService.sendPushNotification({
                  title: tituloNotif,
                  body: mensajeNotif,
                  roleFilter: [
                    'ADMIN',
                    'SUPER_ADMINISTRADOR',
                    'COORDINADOR',
                    'SUPERVISOR',
                  ],
                  data: {
                    type: 'MORA_NIVEL',
                    clienteId: cliente.id,
                    etiqueta: nuevaEtiqueta,
                    diasEnMora: diasMoraMax,
                    rutaNombre: ruta?.nombre ?? null,
                  },
                });
                resultado.notificacionesEnviadas++;
              } catch (err) {
                this.logger.warn(
                  `[MORA] Error push admins: ${mensajeDeError(err)}`,
                );
              }

              if (cobrador?.id) {
                try {
                  await this.pushService.sendPushNotification({
                    title: tituloNotif,
                    body: `${nombreCliente} lleva ${diasMoraMax} días sin pagar. Nivel: ${nuevaEtiqueta}. Gestiona el cobro hoy.`,
                    userId: cobrador.id,
                    data: {
                      type: 'MORA_NIVEL',
                      clienteId: cliente.id,
                      etiqueta: nuevaEtiqueta,
                      diasEnMora: diasMoraMax,
                    },
                  });
                  resultado.notificacionesEnviadas++;
                } catch (err) {
                  this.logger.warn(
                    `[MORA] Error push cobrador ${cobrador.id}: ${mensajeDeError(err)}`,
                  );
                }
              }

              this.logger.log(
                `[MORA] 🔔 Notificado: ${nombreCliente} → ${nuevaEtiqueta} (${diasMoraMax} días)` +
                  (ruta ? ` | Ruta: ${ruta.nombre}` : ''),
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
    const { startDate: hoy } = getBogotaStartEndOfDay(new Date());

    /*
     * El endpoint admite COBRADOR y SUPERVISOR y el clienteId va en la URL:
     * sin este alcance cualquier cobrador leia la mora de cualquier cliente
     * —deuda, dias vencidos, riesgo— con solo conocer el id. Es el mismo
     * criterio con el que `clients.service` decide que clientes ve cada uno.
     */
    const rol = String(actor?.rol || '').toUpperCase();
    const alcance: Prisma.ClienteWhereInput =
      rol === 'COBRADOR' && actor?.id
        ? {
            asignacionesRuta: {
              some: {
                activa: true,
                OR: [
                  { cobradorId: actor.id },
                  { ruta: { cobradorId: actor.id } },
                ],
              },
            },
          }
        : rol === 'SUPERVISOR' && actor?.id
          ? {
              asignacionesRuta: {
                some: {
                  activa: true,
                  ruta: { supervisorId: actor.id },
                },
              },
            }
          : {};

    const cliente = await this.prisma.cliente.findFirst({
      where: { id: clienteId, ...alcance },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        nivelRiesgo: true,
        asignacionesRuta: {
          where: { activa: true },
          take: 1,
          select: {
            ruta: {
              select: {
                nombre: true,
                zona: true,
                cobrador: { select: { nombres: true, apellidos: true } },
              },
            },
          },
        },
        prestamos: {
          where: {
            estado: { in: ['ACTIVO', 'EN_MORA'] },
            eliminadoEn: null,
          },
          select: {
            numeroPrestamo: true,
            saldoPendiente: true,
            frecuenciaPago: true,
            cuotas: {
              where: this.filtroCuotasVencidas(hoy),
              orderBy: { fechaVencimiento: 'asc' },
              select: {
                fechaVencimiento: true,
                fechaVencimientoProrroga: true,
                monto: true,
                montoPagado: true,
              },
            },
          },
        },
      },
    });

    if (!cliente) return null;

    let diasMoraMax = 0;
    let cuotasVencidasTotal = 0;
    let montoVencidoTotal = 0;

    for (const p of cliente.prestamos) {
      cuotasVencidasTotal += p.cuotas.length;
      for (const c of p.cuotas) {
        const dias = calcularDiasMoraOperativos(
          c.fechaVencimientoProrroga ?? c.fechaVencimiento,
          hoy,
          p.frecuenciaPago,
        );
        if (dias > diasMoraMax) diasMoraMax = dias;
        montoVencidoTotal += Number(c.monto) - Number(c.montoPagado);
      }
    }

    const asignacion = cliente.asignacionesRuta[0];
    const ruta = asignacion?.ruta;

    return {
      clienteId,
      clienteNombre: `${cliente.nombres} ${cliente.apellidos}`,
      diasEnMora: diasMoraMax,
      nivelRiesgo: diasMoraMax > 0 ? nivelRiesgoPorDias(diasMoraMax) : 'VERDE',
      etiqueta: etiquetaMora(diasMoraMax),
      cuotasVencidas: cuotasVencidasTotal,
      montoVencido: montoVencidoTotal,
      ruta: ruta
        ? {
            nombre: ruta.nombre,
            zona: ruta.zona,
            cobrador: ruta.cobrador
              ? `${ruta.cobrador.nombres} ${ruta.cobrador.apellidos}`
              : 'Sin cobrador',
          }
        : null,
    };
  }
}
