import { Logger } from '@nestjs/common';

import {
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';
import { ROLES_QUE_ELIGEN_FECHA_EFECTIVA } from './fecha-efectiva';

/**
 * El plazo para que un cobro sin señal llegue solo, en un unico sitio.
 *
 * ── Por que es configurable y por que vive aqui ─────────────────────────────
 *
 * Son siete dias calendario por decision del negocio, pero el numero tenia que
 * poder cambiarse sin recompilar y sin buscarlo en cinco archivos. Se lee de
 * `OFFLINE_SYNC_MAX_DAYS` y se declara en `env.validation.ts`, asi que un valor
 * mal escrito se ve al arrancar y no el dia que un cobrador vuelve de una
 * semana sin cobertura.
 *
 * Es el MISMO numero para el servidor y para cualquier aviso de pantalla: si
 * hiciera falta en el frontend, se expone por endpoint, no se copia.
 */
export const DIAS_VENTANA_OFFLINE_POR_DEFECTO = 7;

const logger = new Logger('VentanaDeSincronizacion');

export function diasDeVentanaOffline(): number {
  const bruto = process.env.OFFLINE_SYNC_MAX_DAYS;
  if (!bruto) return DIAS_VENTANA_OFFLINE_POR_DEFECTO;

  const dias = Number.parseInt(bruto, 10);
  if (!Number.isFinite(dias) || dias < 1) {
    logger.warn(
      `OFFLINE_SYNC_MAX_DAYS="${bruto}" no es un numero de dias valido; ` +
        `se usan ${DIAS_VENTANA_OFFLINE_POR_DEFECTO}.`,
    );
    return DIAS_VENTANA_OFFLINE_POR_DEFECTO;
  }
  return dias;
}

/**
 * De donde sale la fecha efectiva de un pago. Son cuatro casos y hay que
 * distinguirlos, porque no se tratan igual.
 *
 *  EN_LINEA                   nadie eligio fecha, o es la de hoy. El caso
 *                             normal: el servidor la pone.
 *  OFFLINE_SINCRONIZADO       la estampo el dispositivo del cobrador al
 *                             recibir el dinero y llego dentro del plazo. Se
 *                             acepta: es la razon de ser del modo sin señal.
 *  ADMINISTRATIVO_RETROACTIVO un rol autorizado registro a mano una operacion
 *                             de un dia anterior. Se acepta sin plazo: es el
 *                             procedimiento para «lo de ayer se asienta hoy».
 *  FUERA_DE_PLAZO             viene de un dispositivo y la fecha es mas vieja
 *                             que el plazo. NO se descarta: se rechaza con 400
 *                             y el `syncManager` lo manda a `sync-conflicts`,
 *                             de donde un administrador lo revisa con el
 *                             payload completo delante. El dinero no se pierde.
 *
 * ── Por que se deduce del ROL y no de una bandera del cliente ──────────────
 *
 * Porque una bandera la escribe el dispositivo y el rol viene del token. El
 * cobrador no tiene en ninguna pantalla donde elegir una fecha efectiva
 * (`ROLES_QUE_ELIGEN_FECHA_EFECTIVA` no lo incluye, y el campo solo se dibuja
 * para quien si esta), asi que toda fecha anterior que llegue con su token es,
 * por construccion, la estampada por su telefono al encolar el pago. No hace
 * falta creerle nada al dispositivo salvo el instante, que es justamente lo
 * que el plazo acota.
 */
export type ClaseDeFechaEfectiva =
  | 'EN_LINEA'
  | 'OFFLINE_SINCRONIZADO'
  | 'ADMINISTRATIVO_RETROACTIVO'
  | 'FUERA_DE_PLAZO';

export function clasificarFechaEfectiva(params: {
  /** Lo que llego en el DTO: vacio significa «la pone el servidor». */
  rawFechaPago: string;
  fechaEfectiva: Date;
  rolActor?: string | null;
  ahora?: Date;
}): ClaseDeFechaEfectiva {
  const { rawFechaPago, fechaEfectiva, rolActor } = params;
  if (!rawFechaPago) return 'EN_LINEA';

  const ahora = params.ahora ?? new Date();
  const diaDeHoy = getBogotaDayKey(ahora);
  const diaEfectivo = getBogotaDayKey(fechaEfectiva);
  if (diaEfectivo >= diaDeHoy) return 'EN_LINEA';

  const puedeFechar = ROLES_QUE_ELIGEN_FECHA_EFECTIVA.includes(
    String(rolActor || '').toUpperCase(),
  );
  if (puedeFechar) return 'ADMINISTRATIVO_RETROACTIVO';

  const { startDate: inicioDelDiaEfectivo } =
    getBogotaStartEndOfDayFromKey(diaEfectivo);
  const { startDate: inicioDeHoy } = getBogotaStartEndOfDayFromKey(diaDeHoy);
  const diasDeAtraso = Math.round(
    (inicioDeHoy.getTime() - inicioDelDiaEfectivo.getTime()) / 86_400_000,
  );

  return diasDeAtraso > diasDeVentanaOffline()
    ? 'FUERA_DE_PLAZO'
    : 'OFFLINE_SINCRONIZADO';
}
