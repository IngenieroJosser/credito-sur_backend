import { formatCurrency } from '../utils/date-utils';
import { Prisma } from '@prisma/client';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerService, JournalLineDto } from '../accounting/ledger.service';
import {
  TipoCaja,
  TipoDiferenciaArqueo,
  EstadoArqueoCaja,
  RutaJornadaEstado,
  RolUsuario,
} from '@prisma/client';
import { getBogotaDayKey } from '../utils/date-utils';
import { randomUUID } from 'crypto';

@Injectable()
export class CajasService {
  constructor(
    private prisma: PrismaService,
    private ledgerService: LedgerService,
  ) {}

  private actorRol(actor?: { rol?: RolUsuario } | null): string {
    return String(actor?.rol || '').toUpperCase();
  }

  /**
   * Regla de acceso a una caja de ruta para arqueo/preview:
   *   - SUPER_ADMIN, ADMIN, COORDINADOR, CONTADOR: cualquier caja.
   *   - SUPERVISOR: solo cajas de rutas que supervisa (ruta.supervisorId).
   *   - COBRADOR: solo la caja de la que es responsable, o la de su ruta.
   * Cualquier otro rol: denegado.
   */
  private assertPuedeAccederCaja(
    caja: {
      responsableId?: string | null;
      ruta?: {
        cobradorId?: string | null;
        supervisorId?: string | null;
      } | null;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const rol = this.actorRol(actor);
    const id = actor?.id;

    if (
      rol === RolUsuario.SUPER_ADMINISTRADOR ||
      rol === RolUsuario.ADMIN ||
      rol === RolUsuario.COORDINADOR ||
      rol === RolUsuario.CONTADOR
    ) {
      return;
    }

    // El supervisor entra a las cajas de las rutas que supervisa Y a su caja
    // personal CAJA-SUP-… (tipo RUTA sin ruta asignada, `ruta` llega null):
    // `scopeCajasPorActor` ya se la muestra en el listado, y sin esta mitad no
    // podia abrir el arqueo ni confirmar el cierre de su propio efectivo.
    if (
      rol === RolUsuario.SUPERVISOR &&
      id &&
      (caja.ruta?.supervisorId === id || caja.responsableId === id)
    ) {
      return;
    }

    if (
      rol === RolUsuario.COBRADOR &&
      id &&
      (caja.responsableId === id || caja.ruta?.cobradorId === id)
    ) {
      return;
    }

    throw new ForbiddenException(
      'No tienes permiso para operar sobre esta caja.',
    );
  }

  /**
   * Cuanto efectivo deberia entregar la caja de ruta en el arqueo.
   *
   * Es el saldo en libros de la caja (`saldoActual`), no una suma de las
   * transacciones del dia. Antes se sumaban las transacciones de la fecha
   * operativa, y eso fallaba de tres formas (medido en la base local: en 8 de
   * 13 dias con movimientos daba distinto que el dia real):
   *  - La ventana del dia era UTC (`T00:00Z` a `T23:59Z`): lo registrado desde
   *    las 7 p. m. de Bogota caia en el arqueo del dia siguiente.
   *  - Toda TRANSFERENCIA restaba, incluida la mitad que ENTRA a la caja en una
   *    transferencia interna.
   *  - Ignoraba la plata que la caja traia de dias anteriores: habia dias con
   *    esperado negativo, y una caja con 10.000 en libros tenia transacciones
   *    que sumaban -3.059.497.
   *
   * `saldoActual` lo mueve el libro contable (el `cajaDelta` de cada linea de
   * asiento) y la verificacion nocturna lo compara contra ese libro. Tambien es
   * lo unico coherente con el asiento del arqueo, que saca de la caja de ruta
   * exactamente el esperado: con el saldo en libros la caja queda en cero; con
   * cualquier otra cifra quedaria un residuo.
   *
   * Consecuencia: si una caja tiene dos jornadas pendientes, el primer arqueo
   * recoge todo el efectivo y el segundo espera cero. Es lo que pasa en la
   * realidad: el cobrador entrega una sola vez lo que tiene.
   *
   * Un pago que entre mientras se confirma el arqueo no se pierde: el libro
   * mueve la caja con incrementos, asi que ese pago queda en el saldo para el
   * siguiente arqueo.
   */
  private saldoEsperadoArqueo(caja: { saldoActual: unknown }): number {
    return Number(caja.saldoActual || 0);
  }

  async getArqueoPreview(
    cajaId: string,
    fechaOperativa?: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const fecha = fechaOperativa || getBogotaDayKey(new Date());
    const caja = await this.prisma.caja.findUnique({
      where: { id: cajaId },
      include: { ruta: true, responsable: true },
    });

    if (!caja) {
      throw new NotFoundException('Caja no encontrada');
    }

    this.assertPuedeAccederCaja(caja, actor);

    const cajaPrincipal = await this.prisma.caja.findFirst({
      where: { tipo: TipoCaja.PRINCIPAL, activa: true },
    });

    if (!cajaPrincipal) {
      throw new NotFoundException('Caja principal no encontrada');
    }

    const arqueoExistente = await this.prisma.arqueoCaja.findUnique({
      where: { cajaId_fechaOperativa: { cajaId, fechaOperativa: fecha } },
    });

    const jornada = await this.prisma.rutaJornada.findFirst({
      where: {
        cajaId: cajaId,
        fechaOperativa: fecha,
      },
      include: { activacionTransaccion: true },
    });

    const baseInicial = jornada?.activacionTransaccion
      ? Number(jornada.activacionTransaccion.monto)
      : 0;

    // El esperado es el saldo en libros de la caja (ver `saldoEsperadoArqueo`).
    // `saldoEsperadoCalculado` y `diferenciaSistema` se conservan en el desglose
    // para no cambiar la forma de la respuesta; la diferencia ahora es 0.
    const saldoActualSistema = Number(caja.saldoActual || 0);
    const saldoEsperado = this.saldoEsperadoArqueo(caja);
    const saldoEsperadoCalculado = saldoEsperado;
    const diferenciaSistema = saldoActualSistema - saldoEsperadoCalculado;

    return {
      cajaId: caja.id,
      cajaNombre: caja.nombre,
      rutaId: caja.rutaId,
      rutaNombre: caja.ruta?.nombre || null,
      fechaOperativa: fecha,
      responsable: caja.responsable
        ? {
            id: caja.responsableId,
            nombre: `${caja.responsable.nombres} ${caja.responsable.apellidos}`,
          }
        : null,
      cajaPrincipal: {
        id: cajaPrincipal.id,
        nombre: cajaPrincipal.nombre,
        saldoActual: Number(cajaPrincipal.saldoActual),
      },
      saldoEsperado,
      desglose: {
        baseInicial,
        saldoActualSistema,
        saldoEsperadoCalculado,
        diferenciaSistema,
      },
      jornada: jornada ? { id: jornada.id, estado: jornada.estado } : null,
      arqueoExistente: Boolean(arqueoExistente),
    };
  }

  async getArqueoById(
    arqueoId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const arqueo = await this.prisma.arqueoCaja.findUnique({
      where: { id: arqueoId },
      include: {
        caja: { include: { ruta: true } },
        responsable: true,
        creadoPor: true,
        recibidoPor: true,
      },
    });

    if (!arqueo) {
      throw new NotFoundException('Arqueo no encontrado');
    }

    // Mismo criterio que el arqueo: cada quien solo ve los de sus cajas.
    this.assertPuedeAccederCaja(arqueo.caja, actor);

    const cajaPrincipal = await this.prisma.caja.findFirst({
      where: { tipo: TipoCaja.PRINCIPAL, activa: true },
    });

    return {
      id: arqueo.id,
      fechaOperativa: arqueo.fechaOperativa,
      creadoEn: arqueo.creadoEn,
      numeroComprobanteTraslado: arqueo.numeroComprobanteTraslado,
      saldoEsperado: Number(arqueo.saldoEsperado),
      efectivoContado: Number(arqueo.efectivoContado),
      diferencia: Number(arqueo.diferencia),
      tipoDiferencia: arqueo.tipoDiferencia,
      montoTransferido: Number(arqueo.montoTransferido),
      journalEntryId: arqueo.journalEntryId,
      observaciones: arqueo.observaciones,
      cajaOrigen: {
        id: arqueo.cajaId,
        nombre: arqueo.caja.nombre,
        saldoAnterior: Number(arqueo.saldoEsperado),
        salida: Number(arqueo.saldoEsperado),
        saldoNuevo:
          Number(arqueo.saldoEsperado) - Number(arqueo.montoTransferido || 0),
      },
      cajaDestino: cajaPrincipal
        ? {
            nombre: cajaPrincipal.nombre,
            ingreso: Number(arqueo.montoTransferido),
            saldoNuevo: null,
          }
        : null,
      responsable: arqueo.responsable,
      creadoPor: arqueo.creadoPor,
      recibidoPor: arqueo.recibidoPor,
    };
  }

  /**
   * El arqueo no puede cerrar sobre movimientos offline sin sincronizar.
   *
   * Se trajo aqui desde el arqueo legacy de AccountingService (endpoint
   * `/accounting/cajas/:id/arqueos`, retirado para dejar un unico servicio de
   * arqueo). Si el responsable de la caja tiene cola pendiente o conflictos
   * sin resolver anteriores al cierre, primero se sincroniza y despues se
   * arquea: de lo contrario el efectivo contado no corresponderia al saldo.
   */
  private async assertNoOfflinePendienteAntesArqueo(
    cajaId: string,
    cierreTimestamp: Date,
  ) {
    const caja = await this.prisma.caja.findUnique({
      where: { id: cajaId },
      select: { responsableId: true },
    });
    const usuarioIds = [caja?.responsableId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    const pendingSyncCount = await this.prisma.colaSincronizacion.count({
      where: {
        estado: { in: ['PENDIENTE', 'ERROR', 'CONFLICTO'] },
        creadoEn: { lte: cierreTimestamp },
        ...(usuarioIds.length ? { usuarioCreadorId: { in: usuarioIds } } : {}),
      },
    });
    const pendingConflictCount = await this.prisma.syncConflict.count({
      where: {
        estadoResolucion: 'PENDIENTE',
        creadoEn: { lte: cierreTimestamp },
        ...(usuarioIds.length ? { creadoPorId: { in: usuarioIds } } : {}),
      },
    });
    if (pendingSyncCount > 0 || pendingConflictCount > 0) {
      throw new BadRequestException(
        `No se puede registrar el arqueo: existen ${pendingSyncCount + pendingConflictCount} registros offline/conflictos pendientes anteriores al cierre.`,
      );
    }
  }

  async confirmarArqueo(
    cajaId: string,
    fechaOperativa: string,
    efectivoContado: number,
    userId: string,
    recibidoPorId?: string,
    // `denominaciones Json?` en el esquema (:1307): el tipo para escribirla es
    // `InputJsonValue`, no `any`.
    denominaciones?: Prisma.InputJsonValue,
    observaciones?: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // Validaciones iniciales
    const efectivo = Math.round(Number(efectivoContado || 0));
    if (efectivo < 0) {
      throw new BadRequestException(
        'El efectivo contado no puede ser negativo',
      );
    }

    await this.assertNoOfflinePendienteAntesArqueo(cajaId, new Date());

    return await this.prisma.$transaction(async (tx) => {
      const caja = await tx.caja.findUnique({
        where: { id: cajaId },
        include: { ruta: true, responsable: true },
      });
      if (!caja) {
        throw new NotFoundException('Caja no encontrada');
      }

      if (!caja.activa) {
        throw new BadRequestException('La caja no está activa');
      }

      if (caja.tipo !== TipoCaja.RUTA) {
        throw new BadRequestException('Solo se puede arquear una caja de ruta');
      }

      // Un cobrador solo arquea su caja; un supervisor, las de sus rutas.
      this.assertPuedeAccederCaja(caja, actor);

      const arqueoExistente = await tx.arqueoCaja.findUnique({
        where: { cajaId_fechaOperativa: { cajaId, fechaOperativa } },
      });
      if (arqueoExistente) {
        throw new BadRequestException(
          'Ya existe un arqueo para esta caja y fecha',
        );
      }

      const jornada = await tx.rutaJornada.findFirst({
        where: { cajaId, fechaOperativa },
      });
      if (
        !jornada ||
        ![RutaJornadaEstado.ABIERTA, RutaJornadaEstado.PENDIENTE_CIERRE].some(
          (estado) => estado === jornada.estado,
        )
      ) {
        throw new BadRequestException(
          'La jornada no está abierta o pendiente de cierre',
        );
      }

      // Saldo en libros leido dentro de la transaccion (ver `saldoEsperadoArqueo`).
      const saldoEsperadoCalculado = this.saldoEsperadoArqueo(caja);
      const diferencia = efectivo - saldoEsperadoCalculado;

      const tipoDiferencia =
        diferencia === 0
          ? TipoDiferenciaArqueo.SIN_DIFERENCIA
          : diferencia < 0
            ? TipoDiferenciaArqueo.FALTANTE
            : TipoDiferenciaArqueo.SOBRANTE;

      // Si hay diferencia, requiere observación
      if (diferencia !== 0 && !observaciones?.trim()) {
        throw new BadRequestException(
          `El arqueo presenta ${tipoDiferencia === TipoDiferenciaArqueo.FALTANTE ? 'faltante' : 'sobrante'} de ${formatCurrency(Math.abs(diferencia))}. Debe proporcionar una observación.`,
        );
      }

      const cajaPrincipal = await tx.caja.findFirst({
        where: { tipo: TipoCaja.PRINCIPAL, activa: true },
      });
      if (!cajaPrincipal) {
        throw new NotFoundException('Caja principal no encontrada');
      }

      const receptorId = recibidoPorId || userId;
      const recibidoPorUser = await tx.usuario.findUnique({
        where: { id: receptorId },
      });
      if (!recibidoPorUser) {
        throw new NotFoundException('Usuario receptor no encontrado');
      }

      // Generar número de comprobante de traslado (evitar concurrencia)
      const numeroComprobante = `TRAS-${fechaOperativa.replace(/-/g, '')}-${randomUUID().slice(0, 8).toUpperCase()}`;

      // 1. Crear arqueo primero con los nuevos campos
      const arqueo = await tx.arqueoCaja.create({
        data: {
          cajaId,
          rutaId: caja.rutaId,
          rutaJornadaId: jornada.id,
          fechaOperativa,
          responsableId: caja.responsableId,
          creadoPorId: userId,
          recibidoPorId: receptorId,
          recibidoEn: new Date(),
          numeroComprobanteTraslado: numeroComprobante,
          montoTransferido: efectivo,
          saldoEsperado: saldoEsperadoCalculado,
          efectivoContado: efectivo,
          diferencia,
          tipoDiferencia,
          estado: EstadoArqueoCaja.CONFIRMADO,
          denominaciones,
          observaciones,
        },
      });

      // 2. Crear asiento contable completo para el arqueo
      const lines: JournalLineDto[] = [];

      // a. Caja principal recibe el efectivo contado
      lines.push({
        accountCode: '1.1.1',
        debitAmount: efectivo,
        cajaId: cajaPrincipal.id,
        cajaDelta: +efectivo,
      });

      // b. Caja ruta entrega el saldo esperado
      lines.push({
        accountCode: '1.2.1',
        creditAmount: saldoEsperadoCalculado,
        cajaId: caja.id,
        cajaDelta: -saldoEsperadoCalculado,
      });

      // c. Ajuste por diferencia
      if (tipoDiferencia === TipoDiferenciaArqueo.FALTANTE) {
        // Faltante: debitamos Deuda Cobrador
        lines.push({
          accountCode: '1.4.1',
          debitAmount: Math.abs(diferencia),
        });
      } else if (tipoDiferencia === TipoDiferenciaArqueo.SOBRANTE) {
        // Sobrante: creditamos Ajustes Pendientes
        lines.push({
          accountCode: '2.4',
          creditAmount: diferencia,
        });
      }

      const journalEntry = await this.ledgerService.registrarAsiento(
        {
          referenceType: 'ARQUEO',
          referenceId: arqueo.id,
          description: `Arqueo de caja ${caja.nombre} - ${fechaOperativa} - ${tipoDiferencia === TipoDiferenciaArqueo.SIN_DIFERENCIA ? 'Sin diferencia' : tipoDiferencia === TipoDiferenciaArqueo.FALTANTE ? 'Faltante' : 'Sobrante'}`,
          createdBy: userId,
          lines,
        },
        tx,
      );

      // 3. Actualizar arqueo con journalEntryId
      await tx.arqueoCaja.update({
        where: { id: arqueo.id },
        data: { journalEntryId: journalEntry.id },
      });

      // 4. Cerrar jornada
      await tx.rutaJornada.update({
        where: { id: jornada.id },
        data: {
          estado: RutaJornadaEstado.CERRADA,
          cerradaEn: new Date(),
        },
      });

      // Recargar el arqueo con relaciones para devolver a frontend
      const arqueoFinal = await tx.arqueoCaja.findUniqueOrThrow({
        where: { id: arqueo.id },
        include: {
          caja: true,
          responsable: true,
          creadoPor: true,
          recibidoPor: true,
        },
      });

      // Recargar caja principal para saldo nuevo
      const cajaPrincipalActualizada = await tx.caja.findUniqueOrThrow({
        where: { id: cajaPrincipal.id },
      });

      // Recargar caja origen para saldo nuevo
      const cajaOrigenActualizada = await tx.caja.findUniqueOrThrow({
        where: { id: cajaId },
      });

      return {
        arqueoId: arqueoFinal.id,
        numeroComprobanteTraslado: arqueoFinal.numeroComprobanteTraslado,
        montoTransferido: Number(arqueoFinal.montoTransferido),
        cajaOrigen: {
          id: caja.id,
          nombre: caja.nombre,
          saldoAnterior: saldoEsperadoCalculado,
          salida: saldoEsperadoCalculado,
          saldoNuevo: Number(cajaOrigenActualizada.saldoActual),
        },
        cajaDestino: {
          id: cajaPrincipal.id,
          nombre: cajaPrincipal.nombre,
          ingreso: efectivo,
          saldoNuevo: Number(cajaPrincipalActualizada.saldoActual),
        },
        saldoEsperado: Number(arqueoFinal.saldoEsperado),
        efectivoContado: Number(arqueoFinal.efectivoContado),
        diferencia: Number(arqueoFinal.diferencia),
        tipoDiferencia: arqueoFinal.tipoDiferencia,
        responsable: arqueoFinal.responsable,
        creadoPor: arqueoFinal.creadoPor,
        recibidoPor: arqueoFinal.recibidoPor,
        recibidoEn: arqueoFinal.recibidoEn,
        creadoEn: arqueoFinal.creadoEn,
        observaciones: arqueoFinal.observaciones,
        journalEntryId: journalEntry.id,
        jornadaEstado: RutaJornadaEstado.CERRADA,
      };
    });
  }
}
