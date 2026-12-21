import 'reflect-metadata';
import { readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { RequestMethod, Type } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermisosGuard } from '../auth/guards/permisos.guard';
import { CLAVE_ROLES } from '../auth/decorators/roles.decorator';
import { CLAVE_PERMISOS } from '../auth/decorators/permisos.decorator';
import { CLAVE_PUBLICO } from '../auth/decorators/public.decorator';

/**
 * `RolesGuard` y `PermisosGuard` dejan pasar cualquier petición cuando el
 * endpoint no declara `@Roles()` / `@Permisos()`: olvidar el decorador compila,
 * arranca y responde 201 a cualquier usuario autenticado. Esta prueba recorre
 * todos los controladores y exige que cada operación de escritura de un
 * controlador protegido declare su regla o sea explícitamente pública.
 */

const METODOS_DE_ESCRITURA = new Set<RequestMethod>([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

function archivosControlador(dir: string): string[] {
  const encontrados: string[] = [];
  for (const entrada of readdirSync(dir)) {
    const ruta = join(dir, entrada);
    if (statSync(ruta).isDirectory()) {
      if (entrada === 'node_modules' || entrada === 'prisma') continue;
      encontrados.push(...archivosControlador(ruta));
    } else if (
      /\.controller\.ts$/.test(entrada) &&
      !/\.spec\.ts$/.test(entrada)
    ) {
      encontrados.push(ruta);
    }
  }
  return encontrados;
}

describe('Guards de autorización en operaciones de escritura', () => {
  it('toda escritura de un controlador con RolesGuard/PermisosGuard declara su regla o es @Publico', () => {
    const raiz = resolve(__dirname, '..');
    const faltantes: string[] = [];

    for (const archivo of archivosControlador(raiz)) {
      let modulo: Record<string, unknown>;
      try {
        modulo = require(archivo) as Record<string, unknown>;
      } catch {
        continue;
      }

      for (const [nombre, valor] of Object.entries(modulo)) {
        if (typeof valor !== 'function' || !nombre.endsWith('Controller')) {
          continue;
        }
        const controlador = valor as Type<unknown>;
        const guardsClase =
          (Reflect.getMetadata(GUARDS_METADATA, valor) as unknown[] | undefined) ??
          [];
        const usaRoles = guardsClase.includes(RolesGuard);
        const usaPermisos = guardsClase.includes(PermisosGuard);

        const rolesClase = Reflect.getMetadata(CLAVE_ROLES, valor) as
          | unknown[]
          | undefined;
        const permisosClase = Reflect.getMetadata(CLAVE_PERMISOS, valor) as
          | string[]
          | undefined;
        const publicoClase = Reflect.getMetadata(CLAVE_PUBLICO, valor) as
          | boolean
          | undefined;

        for (const metodo of Object.getOwnPropertyNames(
          controlador.prototype as object,
        )) {
          if (metodo === 'constructor') continue;
          const proto = controlador.prototype as Record<string, unknown>;
          const handler = proto[metodo];
          if (typeof handler !== 'function') continue;
          const verbo = Reflect.getMetadata(METHOD_METADATA, handler) as
            | RequestMethod
            | undefined;
          if (verbo === undefined || !METODOS_DE_ESCRITURA.has(verbo)) continue;

          const guardsHandler =
            (Reflect.getMetadata(GUARDS_METADATA, handler) as
              | unknown[]
              | undefined) ?? [];
          const usaRolesAqui = usaRoles || guardsHandler.includes(RolesGuard);
          const usaPermisosAqui =
            usaPermisos || guardsHandler.includes(PermisosGuard);
          if (!usaRolesAqui && !usaPermisosAqui) continue;

          const ruta = Reflect.getMetadata(PATH_METADATA, handler) as
            | string
            | undefined;
          const esPublico = Boolean(
            Reflect.getMetadata(CLAVE_PUBLICO, handler) ?? publicoClase,
          );
          if (esPublico) continue;

          const roles =
            (Reflect.getMetadata(CLAVE_ROLES, handler) as
              | unknown[]
              | undefined) ?? rolesClase;
          const permisos =
            (Reflect.getMetadata(CLAVE_PERMISOS, handler) as
              | string[]
              | undefined) ?? permisosClase;

          const declarado =
            (usaRolesAqui && Array.isArray(roles) && roles.length > 0) ||
            (usaPermisosAqui &&
              Array.isArray(permisos) &&
              permisos.length > 0);
          if (!declarado) {
            faltantes.push(
              `${nombre}.${metodo} (${RequestMethod[verbo]} /${ruta ?? ''})`,
            );
          }
        }
      }
    }

    expect(faltantes).toEqual([]);
  });
});
