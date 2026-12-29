import { Prisma } from '@prisma/client';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { aplicarCambioNivelRiesgo } from './mora-nivel-riesgo';
import { calcularDiasMoraOperativos } from './dias-mora-operativos';
import { getBogotaStartEndOfDay } from '../utils/date-utils';

/**
 * Umbrales de días en mora para cada nivel de mora.
 *
 * Mínimo    → 0 días (estado por defecto, sin retraso) → VERDE
 * Leve      → 1 a 2 días                              → VERDE
 * Precaución→ 3 a 4 días                              → AMARILLO
 * Moderado  → 5 a 7 días                              → AMARILLO
 * Crítico   → 8 o más días                            → ROJO
 */
export const MORA_THRESHOLDS = {
  LEVE: 1, // 1 día  → Leve, sigue en VERDE
  PRECAUCION: 3, // 3 días → Precaución, sube a AMARILLO
  MODERADO: 5, // 5 días → Moderado, sigue en AMARILLO
  CRITICO: 8, // 8+ días→ Crítico, sube a ROJO
};

/**
 * Etiqueta legible de mora según días vencidos.
 * "Mínimo" es el estado base (0 días = al día, siempre VERDE).
 */
export function etiquetaMora(dias: number): string {
  if (dias >= MORA_THRESHOLDS.CRITICO) return 'Crítico'; // 8+
  if (dias >= MORA_THRESHOLDS.MODERADO) return 'Moderado'; // 5-7
  if (dias >= MORA_THRESHOLDS.PRECAUCION) return 'Precaución'; // 3-4
  if (dias >= MORA_THRESHOLDS.LEVE) return 'Leve'; // 1-2
  return 'Mínimo'; // 0 días → siempre verde, estado base
}
/**
 * Nivel de riesgo del schema Prisma (VERDE / AMARILLO / ROJO) según días en mora.
 *
 * Exportada para que el cálculo DERIVADO del expediente del cliente use esta
 * misma escala y no una copia que se desincronice.
 */
export function nivelRiesgoPorDias(
  dias: number,
): 'VERDE' | 'AMARILLO' | 'ROJO' {
  if (dias >= MORA_THRESHOLDS.CRITICO) return 'ROJO'; // 8+
  if (dias >= MORA_THRESHOLDS.PRECAUCION) return 'AMARILLO'; // 3-7
  return 'VERDE'; // 0-2 → Mínimo / Leve, siguen en verde
}

/**
 * Determina el "nivel mora interno" (1-5) para detectar cambios de sub-nivel
 * aunque el nivelRiesgo del schema sea el mismo (ej: Precaución y Moderado son AMARILLO).
 */
export function nivelMoraNumerico(dias: number): number {
  if (dias >= MORA_THRESHOLDS.CRITICO) return 5; // Crítico
  if (dias >= MORA_THRESHOLDS.MODERADO) return 4; // Moderado
  if (dias >= MORA_THRESHOLDS.PRECAUCION) return 3; // Precaución
  if (dias >= MORA_THRESHOLDS.LEVE) return 2; // Leve
  return 1; // Mínimo
}
export type MoraDbClient = PrismaService | TransaccionPrisma;

type CreditoConMora = {
  frecuenciaPago?: string | null;
  cuotas: readonly {
    fechaVencimiento: Date;
    fechaVencimientoProrroga?: Date | null;
  }[];
};

// El llamador filtra las cuotas exigibles; la prórroga sustituye el vencimiento original.
export function diasMaximosDeMora(prestamos: readonly CreditoConMora[], hoy: Date) {
  let maximo = 0;
  for (const prestamo of prestamos) {
    for (const cuota of prestamo.cuotas) {
      const vencimiento = cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento;
      const dias = calcularDiasMoraOperativos(vencimiento, hoy, prestamo.frecuenciaPago);
      if (dias > maximo) maximo = dias;
    }
  }
  return maximo;
}

/**
 * Recalcula `Cliente.nivelRiesgo`, `diasEnMora` y `nivelMoraNotificado` desde
 * las cuotas exigibles de sus créditos vigentes — la MISMA cuenta que hace el
 * proceso de mora diario, pero para UN cliente y en el momento.
 *
 * La usa el proceso de mora por lotes (a través de `MoraService`) y también
 * las correcciones administrativas (fecha de cuota, edición del plan,
 * reapertura/baja de crédito), que cambian la mora al instante y no deben
 * esperar a la corrida de las 6 a. m.
 *
 * `db` puede ser la transacción que produjo el cambio: el recálculo queda
 * atómico con él y ve sus escrituras.
 */
