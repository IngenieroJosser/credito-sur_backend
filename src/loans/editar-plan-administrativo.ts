import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EstadoPrestamo, Prisma, RolUsuario, type Prestamo } from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import type { LedgerService } from '../accounting/ledger.service';
import type { UpdateLoanData, UsuarioAutenticado } from '../common/types';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type { PrismaService } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import type { ConfirmarPlanAdministrativoDto, EditarPlanAdministrativoDto } from './dto/editar-plan-administrativo.dto';
import { estadoDePlanEditado, guardarCuotasFuturas, leerFechaDeEdicion, proyectarCuotasRestantes } from './edicion-plan-con-historial';

type Calculadora = (prestamo: Prestamo, propuesta: UpdateLoanData) => {
  monto: number; interesTotal: number; cantidad: number; plazoInteresMeses: number | null;
  cuotas: { fechaVencimiento: Date }[];
};

export async function editarPlanAdministrativo(
  prisma: PrismaService, id: string, cambios: EditarPlanAdministrativoDto, actor: UsuarioAutenticado,
  calcular: Calculadora, confirmar?: ConfirmarPlanAdministrativoDto,
  ledger?: Pick<LedgerService, 'registrarAjusteCartera'>,
) {
  if (actor.rol !== RolUsuario.ADMIN && actor.rol !== RolUsuario.SUPER_ADMINISTRADOR) {
    throw new ForbiddenException('Esta edición del plan solo está disponible para la administración.');
  }
  try {
    return await prisma.$transaction(async tx => {
      if (confirmar) await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
      const credito = await tx.prestamo.findFirst({
        where: { id, eliminadoEn: null },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' }, include: { _count: { select: { detallesPago: true } } } } },
      });
      if (!credito) throw new NotFoundException('Crédito no encontrado.');
      if (cambios.version !== credito.version) {
        throw new ConflictException('El crédito cambió. Vuelva a abrir el expediente para editarlo.');
      }
      if (credito.estado === EstadoPrestamo.PAGADO || credito.estado === EstadoPrestamo.INCUMPLIDO ||
          credito.estado === EstadoPrestamo.PERDIDA) {
        throw new BadRequestException('Para cambiar el saldo de un crédito cerrado se requiere autorizar su reapertura y conciliar su cierre.');
      }
      const hoy = getBogotaDayKey();
      const articulo = credito.tipoPrestamo === 'ARTICULO';
      if (articulo && (cambios.tasaInteres !== undefined || cambios.tipoAmortizacion !== undefined)) {
        throw new BadRequestException('El crédito de artículo no admite tasa ni método de interés.');
      }
      if (!articulo && (cambios.precioPactado !== undefined || cambios.cuotaInicial !== undefined)) {
        throw new BadRequestException('El precio y la inicial solo corresponden a créditos de artículo.');
      }
      if (cambios.fechaPrimerCobro && cambios.fechaSiguienteCuota) {
        throw new BadRequestException('Indique el primer cobro o la primera cuota futura, no ambos.');
      }
      const frecuencia = cambios.frecuenciaPago ?? credito.frecuenciaPago;
      const inicial = cambios.cuotaInicial ?? Number(credito.cuotaInicial);
      const editaPrecio = cambios.precioPactado !== undefined || cambios.cuotaInicial !== undefined;
      const editaCapital = editaPrecio || (cambios.monto !== undefined && cambios.monto !== Number(credito.monto));
      const precioAnterior = credito.precioVentaArticulo === null ? null : Number(credito.precioVentaArticulo);
      const precio = cambios.precioPactado !== undefined ? Number(cambios.precioPactado) : precioAnterior;
      if (articulo && editaCapital && precio == null) {
        throw new BadRequestException('Informe el precio pactado para calcular el capital financiado.');
      }
      const monto = articulo && editaCapital && precio !== null ? precio - inicial : cambios.monto ?? Number(credito.monto);
      if (![monto, inicial].every(n => Number.isFinite(n) && n >= 0 && n < 10_000_000_000) ||
          (editaCapital && ![monto, inicial].every(Number.isSafeInteger))) {
        throw new BadRequestException('Ingrese importes válidos en pesos enteros.');
      }
      const inicio = leerFechaDeEdicion(cambios.fechaInicio) ?? credito.fechaInicio;
      const primerCobro = leerFechaDeEdicion(cambios.fechaPrimerCobro);
      const primeraFutura = leerFechaDeEdicion(cambios.fechaSiguienteCuota);
      const nuevaPrimera = primerCobro ?? primeraFutura;
      if (nuevaPrimera && getBogotaDayKey(nuevaPrimera) < getBogotaDayKey(inicio)) {
        throw new BadRequestException('El primer vencimiento no puede ser anterior al inicio del crédito.');
      }
      let ajusteCartera: { desembolsoId: string; diferenciaCapital: number } | null = null;
      if (editaCapital || cambios.fechaInicio !== undefined) {
        const asiento = await tx.journalEntry.findFirst({ where: { referenceId: id }, select: { id: true } });
        const movimiento = await tx.transaccion.findFirst({ where: { referenciaId: id }, select: { id: true } });
        const desembolsado = !credito.cargaHistoricaEn &&
          (credito.estado === EstadoPrestamo.ACTIVO || credito.estado === EstadoPrestamo.EN_MORA);
        if (asiento || movimiento || desembolsado) {
          const desembolso = ledger && desembolsado && credito.tipoPrestamo === 'EFECTIVO' &&
            credito.estadoAprobacion === 'APROBADO' && editaCapital && cambios.fechaInicio === undefined
            ? await tx.journalEntry.findFirst({
                where: { referenceId: id, referenceType: 'DESEMBOLSO',
                  lines: { some: { accountCode: '1.3.1', debitAmount: { gt: 0 } } } },
                select: { id: true },
              })
            : null;
          if (!desembolso) {
            throw new BadRequestException('El capital, la inicial o la fecha de origen de una operación contabilizada requieren un ajuste contable autorizado.');
          }
          ajusteCartera = { desembolsoId: desembolso.id, diferenciaCapital: monto - Number(credito.monto) };
        }
      }
      const revisionPendiente = await tx.aprobacion.findFirst({
        where: {
          estado: 'PENDIENTE', referenciaId: { in: [id, ...credito.cuotas.map(c => c.id)] },
          tipoAprobacion: { in: ['PAGO_TRANSFERENCIA', 'REPROGRAMACION_CUOTA', 'PRORROGA_PAGO', 'BAJA_POR_PERDIDA'] },
        }, select: { id: true },
      });
      if (revisionPendiente) {
        throw new BadRequestException('Resuelva primero el pago por transferencia o la solicitud pendiente de revisión.');
      }
      const calculado = calcular(credito, { ...cambios, monto });
      const recalculaInteres = editaCapital || cambios.tasaInteres !== undefined ||
        cambios.tipoAmortizacion !== undefined || cambios.plazoMeses !== undefined;
      const interesTotal = recalculaInteres ? calculado.interesTotal : Number(credito.interesTotal);
      const cuotas = credito.cuotas.map(c => ({
        ...c, monto: Number(c.monto), montoCapital: Number(c.montoCapital),
        montoInteres: Number(c.montoInteres), montoPagado: Number(c.montoPagado),
        montoInteresMora: Number(c.montoInteresMora), detalles: c._count.detallesPago,
      }));
      const plan = proyectarCuotasRestantes(cuotas, {
        capital: Number(credito.monto), interes: Number(credito.interesTotal),
        saldo: Number(credito.saldoPendiente), condonado: Number(credito.interesCondonado),
      }, {
        capital: monto, interes: interesTotal, frecuencia, cantidad: calculado.cantidad,
        cambiaFrecuencia: frecuencia !== credito.frecuenciaPago,
        primeraFutura: nuevaPrimera ?? (cambios.fechaInicio ? calculado.cuotas[0]?.fechaVencimiento : undefined),
      }, hoy);
      if (plan.conservadas.length && (cambios.fechaInicio !== undefined || primerCobro)) {
        throw new BadRequestException('El inicio y el primer cobro tienen historial. Puede programar la primera cuota futura sin cambiar esas fechas.');
      }
      const { conservadas, futuras, saldo } = plan;
      const fechaPrimerCobro = conservadas.length > 0 ? credito.fechaPrimerCobro
        : futuras[0].fechaVencimiento;
      const nuevas = [...conservadas, ...futuras];
      const estado = estadoDePlanEditado(credito.estado, conservadas, hoy);
      const tabla = (filas: typeof nuevas) => filas.map(c => ({
        numeroCuota: c.numeroCuota, monto: c.monto, montoCapital: c.montoCapital, montoInteres: c.montoInteres,
        montoPagado: c.montoPagado, fechaVencimiento: c.fechaVencimiento,
        fechaVencimientoProrroga: 'fechaVencimientoProrroga' in c ? c.fechaVencimientoProrroga : null,
      }));
      const antes = {
        monto: Number(credito.monto), inicial: Number(credito.cuotaInicial),
        precio: precioAnterior, interes: Number(credito.interesTotal), saldo: Number(credito.saldoPendiente),
        notas: credito.notas, estado: credito.estado, plazo: credito.plazoMeses, frecuencia: credito.frecuenciaPago,
        tasa: Number(credito.tasaInteres), tipo: credito.tipoAmortizacion, fechaInicio: credito.fechaInicio,
        fechaPrimerCobro: credito.fechaPrimerCobro, cuotas: tabla(cuotas),
      };
      const despues = {
        monto, inicial, precio, interes: interesTotal, saldo, notas: cambios.notas ?? credito.notas, estado,
        plazo: cambios.plazoMeses ?? credito.plazoMeses, frecuencia, tasa: cambios.tasaInteres ?? Number(credito.tasaInteres),
        tipo: cambios.tipoAmortizacion ?? credito.tipoAmortizacion,
        fechaInicio: inicio, fechaPrimerCobro, cuotas: tabla(nuevas),
      };
      const huella = huellaSnapshot({ id, version: credito.version, antes, despues, ajusteCartera,
        totalesPagados: [credito.totalPagado, credito.capitalPagado, credito.interesPagado, credito.interesMoraPagado],
        cuotas: cuotas.map(c => [c.id, c.detalles, c.estado, c.fechaPago, c.extensionId, c.montoInteresMora]),
      });
      const resultado = {
        huella, interesTotal, totalFinal: monto + interesTotal - Number(credito.interesCondonado),
        ajusteCartera,
        estadoPropuesto: estado,
        cuotaProyectada: futuras[0]?.monto ?? null, plazoInteresMeses: calculado.plazoInteresMeses,
        cuotas: despues.cuotas, cuotasConservadas: conservadas.length, saldoPendiente: saldo,
      };
      if (!confirmar) return resultado;
      if (confirmar.huella !== huella) {
        throw new ConflictException('El crédito cambió después de la simulación. Revise el nuevo plan antes de guardar.');
      }
      if (ajusteCartera && (!confirmar.autorizaAjusteCartera || confirmar.tipoCambio !== 'CORRECCION')) {
        throw new BadRequestException('Autorice el ajuste de cartera como corrección de datos antes de guardar.');
      }
      await guardarCuotasFuturas(tx, id, cuotas.slice(conservadas.length), futuras);
      await tx.prestamo.update({
        where: { id, version: credito.version, eliminadoEn: null },
        data: {
          monto, cuotaInicial: editaPrecio ? inicial : undefined, precioVentaArticulo: editaPrecio ? precio : undefined,
          margenArticulo: editaPrecio && precio !== null && credito.costoArticulo !== null ? precio - Number(credito.costoArticulo) : undefined,
          saldoPendiente: saldo, interesTotal, tasaInteres: cambios.tasaInteres, tipoAmortizacion: cambios.tipoAmortizacion,
          plazoMeses: cambios.plazoMeses !== undefined ? Math.max(1, Math.round(cambios.plazoMeses)) : undefined,
          cantidadCuotas: calculado.cantidad, frecuenciaPago: frecuencia, fechaInicio: inicio, fechaPrimerCobro,
          fechaFin: futuras.at(-1)?.fechaVencimiento, estado, notas: cambios.notas,
          version: { increment: 1 }, estadoSincronizacion: 'PENDIENTE',
        },
      });
      const json = (data: typeof antes | typeof despues) => JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue;
      const asientoAjuste = ajusteCartera && ledger
        ? await ledger.registrarAjusteCartera({
            prestamoId: id,
            montoDiferencia: ajusteCartera.diferenciaCapital,
            createdBy: actor.id,
          }, tx)
        : null;
      await tx.registroAuditoria.create({ data: {
        usuarioId: actor.id, rolUsuario: actor.rol, accion: 'EDITAR_PLAN_ADMINISTRATIVO',
        entidad: 'Prestamo', entidadId: id, valoresAnteriores: json(antes), valoresNuevos: json(despues),
        cambios: { motivo: confirmar.motivo, tipoCambio: confirmar.tipoCambio, cuotasConservadas: conservadas.length,
          ajusteCartera, asientoAjusteId: asientoAjuste?.id ?? null },
      } });
      return resultado;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException('El crédito cambió durante la edición. Vuelva a simular.');
    }
    throw error;
  }
}
