import {
  Injectable,
  CanActivate,
  ExecutionContext,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolUsuario } from '@prisma/client';
import { CLAVE_PERMISOS } from '../decorators/permisos.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import {
  accionesDePermisos,
  permisosEfectivosDeUsuario,
} from '../permisos-efectivos';

interface UsuarioEnRequest {
  user?: {
    id?: string;
    rol?: RolUsuario;
    permisos?: string[];
  };
}

/**
 * Autoriza por permiso granular, leyéndolo de la BASE y no del token.
 *
 * ── Lo que pasaba ─────────────────────────────────────────────────────────
 *
 * Esto comparaba contra `usuario.permisos`, que `jwt.strategy` copiaba del
 * token (`payload.permisos`). El token se firma al iniciar sesión y vive ocho
 * horas, así que era una caché de permisos sin forma de invalidarla:
 * revocarle un permiso a alguien no surtía efecto hasta que su sesión
 * caducara o volviera a entrar.
 *
 * El rol ya se leía de la base en cada petición por esta misma razón —está
 * explicado en `jwt.strategy`—, pero los permisos granulares no seguían la
 * regla.
 *
 * Importa por lo que protegen: `archivados` (recuperar clientes y créditos
 * borrados), `importaciones` (carga masiva) y `backup`, que descarga la base
 * entera. Un permiso de respaldo revocado seguía sirviendo durante las horas
 * que le quedaran al token.
 *
 * ── Por qué no cuesta una consulta en cada petición ───────────────────────
 *
 * La consulta solo se hace cuando el endpoint declara `@Permisos(...)`, que
 * hoy son tres controladores. Para todo lo demás este guardia sigue saliendo
 * en la primera línea sin tocar la base.
 *
 * ── Ante un fallo, NIEGA ──────────────────────────────────────────────────
 *
 * Si la consulta falla, no se autoriza. Caer al token sería dejar abierta
 * justo la puerta que esto cierra, y dejar pasar sin comprobar sería peor.
 */
@Injectable()
export class PermisosGuard implements CanActivate {
  private readonly logger = new Logger('PermisosGuard');

  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permisosRequeridos = this.reflector.getAllAndOverride<string[]>(
      CLAVE_PERMISOS,
      [context.getHandler(), context.getClass()],
    );

    // Sin permisos declarados no se consulta nada.
    if (!permisosRequeridos || permisosRequeridos.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<UsuarioEnRequest>();
    const usuario = request.user;

    if (!usuario || !usuario.rol) {
      return false;
    }

    if (usuario.rol === RolUsuario.SUPER_ADMINISTRADOR) {
      return true;
    }

    if (!usuario.id) {
      /*
       * Sin id no se puede comprobar en la base. Antes aquí se habría usado la
       * lista del token; ahora se niega, porque el objetivo de este cambio es
       * que el token no decida.
       */
      this.logger.warn(
        'Peticion sin id de usuario en un endpoint con permisos',
      );
      return false;
    }

    let permisosUsuario: string[];
    try {
      permisosUsuario = accionesDePermisos(
        await permisosEfectivosDeUsuario(this.prisma, usuario.id),
      );
    } catch (error) {
      this.logger.error(
        'No se pudieron leer los permisos; se niega el acceso',
        error instanceof Error ? error.stack : String(error),
      );
      return false;
    }

    return permisosRequeridos.every((p) => permisosUsuario.includes(p));
  }
}