export async function recalcularResumenMoraCliente(
  db: MoraDbClient,
  clienteId: string,
): Promise<{
  clienteId: string;
  diasEnMora: number;
  nivelRiesgo: 'VERDE' | 'AMARILLO' | 'ROJO';
  actualizado: boolean;
} | null> {
  if (!clienteId) return null;
  // Tolerante a dobles de prueba sin el delegado `cliente` (mismo criterio
  // que `auditoria-solicitud.ts`): sin delegado no hay resumen que tocar y la
  // operación que lo invocó no debe romperse por él.
  const delegadoCliente = (
    db as { cliente?: { findUnique?: unknown } }
  ).cliente;
  if (typeof delegadoCliente?.findUnique !== 'function') return null;

  const hoy = new Date();

  const cliente = await db.cliente.findUnique({
    where: { id: clienteId },
    select: {
      id: true,
      nivelRiesgo: true,
      nivelMoraNotificado: true,
      enListaNegra: true,
      prestamos: {
        where: {
          estado: { in: ['ACTIVO', 'EN_MORA'] },
          eliminadoEn: null,
        },
        select: {
          frecuenciaPago: true,
          cuotas: {
            where: filtroCuotasVencidas(db, hoy),
            select: {
              fechaVencimiento: true,
              fechaVencimientoProrroga: true,
            },
          },
        },
      },
    },
  });

  if (!cliente || cliente.enListaNegra) return null;

  const diasMoraMax = diasMaximosDeMora(cliente.prestamos, hoy);

  const nuevoNivel =
    diasMoraMax > 0 ? nivelRiesgoPorDias(diasMoraMax) : 'VERDE';

  const cambioRiesgo = cliente.nivelRiesgo !== nuevoNivel;

  // Esto corre despues de un pago o una correccion, donde el nivel de mora
  // solo puede bajar o moverse por la decision del administrador. Se guarda
  // SOLO la bajada: si se guardara una subida, el proceso de mora la tomaria
  // como ya conocida y nunca la notificaria. Un NULL se deja intacto para que
  // el proceso de mora lo siembre.
  const nuevoNivelMora = nivelMoraNumerico(diasMoraMax);
  const bajoNivelMora =
    cliente.nivelMoraNotificado != null &&
    nuevoNivelMora < cliente.nivelMoraNotificado;

  if (cambioRiesgo) {
    // El par update+auditoria va junto: dentro del tx del cambio quedan
    // atomicos con el; sueltos, una fila de auditoria nunca queda huerfana
    // ni un cambio de riesgo sin registro.
    await aplicarCambioNivelRiesgo(db, {
      clienteId: cliente.id,
      datosCliente: {
        nivelRiesgo: nuevoNivel,
        ultimaActualizacionRiesgo: new Date(),
        ...(bajoNivelMora ? { nivelMoraNotificado: nuevoNivelMora } : {}),
      },
      valoresAnteriores: {
        nivelRiesgo: cliente.nivelRiesgo,
        nivelMoraNotificado: cliente.nivelMoraNotificado,
      },
      valoresNuevos: {
        nivelRiesgo: nuevoNivel,
        nivelMoraNotificado: bajoNivelMora
          ? nuevoNivelMora
          : cliente.nivelMoraNotificado,
        diasEnMora: diasMoraMax,
      },
      cambios: { origen: 'RECALCULO_TRAS_PAGO' },
    });
  } else if (bajoNivelMora) {
    await db.cliente.update({
      where: { id: cliente.id },
      data: { nivelMoraNotificado: nuevoNivelMora },
    });
  }

  return {
    clienteId: cliente.id,
    diasEnMora: diasMoraMax,
    nivelRiesgo: nuevoNivel,
    actualizado: cliente.nivelRiesgo !== nuevoNivel,
  };
}

export function filtroCuotasVencidas(
  db: MoraDbClient,
  hoy: Date,
): Prisma.CuotaWhereInput {
  const { startDate } = getBogotaStartEndOfDay(hoy);
  return {
    estado: { in: ['PENDIENTE', 'PARCIAL', 'VENCIDA', 'PRORROGADA'] },
    monto: { gt: (db as PrismaService).cuota?.fields?.montoPagado ?? 0 },
    OR: [
      { fechaVencimientoProrroga: { lt: startDate } },
      { fechaVencimientoProrroga: null, fechaVencimiento: { lt: startDate } },
    ],
  };
}
