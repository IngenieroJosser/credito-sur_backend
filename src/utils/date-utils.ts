export type TimeFilterPeriod = 'today' | 'week' | 'month' | 'year' | 'custom';

export interface DateRange {
  startDate: Date;
  endDate: Date;
  days: number;
}

const BOGOTA_TZ = 'America/Bogota';

/**
 * Los formateadores, construidos UNA vez.
 *
 * `new Intl.DateTimeFormat(...)` es de lo mas caro que hay en JavaScript:
 * carga los datos de la zona y del idioma desde ICU. Estaban dentro de las
 * funciones, asi que se construia uno nuevo en cada llamada.
 *
 * Medido con 20.000 llamadas en este mismo equipo:
 *
 *     formateador nuevo cada vez: 1.237 ms  (61,9 us por llamada)
 *     reutilizando uno solo     :    95 ms  ( 4,8 us por llamada)
 *     13 veces mas rapido
 *
 * Y no es un microajuste: estas funciones son el reloj de todo el backend. El
 * listado de clientes con 5.024 clientes pasaba 1,48 s en su transformacion, y
 * de ahi la mayor parte eran estas llamadas —`calcularDiasMoraCliente` llama a
 * `getBogotaDayKey` dos veces por credito—. Lo mismo vale para los reportes,
 * la mora y los cierres de ruta.
 *
 * Son inmutables y sin estado, asi que compartirlos entre peticiones es
 * seguro: `format` y `formatToParts` no guardan nada entre llamadas.
 */
