/**
 * El plazo de los cobros sin señal: siete dias, configurables, y nada se pierde.
 *
 * ── La regla del negocio ────────────────────────────────────────────────────
 *
 * Un cobro hecho sin cobertura tiene siete dias calendario para llegar solo.
 * Pasado el plazo NO se descarta: se rechaza con 400, `syncManager` lo manda a
 * `POST /sync-conflicts/report-failed` con el payload completo y queda
 * PENDIENTE para que un administrador lo autorice. El dinero no desaparece.
 *
 * ── Los cuatro casos que el backend tiene que distinguir ────────────────────
 *
 * Y que se deducen del ROL del token, no de una bandera que escriba el
 * telefono: el cobrador no tiene en ninguna pantalla donde elegir una fecha
 * efectiva, asi que toda fecha anterior con su token es la que estampo su
 * dispositivo al encolar.
 */
import {
  DIAS_VENTANA_OFFLINE_POR_DEFECTO,
  clasificarFechaEfectiva,
  diasDeVentanaOffline,
} from './ventana-de-sincronizacion';

/** Mediodia de Bogota del dia indicado, para no pisar el cambio de dia. */
const diaBogota = (iso: string) => new Date(`${iso}T12:00:00.000-05:00`);

const HOY = diaBogota('2026-12-09');
const hace = (dias: number) => new Date(HOY.getTime() - dias * 86_400_000);

const clasificar = (rol: string, fecha: Date) =>
  clasificarFechaEfectiva({
    rawFechaPago: fecha.toISOString(),
    fechaEfectiva: fecha,
    rolActor: rol,
    ahora: HOY,
  });

describe('el plazo de los cobros sin señal', () => {
  const guardado = process.env.OFFLINE_SYNC_MAX_DAYS;
  afterEach(() => {
    if (guardado === undefined) delete process.env.OFFLINE_SYNC_MAX_DAYS;
    else process.env.OFFLINE_SYNC_MAX_DAYS = guardado;
  });

  it('son siete dias por defecto', () => {
    delete process.env.OFFLINE_SYNC_MAX_DAYS;
    expect(diasDeVentanaOffline()).toBe(7);
    expect(DIAS_VENTANA_OFFLINE_POR_DEFECTO).toBe(7);
  });

  it('se configuran por entorno, sin recompilar', () => {
    process.env.OFFLINE_SYNC_MAX_DAYS = '3';
    expect(diasDeVentanaOffline()).toBe(3);
  });

  it('un valor sin sentido no rompe el cobro: avisa y usa el de siempre', () => {
    process.env.OFFLINE_SYNC_MAX_DAYS = 'una semana';
    expect(diasDeVentanaOffline()).toBe(DIAS_VENTANA_OFFLINE_POR_DEFECTO);
    process.env.OFFLINE_SYNC_MAX_DAYS = '0';
    expect(diasDeVentanaOffline()).toBe(DIAS_VENTANA_OFFLINE_POR_DEFECTO);
  });
});

describe('de donde sale la fecha efectiva de un pago', () => {
  it('sin fecha en el cuerpo, la pone el servidor', () => {
    expect(
      clasificarFechaEfectiva({
        rawFechaPago: '',
        fechaEfectiva: HOY,
        rolActor: 'COBRADOR',
        ahora: HOY,
      }),
    ).toBe('EN_LINEA');
  });

  it('la fecha de hoy es un cobro en linea, venga de quien venga', () => {
    expect(clasificar('COBRADOR', HOY)).toBe('EN_LINEA');
    expect(clasificar('ADMIN', HOY)).toBe('EN_LINEA');
  });

  it('el cobrador de ayer es un cobro sincronizado', () => {
    expect(clasificar('COBRADOR', hace(1))).toBe('OFFLINE_SINCRONIZADO');
  });

  it('el cobrador de hace siete dias todavia entra solo', () => {
    expect(clasificar('COBRADOR', hace(7))).toBe('OFFLINE_SINCRONIZADO');
  });

  it('el cobrador de hace ocho dias va a revision', () => {
    expect(clasificar('COBRADOR', hace(8))).toBe('FUERA_DE_PLAZO');
  });

  it('el plazo configurado manda sobre el de siempre', () => {
    const guardado = process.env.OFFLINE_SYNC_MAX_DAYS;
    process.env.OFFLINE_SYNC_MAX_DAYS = '2';
    try {
      expect(clasificar('COBRADOR', hace(2))).toBe('OFFLINE_SINCRONIZADO');
      expect(clasificar('COBRADOR', hace(3))).toBe('FUERA_DE_PLAZO');
    } finally {
      if (guardado === undefined) delete process.env.OFFLINE_SYNC_MAX_DAYS;
      else process.env.OFFLINE_SYNC_MAX_DAYS = guardado;
    }
  });

  it('los roles autorizados fechan hacia atras sin plazo: es el procedimiento administrativo', () => {
    for (const rol of [
      'SUPER_ADMINISTRADOR',
      'ADMIN',
      'COORDINADOR',
      'SUPERVISOR',
    ]) {
      expect(clasificar(rol, hace(40))).toBe('ADMINISTRATIVO_RETROACTIVO');
    }
  });

  it('los roles que no fechan quedan todos sujetos al plazo', () => {
    for (const rol of ['COBRADOR', 'CONTADOR', 'PUNTO_DE_VENTA', '']) {
      expect(clasificar(rol, hace(40))).toBe('FUERA_DE_PLAZO');
    }
  });
});
