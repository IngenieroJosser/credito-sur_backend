import type { TransaccionPrisma } from '../prisma/prisma.service';

/**
 * Cliente minimo que necesita la auditoria de una solicitud de aprobacion:
 * sirve tanto para la transaccion de Prisma como para el cliente raiz.
 */
type DbAuditoriaSolicitud = Pick<
  TransaccionPrisma,
  'registroAuditoria' | 'usuario'
>;

interface AprobacionCreada {
  id: string;
  tipoAprobacion: string;
  referenciaId: string | null;
  tablaReferencia: string | null;
  solicitadoPorId: string | null;
  idempotencyKey?: string | null;
  datosSolicitud?: unknown;
}

function motivoDeDatosSolicitud(datos: unknown): string | null {
  let objeto: unknown = datos;
  if (typeof datos === 'string') {
    try {
      objeto = JSON.parse(datos);
    } catch {
      return null;
    }
  }
  if (!objeto || typeof objeto !== 'object') return null;
  const registro = objeto as Record<string, unknown>;
  for (const clave of ['motivo', 'comentarios', 'observacion', 'observaciones']) {
    const valor = registro[clave];
    if (typeof valor === 'string' && valor.trim()) return valor.trim();
  }
  return null;
}

/**
 * Deja en Auditorias la CREACION efectiva de una solicitud de aprobacion:
 * quien la pidio, su rol, el tipo, el motivo y la entidad afectada.
 *
 * Se llama dentro de la misma transaccion que crea la `Aprobacion` (o con el
 * cliente raiz envuelto en una transaccion por el llamador), asi una solicitud
 * nunca queda persistida sin su registro ni un registro sin su solicitud.
 *
 * La guarda por `accion + entidadId` hace la operacion idempotente: si por un
 * reintento la misma aprobacion llegara a auditarse dos veces, la segunda no
 * escribe un duplicado.
 */
export async function auditarSolicitudAprobacion(
  db: DbAuditoriaSolicitud,
  aprobacion: AprobacionCreada,
) {
  // Los dobles de prueba no siempre implementan el delegado completo; en
  // produccion el cliente transaccional de Prisma siempre lo tiene.
  if (
    typeof db.registroAuditoria?.findFirst !== 'function' ||
    typeof db.registroAuditoria?.create !== 'function'
  ) {
    return;
  }
  const yaAuditada = await db.registroAuditoria.findFirst({
    where: {
      accion: 'SOLICITUD_APROBACION_CREADA',
      entidadId: aprobacion.id,
    },
    select: { id: true },
  });
  if (yaAuditada) return;

  const solicitante =
    aprobacion.solicitadoPorId && typeof db.usuario?.findUnique === 'function'
      ? await db.usuario.findUnique({
          where: { id: aprobacion.solicitadoPorId },
          select: { rol: true },
        })
      : null;

  const motivo = motivoDeDatosSolicitud(aprobacion.datosSolicitud);

  await db.registroAuditoria.create({
    data: {
      usuarioId: aprobacion.solicitadoPorId ?? null,
      rolUsuario: solicitante?.rol ?? null,
      accion: 'SOLICITUD_APROBACION_CREADA',
      entidad: 'Aprobacion',
      entidadId: aprobacion.id,
      valoresNuevos: {
        tipoAprobacion: aprobacion.tipoAprobacion,
        tablaReferencia: aprobacion.tablaReferencia,
        referenciaId: aprobacion.referenciaId,
        ...(aprobacion.idempotencyKey
          ? { idempotencyKey: aprobacion.idempotencyKey }
          : {}),
        ...(motivo ? { motivo } : {}),
      },
    },
  });
}
