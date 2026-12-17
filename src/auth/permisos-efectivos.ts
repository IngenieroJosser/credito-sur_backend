import { PrismaService } from '../prisma/prisma.service';
import type { Permiso } from '@prisma/client';

/**
 * Los permisos efectivos de un usuario, leídos de la base.
 *
 * ── Por qué existe ────────────────────────────────────────────────────────
 *
 * El cálculo estaba escrito solo dentro de `auth.service`, al firmar el token,
 * y `PermisosGuard` autorizaba con lo que el token traía. O sea que el token
 * era una CACHÉ de permisos con ocho horas de vida y sin forma de invalidarla:
 * revocarle un permiso a alguien no surtía efecto hasta que caducara su sesión
 * o volviera a entrar.
 *
 * El rol sí se leía de la base en cada petición —está escrito en
 * `jwt.strategy` y dice por qué: si a alguien se le baja de ADMIN a COBRADOR,
 * el cambio vale en la siguiente petición—. Los permisos granulares no
 * seguían esa regla.
 *
 * ── Qué protegen esos permisos ────────────────────────────────────────────
 *
 * Tres controladores los exigen hoy: `archivados` (recuperar clientes y
 * créditos borrados), `importaciones` (carga masiva) y `backup`, que descarga
 * la base entera. Ese último es el que convierte esto de incómodo en
 * relevante: un permiso revocado seguía sirviendo para bajarse un respaldo
 * completo durante las horas que le quedaran al token.
 *
 * ── Las dos fuentes, y por qué se suman ───────────────────────────────────
 *
 * Los permisos del ROL asignado y los PERSONALES del usuario. Se suman, no se
 * reemplazan: un permiso personal añade, no sustituye a los del rol. Es lo que
 * ya hacía el login y aquí se conserva igual, porque cambiarlo sería cambiar
 * quién puede hacer qué.
 */

/**
 * Un permiso, con TODOS sus campos.
 *
 * Es el tipo de Prisma a propósito. El primer intento declaró aquí una forma
 * recortada -id, accion, modulo, descripcion- y el login dejó de compilar: el
 * menú lateral usa además `esNavegable`, `icono`, `ruta`, `orden` y `nombre`.
 * Un tipo escrito a mano que se queda corto no protege de nada; solo obliga a
 * castear en el sitio donde falta.
 */
export type PermisoEfectivo = Permiso;

/**
 * Los permisos de un usuario, de las dos fuentes y sin repetir.
 *
 * Devuelve los objetos completos porque el login construye con ellos el menú
 * lateral; quien solo necesite las acciones tiene `accionesDePermisos`.
 */
export async function permisosEfectivosDeUsuario(
  prisma: PrismaService,
  usuarioId: string,
): Promise<PermisoEfectivo[]> {
  const [asignaciones, personales] = await Promise.all([
    prisma.asignacionRolUsuario.findMany({
      // Un rol archivado (eliminadoEn) ya no concede nada: sin este filtro,
      // "eliminar" un rol era solo cosmético y sus usuarios conservaban los
      // permisos —incluido el del respaldo completo— hasta quitarles la
      // asignación a mano.
      where: { usuarioId, rol: { eliminadoEn: null } },
      select: { rolId: true },
    }),
    prisma.asignacionPermisoUsuario.findMany({
      where: { usuarioId },
      include: { permiso: true },
    }),
  ]);

  const delRol = asignaciones.length
    ? await prisma.rolPermiso.findMany({
        where: { rolId: { in: asignaciones.map((a) => a.rolId) } },
        include: { permiso: true },
      })
    : [];

  const todos = [
    ...delRol.map((rp) => rp.permiso),
    ...personales.map((p) => p.permiso),
  ];

  // Sin repetir, por id.
  return todos.filter((p, i, arr) => arr.findIndex((x) => x.id === p.id) === i);
}

/** Solo las acciones, que es lo que comparan los guardias. */
export function accionesDePermisos(permisos: PermisoEfectivo[]): string[] {
  return [...new Set(permisos.map((p) => p.accion))];
}
