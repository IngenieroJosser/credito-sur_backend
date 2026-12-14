import type { UsuarioAutenticado } from '../common/types';
import type { TransaccionPrisma } from '../prisma/prisma.service';

export type ActorPermisos = Pick<UsuarioAutenticado, 'id' | 'rol'>;

export async function registrarPermisos(
  tx: TransaccionPrisma, actor: ActorPermisos, entidad: 'Rol' | 'Usuario',
  entidadId: string, antes: string[], despues: string[],
) {
  const anteriores = [...antes].sort((a, b) => a.localeCompare(b));
  const nuevos = [...despues].sort((a, b) => a.localeCompare(b));
  if (anteriores.length === nuevos.length && anteriores.every((v, i) => v === nuevos[i])) return;
  await tx.registroAuditoria.create({
    data: {
      accion: 'PERMISOS_ACTUALIZADOS', entidad, entidadId,
      usuarioId: actor.id, rolUsuario: actor.rol,
      valoresAnteriores: { permisos: anteriores },
      valoresNuevos: { permisos: nuevos },
    },
  });
}
