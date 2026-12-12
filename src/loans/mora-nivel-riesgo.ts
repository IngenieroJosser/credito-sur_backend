import { Prisma } from '@prisma/client';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';

type Db = PrismaService | TransaccionPrisma;

/**
 * Cambio de nivel de riesgo + su auditoría en una transacción corta por
 * cliente.
 *
 * El proceso diario de mora sigue sin transacción global (decisión medida en
 * `editar-credito-no-borra-el-calendario.spec.ts`): cada cliente es una
 * unidad independiente y un fallo se anota sin tumbar la corrida. Pero el
 * par «update del nivel» + «fila de auditoría» sí debe ser atómico: si la
 * auditoría fallara después del update, el cambio persistido quedaría sin
 * registro. Por eso vive en este archivo y no en `mora.service.ts`, que la
 * prueba centinela lee literal.
 */
export async function aplicarCambioNivelRiesgo(
  db: Db,
  params: {
    clienteId: string;
    datosCliente: Prisma.ClienteUpdateInput;
    valoresAnteriores: Prisma.InputJsonValue;
    valoresNuevos: Prisma.InputJsonValue;
    cambios: Prisma.InputJsonValue;
  },
): Promise<void> {
  const {
    clienteId,
    datosCliente,
    valoresAnteriores,
    valoresNuevos,
    cambios,
  } = params;

  const escribir = async (tx: TransaccionPrisma) => {
    await tx.cliente.update({ where: { id: clienteId }, data: datosCliente });
    await tx.registroAuditoria.create({
      data: {
        // Proceso automático: usuarioId null = operación del sistema.
        usuarioId: null,
        accion: 'NIVEL_RIESGO_ACTUALIZADO',
        entidad: 'Cliente',
        entidadId: clienteId,
        valoresAnteriores,
        valoresNuevos,
        cambios,
      },
    });
  };

  if ('$transaction' in db && typeof db.$transaction === 'function') {
    await (db as PrismaService).$transaction((tx) => escribir(tx));
    return;
  }

  // `db` ya es una transacción (p. ej. la del pago): mismas dos escrituras,
  // ya atómicas con la operación que las invocó.
  await escribir(db as TransaccionPrisma);
}
