import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  EstadoCuota,
  EstadoPrestamo,
  EstadoSincronizacion,
  FrecuenciaPago,
  Prisma,
  RolUsuario,
} from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type { UsuarioAutenticado } from '../common/types';
import type { PrismaService } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import { leerFechaDeEdicion } from './edicion-plan-con-historial';
import { estadoEfectivoCredito } from './loans.service';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';

/*
 * Corrección exclusivamente de calendario para créditos de carga
 * histórica.
 *
 * El importador anterior generó cronogramas con intervalos equivocados
 * (quincenas de 15 días en vez de 14). Corregirlos cuota a cuota es
 * inviable y el editor de plan no sirve: `proyectarCuotasRestantes`
 * exige al menos una cuota futura sin proteger y estas carteras las
 * tienen todas cubiertas por abonos históricos.
 *
 * Este modo reescribe SOLO `fechaVencimiento` (y el `estado` derivado)
 * de cada cuota, conservando íntegros: numeración e identidad, capital,
 * intereses, abonos históricos, pagos reales, DetallePago, comprobantes,
 * prórrogas, saldos y cualquier otro dato financiero. No genera
 * asientos, transacciones ni movimientos de caja.
 *
 * Se excluyen los créditos con condiciones especiales (prórrogas,
 * cargos de mora, solicitudes pendientes) que requieren revisión
 * individual.
 */

const CLAVES_PROHIBIDAS = [
  'monto',
  'precioPactado',
  'cuotaInicial',
  'tasaInteres',
  'tipoAmortizacion',
  'plazoMeses',
  'productoId',
  'correccionesCuotas',
  'tratamientoExcedente',
  'fechaSiguienteCuota',
] as const;

const TIPOS_REVISION_PENDIENTE = [
  'PAGO_TRANSFERENCIA',
  'REPROGRAMACION_CUOTA',
  'PRORROGA_PAGO',
  'BAJA_POR_PERDIDA',
] as const;

