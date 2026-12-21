import { verify } from 'jsonwebtoken';
import { JWT_SESSION_TTL, jwtConstants } from './constants';

/**
 * Verificación de un token de sesión fuera de Passport.
 *
 * `JwtStrategy` verifica con la misma clave y el mismo tope de 8 h
 * (`JWT_SESSION_TTL`), aunque el token declare más. `RateLimitGuard` corre
 * antes que los guards de controlador y necesita saber de quién es la
 * petición para contar el cupo por usuario; antes verificaba por su cuenta
 * con `process.env.JWT_SECRET` y sin el tope, así que las dos comprobaciones
 * podían divergir. Aquí queda una sola forma de verificar el token.
 */
export interface TokenSesion {
  sub: string;
  nombres?: string;
  rol?: string;
  permisos?: string[];
  [claim: string]: unknown;
}

export function verificarTokenSesion(
  token: string | null | undefined,
): TokenSesion | null {
  const secreto = jwtConstants.secret;
  if (!secreto || !token) return null;

  try {
    const contenido = verify(token, secreto, { maxAge: JWT_SESSION_TTL });
    if (!contenido || typeof contenido === 'string') return null;
    if (typeof contenido.sub !== 'string' || !contenido.sub) return null;
    return contenido as unknown as TokenSesion;
  } catch {
    return null;
  }
}
