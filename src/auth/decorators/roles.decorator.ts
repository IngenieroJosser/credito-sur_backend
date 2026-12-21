import { SetMetadata } from '@nestjs/common';
import { RolUsuario } from '@prisma/client';

export const CLAVE_ROLES = 'roles';
export const Roles = (...roles: RolUsuario[]) =>
  SetMetadata(CLAVE_ROLES, roles);

/** Todos los roles: autenticado, sin restricción adicional de rol. */
export const TODOS_LOS_ROLES: RolUsuario[] = Object.values(RolUsuario);
