import { ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { CLAVE_PUBLICO } from '../decorators/public.decorator';

/**
 * Guard de sesión por JWT.
 *
 * `@Publico()` deja de ser decorativo: antes nadie leía `CLAVE_PUBLICO`, así
 * que los endpoints de login solo eran públicos porque su controlador no
 * llevaba este guard. Si mañana el guard se aplica de forma global, el
 * decorador es lo que exime a esas rutas; sin esta lectura, el login quedaría
 * cerrado.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const esPublico = this.reflector.getAllAndOverride<boolean>(CLAVE_PUBLICO, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (esPublico) return true;
    return super.canActivate(context);
  }
}