const FMT_PARTES_BOGOTA = new Intl.DateTimeFormat('en-CA', {
  timeZone: BOGOTA_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const FMT_DIA_SEMANA_BOGOTA = new Intl.DateTimeFormat('en-US', {
  timeZone: BOGOTA_TZ,
  weekday: 'short',
});

const FMT_FECHA_BOGOTA = new Intl.DateTimeFormat('es-CO', {
  timeZone: BOGOTA_TZ,
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
});

const FMT_FECHA_HORA_BOGOTA = new Intl.DateTimeFormat('es-CO', {
  timeZone: BOGOTA_TZ,
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

type BogotaParts = {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
};

const getBogotaPartsIntl = (date: Date): BogotaParts | null => {
  try {
    if (isNaN(date.getTime())) return null;
    const parts = FMT_PARTES_BOGOTA.formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    if (
      !map.year ||
      !map.month ||
      !map.day ||
      !map.hour ||
      !map.minute ||
      !map.second
    )
      return null;
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: map.hour,
      minute: map.minute,
      second: map.second,
    };
  } catch {
    return null;
  }
};

const pad2 = (n: number) => String(n).padStart(2, '0');

export function getBogotaWeekday(date: Date = new Date()): number {
  // 0=Domingo ... 6=Sábado
  const w = FMT_DIA_SEMANA_BOGOTA.format(date);
  const map: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return map[w] ?? 0;
}

const buildDateFromBogotaKey = (key: string, time: string): Date => {
  // La fecha resultante es un instante real (UTC) correspondiente a la hora Bogotá indicada.
  return new Date(`${key}T${time}-05:00`);
};

const shiftBogotaDayKey = (key: string, days: number): string => {
  const base = buildDateFromBogotaKey(key, '12:00:00.000');
  if (isNaN(base.getTime())) return '';
  const shifted = new Date(base.getTime() + days * 86_400_000);
  return getBogotaDayKey(shifted);
};

const getLastDayOfMonthKey = (year: number, month1to12: number): string => {
  const nextMonth = month1to12 === 12 ? 1 : month1to12 + 1;
  const nextYear = month1to12 === 12 ? year + 1 : year;
  const firstNextKey = `${nextYear}-${pad2(nextMonth)}-01`;
  const firstNextNoon = buildDateFromBogotaKey(firstNextKey, '12:00:00.000');
  const lastNoon = new Date(firstNextNoon.getTime() - 86_400_000);
  return getBogotaDayKey(lastNoon);
};

export function formatBogotaOffsetIso(date: Date): string {
  const p = getBogotaPartsIntl(date);
  if (!p) return '';
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000-05:00`;
}

export function formatBogotaDateTimeLocalInput(date: Date): string {
  const p = getBogotaPartsIntl(date);
  if (!p) return '';
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/**
 * Fecha en formato colombiano (d/m/aaaa) SIEMPRE en hora de Bogota.
 *
 * `toLocaleDateString('es-CO')` a secas usa el reloj del proceso, y en el
 * servidor ese reloj es UTC: todo lo registrado despues de las 7 p. m. de
 * Bogota ya es el dia siguiente en UTC y salia "corrido" un dia en los
 * reportes y las exportaciones.
 */
export function formatBogotaFecha(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return FMT_FECHA_BOGOTA.format(date);
}

/** Igual que `formatBogotaFecha` pero con la hora, para sellos de "generado el". */
export function formatBogotaFechaHora(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return FMT_FECHA_HORA_BOGOTA.format(date);
}

export function getBogotaDayKey(date: Date = new Date()): string {
  const parts = getBogotaPartsIntl(date);
  if (!parts) return '';
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Día y hora de Bogotá como `YYYY-MM-DD HH:mm`.
 *
 * Para los sellos de seguimiento (`[fecha · autor] texto` en `Prestamo.notas`):
 * dos operaciones el mismo día se distinguían solo por el orden en que se
 * leyeron, y el operador no podía saber a qué hora se hizo cada una. La llave
 * ISO primero para que `Date.parse` la siga ordenando; la hora en 24 h para
 * que no haya ambigüedad entre la mañana y la tarde.
 */
export function getBogotaDayKeyWithTime(date: Date = new Date()): string {
  const parts = getBogotaPartsIntl(date);
  if (!parts) return '';
  // Con hour12:false algunas versiones de ICU devuelven «24» para la medianoche.
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`;
}

export function parseBogotaDayKey(
  key: string,
): { year: number; month: number; day: number } | null {
  const m = /^\d{4}-\d{2}-\d{2}$/.exec(key);
  if (!m) return null;
  const [year, month, day] = key.split('-').map((n) => Number(n));
  if (!year || !month || !day) return null;
  return { year, month, day };
}

export function getBogotaStartEndOfDay(date: Date = new Date()): {
  startDate: Date;
  endDate: Date;
} {
  const key = getBogotaDayKey(date);
  return getBogotaStartEndOfDayFromKey(key);
}

export function getBogotaStartEndOfDayFromKey(key: string): {
  startDate: Date;
  endDate: Date;
} {
  const parsed = parseBogotaDayKey(key);
  if (!parsed) {
    return getBogotaStartEndOfDay(new Date());
  }
  return {
    startDate: buildDateFromBogotaKey(key, '00:00:00.000'),
    endDate: buildDateFromBogotaKey(key, '23:59:59.999'),
  };
}

export function calculateDateRange(
  period: TimeFilterPeriod,
  customStart?: string,
  customEnd?: string,
): DateRange {
  const now = new Date();
  let startDate: Date;
  let endDate: Date;

  switch (period) {
    case 'today':
      ({ startDate, endDate } = getBogotaStartEndOfDay(now));
      break;
    case 'week':
      {
        const nowKey = getBogotaDayKey(now);
        const weekday = getBogotaWeekday(now); // 0=dom
        const startKey = shiftBogotaDayKey(nowKey, -weekday);
        const endKey = shiftBogotaDayKey(startKey, 6);
        startDate = getBogotaStartEndOfDayFromKey(startKey).startDate;
        endDate = getBogotaStartEndOfDayFromKey(endKey).endDate;
      }
      break;
    case 'month':
      {
        const parts = getBogotaPartsIntl(now);
        const y = Number(parts?.year || 0);
        const m = Number(parts?.month || 0);
        const startKey = `${y}-${pad2(m)}-01`;
        const endKey = getLastDayOfMonthKey(y, m);
        startDate = getBogotaStartEndOfDayFromKey(startKey).startDate;
        endDate = getBogotaStartEndOfDayFromKey(endKey).endDate;
      }
      break;
    case 'year':
      {
        const parts = getBogotaPartsIntl(now);
        const y = Number(parts?.year || 0);
        const startKey = `${y}-01-01`;
        const endKey = `${y}-12-31`;
        startDate = getBogotaStartEndOfDayFromKey(startKey).startDate;
        endDate = getBogotaStartEndOfDayFromKey(endKey).endDate;
      }
      break;
    case 'custom':
      {
        const startKey =
          customStart && /^\d{4}-\d{2}-\d{2}$/.test(customStart)
            ? customStart
            : getBogotaDayKey(now);
        const endKey =
          customEnd && /^\d{4}-\d{2}-\d{2}$/.test(customEnd)
            ? customEnd
            : getBogotaDayKey(now);
        const s = getBogotaStartEndOfDayFromKey(startKey);
        const e = getBogotaStartEndOfDayFromKey(endKey);
        startDate = s.startDate;
        endDate = e.endDate;
      }
      break;
    default: {
      const parts = getBogotaPartsIntl(now);
      const y = Number(parts?.year || 0);
      const m = Number(parts?.month || 0);
      const startKey = `${y}-${pad2(m)}-01`;
      const endKey = getLastDayOfMonthKey(y, m);
      startDate = getBogotaStartEndOfDayFromKey(startKey).startDate;
      endDate = getBogotaStartEndOfDayFromKey(endKey).endDate;
    }
  }

  // Asegurar que las fechas sean válidas
  if (isNaN(startDate.getTime())) startDate = new Date();
  if (isNaN(endDate.getTime())) endDate = new Date();

  // Calcular diferencia en días
  const timeDiff = endDate.getTime() - startDate.getTime();
  const days = Math.ceil(timeDiff / (1000 * 3600 * 24)) + 1;

  return { startDate, endDate, days };
}

/**
 * Un importe en pesos colombianos, para el texto que acaba en pantalla.
 *
 * ── Dos cosas que estaban mal ───────────────────────────────────────────────
 *
 * Esta funcion formateaba en `es-PY` con moneda `PYG`: guaranies paraguayos,
 * en una financiera colombiana. No se habia notado porque no la llamaba
 * NADIE —barrido sobre `src/`: cero usos fuera de este archivo—, asi que era
 * codigo muerto esperando a que alguien lo usara y metiera la moneda de otro
 * pais en un asiento contable.
 *
 * Y lo que si se veia: las descripciones de los asientos de inventario se
 * armaban pegando el numero crudo detras del simbolo, sin separadores. En el
 * panel contable, al pasar el raton por un movimiento, salia «5 und a
 * $597995», que hay que contar con el dedo para leer.
 *
 * Lo que NO hace esto: reescribir las descripciones ya guardadas. Son el
 * texto de un asiento contable, y corregir registros pasados es peor que un
 * numero mal separado.
 */
/*
 * En el ambito del modulo como los demas. No por rendimiento: los 13 sitios
 * que la llaman lo hacen una vez cada uno, para la descripcion de un asiento,
 * y ninguno esta en un bucle; cambiarlo no mueve ninguna cifra. Es para que la
 * centinela de `fechas-sin-formateador-por-llamada.spec.ts` no necesite una
 * excepcion precisamente en este archivo, que es donde vive la regla.
 */
const FMT_PESOS = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

export function formatCurrency(amount: number): string {
  return FMT_PESOS.format(Number.isFinite(amount) ? amount : 0);
}