export async function editarSoloCalendario(
  prisma: PrismaService,
  id: string,
  cambios: EditarPlanAdministrativoDto,
  actor: UsuarioAutenticado,
  confirmar?: ConfirmarPlanAdministrativoDto,
) {
  if (
    actor.rol !== RolUsuario.ADMIN &&
    actor.rol !== RolUsuario.SUPER_ADMINISTRADOR
  ) {
    throw new ForbiddenException(
      'Esta edición del plan solo está disponible para la administración.',
    );
  }
  for (const clave of CLAVES_PROHIBIDAS) {
    if (cambios[clave] !== undefined) {
      throw new BadRequestException(
        'La corrección de calendario no admite cambios de capital, precio, inicial, tasa, método, plazo, artículo ni corrección de cuotas. Use el editor de plan para eso.',
      );
    }
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        if (confirmar)
          await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
        const credito = await tx.prestamo.findFirst({
          where: { id, eliminadoEn: null },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
        if (!credito) throw new NotFoundException('Crédito no encontrado.');
        if (cambios.version !== credito.version) {
          throw new ConflictException(
            'El crédito cambió. Vuelva a abrir el expediente para editarlo.',
          );
        }
        if (!credito.cargaHistoricaEn) {
          throw new BadRequestException(
            'La corrección de calendario completo está disponible para créditos de carga histórica.',
          );
        }
        if (
          credito.estado !== EstadoPrestamo.ACTIVO &&
          credito.estado !== EstadoPrestamo.EN_MORA
        ) {
          throw new BadRequestException(
            'Para corregir el calendario de un crédito cerrado se requiere autorizar su reapertura y conciliar su cierre.',
          );
        }
        if (!credito.cuotas.length) {
          throw new BadRequestException('El crédito no tiene cuotas.');
        }
        if (
          credito.cuotas.some(
            (c) => c.extensionId || c.fechaVencimientoProrroga,
          )
        ) {
          throw new BadRequestException(
            'El crédito tiene prórrogas o reprogramaciones: su calendario se corrige caso por caso desde el expediente.',
          );
        }
        if (
          credito.cuotas.some((c) => Number(c.montoInteresMora) !== 0)
        ) {
          throw new BadRequestException(
            'El crédito tiene cargos de mora registrados: revise su calendario caso por caso.',
          );
        }
        const revisionPendiente = await tx.aprobacion.findFirst({
          where: {
            estado: 'PENDIENTE',
            referenciaId: {
              in: [id, ...credito.cuotas.map((c) => c.id)],
            },
            tipoAprobacion: { in: [...TIPOS_REVISION_PENDIENTE] },
          },
          select: { id: true },
        });
        if (revisionPendiente) {
          throw new BadRequestException(
            'Resuelva primero el pago por transferencia o la solicitud pendiente de revisión.',
          );
        }
        if (
          cambios.cantidadCuotas !== undefined &&
          cambios.cantidadCuotas !== credito.cuotas.length
        ) {
          throw new BadRequestException(
            'La corrección de calendario conserva el número de cuotas del crédito.',
          );
        }
        const inicio =
          leerFechaDeEdicion(cambios.fechaInicio) ?? credito.fechaInicio;
        const primerCobro = leerFechaDeEdicion(cambios.fechaPrimerCobro);
        if (!primerCobro) {
          throw new BadRequestException(
            'Indique la fecha del primer vencimiento contractual.',
          );
        }
        if (getBogotaDayKey(primerCobro) < getBogotaDayKey(inicio)) {
          throw new BadRequestException(
            'El primer vencimiento no puede ser anterior al inicio del crédito.',
          );
        }
        const frecuencia =
          (cambios.frecuenciaPago as FrecuenciaPago | undefined) ??
          credito.frecuenciaPago;
        const hoy = getBogotaDayKey();

        const nuevas = credito.cuotas.map((cuota, indice) => {
          const fechaVencimiento = calcularFechaVencimiento(
            primerCobro,
            indice + 1,
            frecuencia,
          );
          const estado =
            cuota.estado === EstadoCuota.PAGADA ||
            cuota.estado === EstadoCuota.PARCIAL ||
            cuota.estado === EstadoCuota.PRORROGADA
              ? cuota.estado
              : getBogotaDayKey(fechaVencimiento) < hoy
                ? EstadoCuota.VENCIDA
                : EstadoCuota.PENDIENTE;
          return { cuota, fechaVencimiento, estado };
        });
        for (let i = 1; i < nuevas.length; i++) {
          if (
            getBogotaDayKey(nuevas[i].fechaVencimiento)! <=
            getBogotaDayKey(nuevas[i - 1].fechaVencimiento)!
          ) {
            throw new BadRequestException(
              'Las fechas propuestas no quedan en orden creciente.',
            );
          }
        }
        const fechasCambiadas = nuevas.filter(
          (n) =>
            getBogotaDayKey(n.fechaVencimiento) !==
              getBogotaDayKey(n.cuota.fechaVencimiento) ||
            n.estado !== n.cuota.estado,
        );
        if (!fechasCambiadas.length) {
          throw new BadRequestException(
            'El calendario propuesto es igual al registrado.',
          );
        }
        const vencidas = nuevas.filter(
          (n) =>
            n.estado !== EstadoCuota.PAGADA &&
            Number(n.cuota.monto) > Number(n.cuota.montoPagado) &&
            getBogotaDayKey(n.fechaVencimiento) < hoy,
        ).length;
        const estadoNuevo = estadoEfectivoCredito(credito.estado, vencidas);
        const fechaFin = nuevas.reduce(
          (max, n) => (n.fechaVencimiento > max ? n.fechaVencimiento : max),
          nuevas[0].fechaVencimiento,
        );

        const filaCuota = (c: (typeof credito.cuotas)[number]) => ({
          id: c.id,
          numeroCuota: c.numeroCuota,
          fechaVencimiento: c.fechaVencimiento.toISOString(),
          fechaVencimientoProrroga: c.fechaVencimientoProrroga?.toISOString() ?? null,
          monto: Number(c.monto),
          montoPagado: Number(c.montoPagado),
          estado: c.estado,
        });
        const condicionesAnteriores = {
          estado: credito.estado,
          frecuencia: credito.frecuenciaPago,
          cantidadCuotas: credito.cantidadCuotas,
          fechaInicio: credito.fechaInicio.toISOString(),
          fechaPrimerCobro: credito.fechaPrimerCobro?.toISOString() ?? null,
          fechaFin: credito.fechaFin?.toISOString() ?? null,
          notas: credito.notas,
        };
        const condicionesNuevas = {
          estado: estadoNuevo,
          frecuencia,
          cantidadCuotas: credito.cantidadCuotas,
          fechaInicio: inicio.toISOString(),
          fechaPrimerCobro: primerCobro.toISOString(),
          fechaFin: fechaFin.toISOString(),
          notas: cambios.notas ?? credito.notas,
        };
        const huella = huellaSnapshot({
          id,
          version: credito.version,
          soloCalendario: true,
          antes: {
            ...condicionesAnteriores,
            cuotas: credito.cuotas.map(filaCuota),
          },
          despues: {
            ...condicionesNuevas,
            cuotas: nuevas.map((n) => ({
              ...filaCuota(n.cuota),
              fechaVencimiento: n.fechaVencimiento.toISOString(),
              estado: n.estado,
            })),
          },
        });
        const interesTotal = Number(credito.interesTotal);
        const resultado = {
          huella,
          interesTotal,
          totalFinal:
            Number(credito.monto) +
            interesTotal -
            Number(credito.interesCondonado),
          cuotaProyectada: null,
          plazoInteresMeses: null,
          cuotas: nuevas.map((n) => ({
            numeroCuota: n.cuota.numeroCuota,
            fechaVencimiento: n.fechaVencimiento,
            monto: Number(n.cuota.monto),
            montoCapital: Number(n.cuota.montoCapital),
            montoInteres: Number(n.cuota.montoInteres),
            montoPagado: Number(n.cuota.montoPagado),
          })),
          cuotasConservadas: nuevas.length,
          saldoPendiente: Number(credito.saldoPendiente),
          pagado: Number(credito.totalPagado),
          estadoPropuesto: estadoNuevo,
          ajusteCartera: null,
          ajusteVenta: null,
          cambioArticulo: null,
          ajusteCorreccion: null,
          correccionesCuotas: [],
          excedente: null,
          calendario: {
            antes: condicionesAnteriores,
            despues: condicionesNuevas,
          },
          fechasCambiadas: fechasCambiadas.map((n) => ({
            cuotaId: n.cuota.id,
            numeroCuota: n.cuota.numeroCuota,
            antes: n.cuota.fechaVencimiento.toISOString(),
            despues: n.fechaVencimiento.toISOString(),
            estadoAntes: n.cuota.estado,
            estadoDespues: n.estado,
          })),
        };
        if (!confirmar) return resultado;
        if (confirmar.huella !== huella) {
          throw new ConflictException(
            'El crédito cambió después de la simulación. Revise el nuevo calendario antes de guardar.',
          );
        }
        for (const n of nuevas) {
          const cambiaFecha =
            getBogotaDayKey(n.fechaVencimiento) !==
            getBogotaDayKey(n.cuota.fechaVencimiento);
          if (!cambiaFecha && n.estado === n.cuota.estado) continue;
          await tx.cuota.update({
            where: { id: n.cuota.id, prestamoId: id },
            data: {
              ...(cambiaFecha ? { fechaVencimiento: n.fechaVencimiento } : {}),
              ...(n.estado !== n.cuota.estado ? { estado: n.estado } : {}),
            },
          });
        }
        await tx.prestamo.update({
          where: { id, version: credito.version, eliminadoEn: null },
          data: {
            frecuenciaPago: frecuencia,
            fechaInicio: inicio,
            fechaPrimerCobro: primerCobro,
            fechaFin,
            estado: estadoNuevo,
            notas: cambios.notas,
            version: { increment: 1 },
            estadoSincronizacion: EstadoSincronizacion.PENDIENTE,
          },
        });
        await tx.registroAuditoria.create({
          data: {
            usuarioId: actor.id,
            rolUsuario: actor.rol,
            accion: 'CORREGIR_CALENDARIO_HISTORICO',
            entidad: 'Prestamo',
            entidadId: id,
            valoresAnteriores: JSON.parse(
              JSON.stringify({
                ...condicionesAnteriores,
                cuotas: credito.cuotas.map(filaCuota),
              }),
            ) as Prisma.InputJsonValue,
            valoresNuevos: JSON.parse(
              JSON.stringify({
                ...condicionesNuevas,
                cuotas: nuevas.map((n) => ({
                  ...filaCuota(n.cuota),
                  fechaVencimiento: n.fechaVencimiento.toISOString(),
                  estado: n.estado,
                })),
              }),
            ) as Prisma.InputJsonValue,
            cambios: {
              motivo: confirmar.motivo,
              tipoCambio: confirmar.tipoCambio,
              huella,
              soloCalendario: true,
              fechas: fechasCambiadas.map((n) => ({
                cuotaId: n.cuota.id,
                numeroCuota: n.cuota.numeroCuota,
                antes: n.cuota.fechaVencimiento.toISOString(),
                despues: n.fechaVencimiento.toISOString(),
                estadoAntes: n.cuota.estado,
                estadoDespues: n.estado,
              })),
            },
          },
        });
        return resultado;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 30_000,
      },
    );
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException(
        'El crédito cambió durante la edición. Vuelva a simular.',
      );
    }
    throw error;
  }
}
