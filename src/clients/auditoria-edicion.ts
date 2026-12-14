import { Cliente, Prisma, RolUsuario } from '@prisma/client';
import type { TransaccionPrisma } from '../prisma/prisma.service';

// Lista cerrada: nunca copiar el DTO, documentos adjuntos o URLs al registro.
const CAMPOS = [
  'dni', 'nombres', 'apellidos', 'telefono', 'correo', 'direccion', 'referencia',
  'referencia1Nombre', 'referencia1Telefono', 'referencia2Nombre', 'referencia2Telefono',
  'nivelRiesgo', 'puntaje', 'enListaNegra', 'razonListaNegra', 'estadoAprobacion',
] as const;

export async function auditarEdicionCliente(
  tx: TransaccionPrisma,
  actor: { id: string; rol?: RolUsuario },
  anterior: Cliente,
  nuevo: Cliente,
  origen: 'PATCH' | 'PUT' | 'REENVIO' | 'APROBACION',
  archivos?: { anteriores: string[]; nuevos: string[] },
) {
  const antes: Record<string, Prisma.InputJsonValue | null> = {};
  const despues: Record<string, Prisma.InputJsonValue | null> = {};
  for (const campo of CAMPOS) {
    if (anterior[campo] === nuevo[campo]) continue;
    antes[campo] = anterior[campo] ?? null;
    despues[campo] = nuevo[campo] ?? null;
  }
  if (archivos && (archivos.anteriores.length || archivos.nuevos.length)) {
    antes.archivos = archivos.anteriores;
    despues.archivos = archivos.nuevos;
  }
  const campos = Object.keys(antes);
  if (!campos.length) return;

  const rol = actor.rol ?? (await tx.usuario.findUniqueOrThrow({
    where: { id: actor.id }, select: { rol: true },
  })).rol;
  await tx.registroAuditoria.create({
    data: {
      accion: 'ACTUALIZAR_CLIENTE',
      entidad: 'Cliente',
      entidadId: anterior.id,
      usuarioId: actor.id,
      rolUsuario: rol,
      valoresAnteriores: antes,
      valoresNuevos: despues,
      cambios: { campos, origen, versionAnterior: anterior.version, versionNueva: nuevo.version },
    },
  });
}

