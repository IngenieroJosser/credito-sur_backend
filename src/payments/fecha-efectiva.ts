/**
 * Quien puede registrar una operacion con FECHA EFECTIVA anterior a hoy.
 *
 * Es el espejo de `lib/pagos/fecha-efectiva.ts` en el frontend, que decide a
 * quien se le dibuja el campo. Aqui es donde se decide de verdad: la pantalla
 * solo evita ofrecer algo que iba a fallar.
 *
 * El cobrador no esta, y es deliberado. No le hace falta -sin señal se le
 * estampa la fecha del momento en que recibio el dinero- y seria la forma mas
 * facil de mover dinero de un cierre de caja a otro. Lo que llegue con su token
 * fechado hacia atras se trata como lo que es, un pago sincronizado, y se le
 * aplica el plazo de `ventana-de-sincronizacion.ts`.
 */
import { RolUsuario } from '@prisma/client';

export const ROLES_QUE_ELIGEN_FECHA_EFECTIVA: readonly string[] = [
  RolUsuario.SUPER_ADMINISTRADOR,
  RolUsuario.ADMIN,
  RolUsuario.COORDINADOR,
  RolUsuario.SUPERVISOR,
];

export const puedeElegirFechaEfectiva = (rol?: string | null): boolean =>
  ROLES_QUE_ELIGEN_FECHA_EFECTIVA.includes(String(rol || '').toUpperCase());
