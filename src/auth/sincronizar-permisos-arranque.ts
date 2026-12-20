import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { RolUsuario } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CATALOGO_PERMISOS,
  PERMISOS_POR_ROL_DEFECTO,
} from '../prisma/catalogo-permisos';

/*
 * Sincronización de permisos al arranque — ADITIVA e idempotente.
 *
 * ── El problema que resuelve ──────────────────────────────────────────────
 *
 * La base de producción quedó con el catálogo de permisos incompleto: la
 * tabla `Permiso` no tiene las acciones navegables (`dashboard`, `clientes`,
 * `usuarios`, ...), así que `asignarPermisos` rechaza cualquier guardado con
 * «Uno o más permisos no existen en base de datos» y la matriz de usuarios
 * muestra a los ADMIN «sin permisos» — aunque el menú les funciona porque el
 * frontend tiene su propio catálogo estático y el guard deja pasar al
 * SUPER_ADMINISTRADOR sin consultar la base.
 *
 * ── Por qué aditiva y no el seed ──────────────────────────────────────────
 *
 * `seedRolesYPermisos` hace `rolPermiso.deleteMany` + `createMany`: correcto
 * en desarrollo, destructivo en producción, donde los roles pueden tener
 * permisos personalizados asignados desde la matriz. Aquí solo se CREA lo
 * que falta: permisos del catálogo que no existen, vínculos `rolPermiso`
 * que al rol le falten y la asignación `usuario → rol` que falte. Nunca
 * borra ni quita nada.
 *
 * Nunca lanza: un fallo aquí no puede tumbar el arranque del backend.
 */
@Injectable()
export class SincronizarPermisosArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(SincronizarPermisosArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await this.ejecutar();
    } catch (error) {
      this.logger.error(
        `Sincronización de permisos falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async ejecutar(): Promise<void> {
    /*
     * Verificación primero: si el catálogo ya está completo y cada rol de
     * sistema ya tiene sus permisos, no se escribe NADA. Así la
     * sincronización «corre una sola vez» en la práctica —los arranques
     * siguientes solo leen— pero sigue siendo autosanable: una base nueva
     * (despliegue desde cero) o un catálogo que crezca en el código vuelve a
     * detectarse incompleto y se completa solo. Un marcador permanente no
     * serviría: en una base nueva no existiría, y si el catálogo creciera
     * quedaría obsoleto.
     */
    const yaEstan = await this.prisma.permiso.findMany({
      select: { accion: true },
    });
    const accionesEnDb = new Set(yaEstan.map((p) => p.accion));
    const catalogoCompleto = CATALOGO_PERMISOS.every((p) =>
      accionesEnDb.has(p.accion),
    );

    if (catalogoCompleto) {
      const roles = await this.prisma.rol.findMany({
        where: { nombre: { in: Object.keys(PERMISOS_POR_ROL_DEFECTO) } },
        include: { permisos: { select: { permiso: { select: { accion: true } } } } },
      });
      const completo = roles.every((rol) => {
        const deseadas = PERMISOS_POR_ROL_DEFECTO[rol.nombre] ?? [];
        const tiene = new Set(rol.permisos.map((rp) => rp.permiso.accion));
        return deseadas.every((a) => a === 'all' || tiene.has(a));
      });
      if (completo && roles.length === Object.keys(PERMISOS_POR_ROL_DEFECTO).length) {
        this.logger.log('Permisos ya sincronizados: nada que hacer.');
        return;
      }
    }

    // 1. Permisos del catálogo: upsert por (modulo, accion), igual que el seed.
    for (const p of CATALOGO_PERMISOS) {
      await this.prisma.permiso.upsert({
        where: { modulo_accion: { modulo: p.modulo, accion: p.accion } },
        update: {
          nombre: p.nombre,
          descripcion: p.descripcion,
          icono: p.icono,
          ruta: p.ruta,
          orden: p.orden,
          esNavegable: p.esNavegable,
        },
        create: { ...p },
      });
    }

    const allPermisos = await this.prisma.permiso.findMany({
      select: { id: true, accion: true },
    });
    const idPorAccion = new Map(allPermisos.map((p) => [p.accion, p.id]));

    let rolesTocados = 0;
    let vinculosCreados = 0;
    let usuariosVinculados = 0;

    for (const [nombreRol, acciones] of Object.entries(PERMISOS_POR_ROL_DEFECTO)) {
      const rol = await this.prisma.rol.upsert({
        where: { nombre: nombreRol },
        update: {},
        create: { nombre: nombreRol, esSistema: true },
      });

      const idsDeseados = acciones.includes('all')
        ? allPermisos.map((p) => p.id)
        : acciones
            .map((a) => idPorAccion.get(a))
            .filter((id): id is string => Boolean(id));

      // Aditivo: solo los que faltan. `skipDuplicates` cubre la carrera.
      if (idsDeseados.length > 0) {
        const existentes = await this.prisma.rolPermiso.findMany({
          where: { rolId: rol.id, permisoId: { in: idsDeseados } },
          select: { permisoId: true },
        });
        const yaTiene = new Set(existentes.map((e) => e.permisoId));
        const faltantes = idsDeseados.filter((id) => !yaTiene.has(id));
        if (faltantes.length > 0) {
          const res = await this.prisma.rolPermiso.createMany({
            data: faltantes.map((permisoId) => ({ rolId: rol.id, permisoId })),
            skipDuplicates: true,
          });
          vinculosCreados += res.count;
          rolesTocados += 1;
        }
      }

      // Vínculo usuario → rol por el enum `rol` del usuario, igual que el seed.
      const usuarios = await this.prisma.usuario.findMany({
        where: { rol: nombreRol as RolUsuario },
        select: { id: true },
      });
      for (const u of usuarios) {
        await this.prisma.asignacionRolUsuario.upsert({
          where: { usuarioId_rolId: { usuarioId: u.id, rolId: rol.id } },
          create: { usuarioId: u.id, rolId: rol.id },
          update: {},
        });
        usuariosVinculados += 1;
      }
    }

    this.logger.log(
      `Permisos sincronizados: ${CATALOGO_PERMISOS.length} del catálogo, ` +
        `${vinculosCreados} vínculos rol-permiso agregados en ${rolesTocados} roles, ` +
        `${usuariosVinculados} usuarios vinculados a su rol.`,
    );
  }
}
