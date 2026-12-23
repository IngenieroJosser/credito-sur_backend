import { formatCurrency } from '../utils/date-utils';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { Caja, MetodoPago, Prisma, ReferenceTypeContable, TipoCaja } from '@prisma/client';

// Definición local del enum para desacoplar del re-export del cliente generado
/**
 * Los tipos de referencia contable. Se REEXPORTA el enum de Prisma en vez de mantener la
 * lista a mano.
 *
 * Antes era una union de trece literales escrita aqui, con el mismo nombre que el enum del
 * esquema. Las migraciones cuentan la historia: `VENTA_ARTICULO`, `CASTIGO_CARTERA`,
 * `INGRESO` y `EGRESO` se agregaron en cuatro migraciones distintas, y cada vez habia que
 * acordarse de actualizar tambien esta copia. Se comprobo que hoy coinciden los trece.
 *
 * Reexportarlo tiene otra ventaja concreta: un enum existe en tiempo de ejecucion, asi que
 * se puede validar un filtro con `Object.values(...)`. Con la union de literales no se
 * podia, y por eso el filtro de `GET /accounting/ledger` pasaba el texto crudo a Prisma.
 */
export { ReferenceTypeContable };

export interface JournalLineDto {
  accountCode: string;
  debitAmount?: number;
  creditAmount?: number;
  cajaId?: string;
  /**
   * Delta EXPLÍCITO sobre `Caja.saldoActual`.
   * - Positivo  → la caja recibe dinero  (ej. cobro de pago)
   * - Negativo  → la caja entrega dinero (ej. desembolso, gasto)
   *
   * Si se omite, se infiere como `(debitAmount ?? 0) - (creditAmount ?? 0)`.
   * Se recomienda siempre declararlo explícitamente para evitar ambigüedad.
   */
  cajaDelta?: number;
}

export interface RegistrarAsientoDto {
  fechaEfectiva?: Date;
  referenceType: ReferenceTypeContable;
  referenceId: string;
  description?: string;
  isOpening?: boolean;
  createdBy: string;
  lines: JournalLineDto[];
}

// ─── Parámetros de métodos de alto nivel ────────────────────────────────────

function codigoCuentaCaja(
  caja: Pick<Caja, 'codigo' | 'tipo'>,
  metodoPago: MetodoPago,
) {
  if (caja.codigo === 'CAJA-BANCO') return '1.1.2';
  if (caja.tipo !== TipoCaja.RUTA) return '1.1.1';
  return metodoPago === MetodoPago.TRANSFERENCIA ? '1.2.1.T' : '1.2.1.E';
}

export interface RegistrarPagoParams {
  pagoId: string;
  cajaReceptora: Pick<Caja, 'id' | 'codigo' | 'tipo'>;
  montoCapital: number;
  montoInteres: number;
  montoMora: number;
  /**
   * Dinero recibido por encima de la obligación de las cuotas exigibles.
   * No es capital ni ingreso: queda como saldo a favor del cliente en el
   * pasivo 2.4 hasta que el plan se agota y las cuotas del final quedan
   * cortas — ahí se liquida contra ellas (ajustes_cuota).
   */
  montoExcedente?: number;
  metodoPago: MetodoPago;
  createdBy: string;
}

export interface RegistrarDesembolsoParams {
  prestamoId: string;
  monto: number;
  cajaOrigenId: string;
  accountCodeOrigen: string; // '1.1.1' | '1.1.2' | '1.2.1'
  createdBy: string;
}

export interface RegistrarGastoParams {
  gastoId: string;
  monto: number;
  cajaId: string;
  cuentaGasto: string; // ej. '4.1' Gastos de Ruta, '4.2' Gastos Administrativos
  createdBy: string;
}

export interface RegistrarConsolidacionParams {
  referenceId: string;
  monto: number;
  cajaOrigenId: string; // caja de ruta que entrega
  cajaDestinoId: string; // caja principal que recibe
  accountCodeDestino?: string; // '1.1.1' | '1.1.2' (opcional, default 1.1.1)
  createdBy: string;
}

export interface RegistrarArqueoDescuadreParams {
  arqueoId: string;
  diferencia: number; // positivo = sobrante, negativo = faltante
  cajaId: string;
  createdBy: string;
}

export interface RegistrarAbonoDeudaParams {
  cobradorId: string;
  monto: number;
  cajaId: string;
  accountCode: string; // 1.1.1 para Principal, 1.2.1 para Ruta
  createdBy: string;
}

export interface RegistrarBajaCarteraParams {
  prestamoId: string;
  monto: number; // Saldo capital pendiente a castigar
  createdBy: string;
}

export interface RegistrarAjusteCarteraParams {
  prestamoId: string;
  montoDiferencia: number; // Positivo = aumenta cartera, Negativo = disminuye
  createdBy: string;
}

export interface RegistrarVentaArticuloParams {
  fechaEfectiva?: Date;
  prestamoId: string;
  precioVenta: number;
  costoArticulo: number;
  montoFinanciado: number;
  cuotaInicial?: number;
  cajaId?: string;
  accountCodeCaja?: string;
  createdBy: string;
}

// ─── Servicio ────────────────────────────────────────────────────────────────

/**
 * LedgerService — Motor Contable de Partida Doble.
 *
 * Es el ÚNICO punto de escritura autorizado para crear asientos contables.
 * Garantiza:
 *  1. Exactamente uno de (debitAmount | creditAmount) por línea.
 *  2. Suma(Débitos) === Suma(Créditos) antes de persistir (validación hard).
 *  3. Atomicidad: Asiento + Líneas + Saldos de Caja en una sola transacción.
 *  4. Sistema Dual: Mantiene `Caja.saldoActual` sincronizado mediante
 *     `cajaDelta` explícito (nunca inferido de forma ambigua).
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ─── Helper interno para actualizar caja de forma segura ───────────────────

  /**
   * Aplica un delta al saldo de una caja validando que no quede negativo.
   * Solo debe usarse para operaciones que RESTAN saldo (egresos, reversas, gastos).
   * Para operaciones que SUMAN saldo (pagos, ingresos), el delta positivo no requiere validación.
   */
  private async applyCajaDeltaSafely(
    tx: TransaccionPrisma,
    cajaId: string,
    delta: number,
  ) {
    if (delta === 0) return;

    // Solo validar si el delta es negativo (resta saldo)
    if (delta < 0) {
      // El saldo se lee con la fila bloqueada.
      //
      // Sin el bloqueo esto era leer-y-después-escribir: cinco egresos
      // simultáneos leían el mismo saldo, cada uno concluía que alcanzaba, y
      // los cinco se guardaban. Medido contra la base real: cinco retiros de
      // $14.804.944 contra una caja de $44.414.832 pasaron todos y la dejaron
      // en -$29.609.888. No es un caso raro: es un día de trabajo con dos
      // personas en la misma caja.
      //
      // El bloqueo hace que la segunda transacción espere a que la primera
      // termine y vuelva a leer el saldo ya descontado. La comprobación deja de
      // ser una foto vieja.
      //
      // Es `FOR NO KEY UPDATE` y no `FOR UPDATE` a propósito. Al insertar una
      // transacción o una línea de asiento que apunta a esta caja, Postgres ya
      // tomó un `KEY SHARE` sobre la fila para comprobar la llave foránea.
      // `FOR UPDATE` choca con ese bloqueo, así que cada transacción tendría
      // que subir de nivel mientras las otras siguen agarradas al suyo: medido,
      // seis egresos simultáneos terminaron los seis en deadlock y no pasó
      // ninguno. `FOR NO KEY UPDATE` es compatible con `KEY SHARE` —no toca la
      // llave— y sigue siendo excluyente entre quienes mueven el saldo, que es
      // justo lo que hace falta.
      // `Prisma.Decimal` y no `any`: la columna es `Decimal` y un `$queryRaw` la
      // devuelve como tal, no como numero. Escrito `any`, un `saldoActual + monto` de
      // mas abajo habria pasado sin queja concatenando en vez de sumando.
      const filas = await tx.$queryRaw<
        Array<{ saldoActual: Prisma.Decimal; nombre: string }>
      >`
        SELECT "saldoActual", nombre FROM cajas WHERE id = ${cajaId} FOR NO KEY UPDATE
      `;

      if (!filas || filas.length === 0) {
        throw new NotFoundException(
          'La caja de esta operación ya no existe. Actualice la pantalla y vuelva a intentarlo.',
        );
      }

      const saldoActual = Number(filas[0].saldoActual || 0);
      const nuevoSaldo = saldoActual + delta;

      if (nuevoSaldo < 0) {
        // El mensaje decía el UUID de la caja y las cifras sin puntos: quien lo
        // leía no sabía de qué caja hablaba ni cuánto le faltaba.
        const pesos = (v: number) =>
          `$${Math.round(v).toLocaleString('es-CO')}`;
        const falta = Math.abs(delta) - saldoActual;

        throw new BadRequestException(
          `No hay suficiente efectivo en ${filas[0].nombre}. ` +
            `Necesita ${pesos(Math.abs(delta))} y hay ${pesos(saldoActual)}: ` +
            `faltan ${pesos(falta)}.`,
        );
      }
    }

    await tx.caja.update({
      where: { id: cajaId },
      data: { saldoActual: { increment: delta } },
    });

    this.logger.debug(
      `[Ledger] Caja ${cajaId} Δ${delta > 0 ? '+' : ''}${delta}`,
    );
  }

  /**
   * Método público para aplicar delta de caja de forma segura.
   * Delega internamente a applyCajaDeltaSafely.
   * Usado por servicios externos que necesitan actualizar caja con validación de saldo.
   */
  async aplicarDeltaCajaSeguro(
    tx: TransaccionPrisma,
    cajaId: string,
    delta: number,
  ) {
    return this.applyCajaDeltaSafely(tx, cajaId, delta);
  }

  /**
   * Fecha contable efectiva del asiento según la entidad que lo origina.
   *
   * - PAGO            → `Pago.fechaPago` (fecha efectiva del recaudo)
   * - DESEMBOLSO      → `Prestamo.fechaInicio` (desembolso efectivo)
   * - VENTA_ARTICULO  → `Prestamo.fechaInicio` (la venta se hace al desembolsar)
   * - GASTO           → `Gasto.fechaGasto` (fecha efectiva del gasto)
   *
   * El resto de tipos (ajustes, consolidaciones, arqueos, castigos,
   * movimientos manuales) ocurren en el momento del registro, así que quedan
   * en NULL y los lectores usan `createdAt`. Una falla aquí nunca debe tumbar
   * el asiento: la fecha contable es accesoria y `createdAt` siempre existe.
   */
  private async resolverFechaContableEfectiva(
    tx: TransaccionPrisma,
    referenceType: ReferenceTypeContable,
    referenceId: string,
  ): Promise<Date | null> {
    // Una operación con fecha efectiva conocida NO puede quedar
    // silenciosamente en `createdAt` por un fallo del resolver: el error se
    // propaga y la transacción se revierte, en vez de fechar mal el libro.
    // Solo una entidad inexistente (sin fecha que resolver) usa la fecha
    // de registro.
    if (referenceType === 'PAGO') {
      const pago = await tx.pago.findUnique({
        where: { id: referenceId },
        select: { fechaPago: true },
      });
      return pago?.fechaPago ?? null;
    }
    if (referenceType === 'DESEMBOLSO' || referenceType === 'VENTA_ARTICULO') {
      const prestamo = await tx.prestamo.findUnique({
        where: { id: referenceId },
        select: { fechaInicio: true },
      });
      return prestamo?.fechaInicio ?? null;
    }
    if (referenceType === 'GASTO') {
      const gasto = await tx.gasto.findUnique({
        where: { id: referenceId },
        select: { fechaGasto: true },
      });
      return gasto?.fechaGasto ?? null;
    }
    return null;
  }

  // ─── Método core ──────────────────────────────────────────────────────────

  /**
   * Registra un asiento contable de partida doble.
   *
   * Acepta opcionalmente un `externalTx` cuando se llama desde otro servicio
   * que ya gestiona su propia transacción atómica.  Si no se proporciona,
   * crea su propia transacción interna.
   */
  async registrarAsiento(
    dto: RegistrarAsientoDto,
    externalTx?: TransaccionPrisma,
  ) {
    const {
      referenceType,
      referenceId,
      description,
      isOpening,
      createdBy,
      lines,
    } = dto;

    // 1. Validaciones (antes de abrir transacción → falla rápida)
    if (!lines || lines.length < 2) {
      throw new BadRequestException(
        'La operación no se registró: el movimiento contable quedó incompleto. ' +
          'Es un fallo del sistema, no de los datos que usted escribió: repórtelo.',
      );
    }

    let totalDebitos = new Prisma.Decimal(0);
    let totalCreditos = new Prisma.Decimal(0);

    for (const line of lines) {
      const debit = new Prisma.Decimal(line.debitAmount ?? 0);
      const credit = new Prisma.Decimal(line.creditAmount ?? 0);

      if (debit.greaterThan(0) && credit.greaterThan(0)) {
        throw new BadRequestException(
          'La operación no se registró: un movimiento contable quedó mal armado ' +
            `(cuenta ${line.accountCode}, con débito y crédito a la vez). ` +
            'Es un fallo del sistema: repórtelo.',
        );
      }
      if (debit.isZero() && credit.isZero()) {
        throw new BadRequestException(
          'La operación no se registró: un movimiento contable quedó en cero ' +
            `(cuenta ${line.accountCode}). Es un fallo del sistema: repórtelo.`,
        );
      }

      // El peso colombiano no tiene centavos: no circula una moneda que valga
      // menos de un peso. Un asiento con decimales no se puede pagar ni contar
      // en un arqueo, y el residuo se arrastra: 34 centavos que entraron por
      // aquí dejaron la cuenta de cartera descuadrada frente al capital
      // pendiente de los préstamos, sin que ninguna otra comprobación lo viera.
      //
      // Quien calcule un monto tiene que redondearlo antes de llegar aquí; el
      // libro no adivina para qué lado.
      const conDecimales = [debit, credit].find(
        (v) => !v.isZero() && !v.mod(1).isZero(),
      );
      if (conDecimales) {
        throw new BadRequestException(
          `Cuenta ${line.accountCode}: ${conDecimales.toString()} tiene centavos. ` +
            'El sistema maneja pesos enteros: redondee el monto antes de registrar el asiento.',
        );
      }

      totalDebitos = totalDebitos.add(debit);
      totalCreditos = totalCreditos.add(credit);
    }

    // 2. Validación de Partida Doble (D = C) — con Decimal para exactitud
    if (!totalDebitos.equals(totalCreditos)) {
      throw new BadRequestException(
        // El detalle se conserva porque es lo que permite encontrar el fallo,
        // pero primero se dice qué pasó y qué hacer.
        'La operación no se registró porque las cuentas no cuadran ' +
          // `Decimal` de Prisma: se pasa a número antes de formatear.
          `(débitos ${formatCurrency(Number(totalDebitos))} contra créditos ${formatCurrency(Number(totalCreditos))}). ` +
          'Es un fallo del sistema, no de los datos que usted escribió: repórtelo.',
      );
    }

    // El delta de una linea: lo declarado, o débito - crédito si no se
    // declaró (solo correcto para cuentas de activo). Se usa tanto para
    // guardar la columna como para mover el saldo, así no pueden separarse.
    const deltaDeLinea = (line: JournalLineDto) =>
      line.cajaDelta !== undefined
        ? line.cajaDelta
        : (line.debitAmount ?? 0) - (line.creditAmount ?? 0);

    // 3. Función de escritura (tipada como any para compatibilidad con el
    //    PrismaClient extendido que usa PrismaService internamente)
    const execute = async (tx: TransaccionPrisma) => {
      // Fecha contable efectiva: la que reportan los informes
      // (`Transaccion.fechaTransaccion` ya la usa). Para los tipos con
      // entidad de origen se toma su fecha efectiva; si no hay fecha que
      // resolver, se guarda la fecha de registro. Antes quedaba NULL y
      // dependía de que cada lector cayera a `createdAt`: una consulta que
      // filtrara solo por `fechaContable` perdía el asiento. Los asientos
      // históricos con NULL siguen cubiertos por `rangoFechaLibro`.
      const fechaContable =
        dto.fechaEfectiva ??
        (await this.resolverFechaContableEfectiva(
          tx,
          referenceType,
          referenceId,
        )) ??
        new Date();

      // a. Crear el encabezado del asiento con sus líneas
      const journalEntry = await tx.journalEntry.create({
        data: {
          referenceType,
          referenceId,
          description,
          isOpening: isOpening ?? false,
          fechaContable,
          createdBy,
          lines: {
            create: lines.map((line) => ({
              accountCode: line.accountCode,
              debitAmount: line.debitAmount ?? null,
              creditAmount: line.creditAmount ?? null,
              cajaId: line.cajaId ?? null,
              // Se guarda lo que la linea mueve en la caja para poder
              // reconciliar despues el saldo contra el libro.
              cajaDelta: line.cajaId ? deltaDeLinea(line) : null,
            })),
          },
        },
        include: { lines: true },
      });

      // b. Sistema Dual: actualizar saldoActual de cada Caja afectada.
      //
      // El delta usa `cajaDelta` si está declarado explícitamente.
      // Si no, lo infiere como débito - crédito (solo correcto para activos).
      // Los servicios de alto nivel SIEMPRE deben declarar cajaDelta.
      // Se suman por caja y se aplican en orden de id.
      //
      // Sumar: un asiento que toca la misma caja en dos líneas debe validarse
      // por el neto. Aplicadas por separado, una salida seguida de una entrada
      // podía rebotar por saldo insuficiente aunque el asiento completo lo
      // dejara en positivo.
      //
      // Ordenar: cada delta negativo bloquea la fila de su caja hasta que la
      // transacción termina. Dos asientos que tocan las mismas dos cajas en
      // orden contrario —una consolidación de ida y otra de vuelta— se
      // quedarían esperando el uno al otro. Con un orden fijo eso no puede
      // pasar.
      const deltas = new Map<string, number>();
      for (const line of lines) {
        if (!line.cajaId) continue;

        const delta = deltaDeLinea(line);

        if (delta === 0) continue;

        deltas.set(line.cajaId, (deltas.get(line.cajaId) ?? 0) + delta);
      }

      for (const cajaId of [...deltas.keys()].sort()) {
        await this.applyCajaDeltaSafely(tx, cajaId, deltas.get(cajaId)!);
      }

      return journalEntry;
    };

    // 4. Usar la transacción externa si existe, o crear una nueva
    if (externalTx) {
      return execute(externalTx);
    }

    return this.prisma.$transaction(execute);
  }

  // ─── Métodos de alto nivel por flujo ─────────────────────────────────────
  //
  // Los servicios existentes (loans, payments, accounting) solo deben llamar
  // estos métodos — nunca manipular códigos de cuenta directamente.

  /**
   * Flujo 1 — Recaudo de pago de un cliente.
   * Débito:  1.2.1 Caja Ruta (entrada de efectivo)
   * Crédito: 1.3.1 Cartera Vigente (reduce deuda)
   *          3.1   Ingresos por Intereses
   *          3.2   Ingresos por Mora
   */
  async registrarPago(params: RegistrarPagoParams, tx?: TransaccionPrisma) {
    const montoExcedente = params.montoExcedente ?? 0;
    const montoTotal =
      params.montoCapital +
      params.montoInteres +
      params.montoMora +
      montoExcedente;
    const caja = params.cajaReceptora;
    const accountCodeCaja = codigoCuentaCaja(caja, params.metodoPago);

    const lines: JournalLineDto[] = [
      {
        accountCode: accountCodeCaja,
        debitAmount: montoTotal,
        cajaId: caja.id,
        cajaDelta: montoTotal,
      },
    ];

    if (params.montoCapital > 0) {
      lines.push({
        accountCode: '1.3.1',
        creditAmount: params.montoCapital,
        // sin cajaId — Cartera Vigente no es una caja física
      });
    }

    if (params.montoInteres > 0) {
      lines.push({ accountCode: '3.1', creditAmount: params.montoInteres });
    }
    if (params.montoMora > 0) {
      lines.push({ accountCode: '3.2', creditAmount: params.montoMora });
    }
    if (montoExcedente > 0) {
      // Saldo a favor del cliente: pasivo, no cartera ni ingreso. Se
      // liquida contra las cuotas del final cuando el crédito cierra.
      lines.push({ accountCode: '2.4', creditAmount: montoExcedente });
    }

    return this.registrarAsiento(
      {
        referenceType: 'PAGO',
        referenceId: params.pagoId,
        description: `Pago recibido — capital: ${formatCurrency(params.montoCapital)} | interés: ${formatCurrency(params.montoInteres)} | mora: ${formatCurrency(params.montoMora)}${montoExcedente > 0 ? ` | saldo a favor: ${formatCurrency(montoExcedente)}` : ''}`,
        createdBy: params.createdBy,
        lines,
      },
      tx,
    );
  }

  /**
   * Flujo 2 — Desembolso de préstamo.
   * Débito:  1.3.1 Cartera Vigente (nace un activo: el derecho de cobro)
   * Crédito: 1.1.1 Caja Principal  (sale el efectivo)
   */
  async registrarDesembolso(
    params: RegistrarDesembolsoParams,
    tx?: TransaccionPrisma,
  ) {
    return this.registrarAsiento(
      {
        referenceType: 'DESEMBOLSO',
        referenceId: params.prestamoId,
        description: `Desembolso de préstamo por ${formatCurrency(params.monto)}`,
        createdBy: params.createdBy,
        lines: [
          {
            accountCode: '1.3.1',
            debitAmount: params.monto,
            // sin cajaId — Cartera Vigente no es caja física
          },
          {
            accountCode: params.accountCodeOrigen, // Origen dinámico
            creditAmount: params.monto,
            cajaId: params.cajaOrigenId,
            cajaDelta: -params.monto, // la caja origen ENTREGA dinero
          },
        ],
      },
      tx,
    );
  }

  /**
   * Flujo 3 — Gasto operativo del cobrador.
   * Débito:  4.x.x Cuenta de Gasto (consume patrimonio)
   * Crédito: 1.2.1 Caja Ruta       (sale el efectivo)
   */
  async registrarGasto(params: RegistrarGastoParams, tx?: TransaccionPrisma) {
    return this.registrarAsiento(
      {
        referenceType: 'GASTO',
        referenceId: params.gastoId,
        description: `Gasto operativo — cuenta ${params.cuentaGasto}`,
        createdBy: params.createdBy,
        lines: [
          {
            accountCode: params.cuentaGasto,
            debitAmount: params.monto,
            // sin cajaId — las cuentas de gasto no son cajas físicas
          },
          {
            accountCode: '1.2.1',
            creditAmount: params.monto,
            cajaId: params.cajaId,
            cajaDelta: -params.monto, // la caja de ruta ENTREGA dinero
          },
        ],
      },
      tx,
    );
  }

  /**
   * Flujo 3B — Venta/crédito de artículo.
   *
   * Débito:  Caja (cuota inicial cobrada, si aplica)
   * Débito:  1.3.1 Cartera Vigente (saldo financiado)
   * Crédito: 3.4 Ingresos por Artículos (precio de venta)
   * Débito:  5.1 Costo de Artículos Vendidos
   * Crédito: 1.5 Inventario de Artículos
   */
  async registrarVentaArticulo(
    params: RegistrarVentaArticuloParams,
    tx?: TransaccionPrisma,
  ) {
    const precioVenta = Number(params.precioVenta || 0);
    const costoArticulo = Number(params.costoArticulo || 0);
    const montoFinanciado = Number(params.montoFinanciado || 0);
    const cuotaInicial = Number(params.cuotaInicial || 0);

    if (precioVenta <= 0) {
      throw new BadRequestException(
        'La venta de artículo debe tener precio de venta mayor a cero.',
      );
    }

    const lines: JournalLineDto[] = [];

    if (cuotaInicial > 0) {
      if (!params.cajaId || !params.accountCodeCaja) {
        throw new BadRequestException(
          'La cuota inicial requiere caja y cuenta de caja.',
        );
      }
      lines.push({
        accountCode: params.accountCodeCaja,
        debitAmount: cuotaInicial,
        cajaId: params.cajaId,
        cajaDelta: +cuotaInicial,
      });
    }

    if (montoFinanciado > 0) {
      lines.push({
        accountCode: '1.3.1',
        debitAmount: montoFinanciado,
      });
    }

    lines.push({
      accountCode: '3.4',
      creditAmount: precioVenta,
    });

    if (costoArticulo > 0) {
      lines.push(
        {
          accountCode: '5.1',
          debitAmount: costoArticulo,
        },
        {
          accountCode: '1.5',
          creditAmount: costoArticulo,
        },
      );
    }

    return this.registrarAsiento(
      {
        referenceType: 'VENTA_ARTICULO',
        referenceId: params.prestamoId,
        fechaEfectiva: params.fechaEfectiva,
        description: `Venta de artículo — precio: ${formatCurrency(precioVenta)} | costo: ${formatCurrency(costoArticulo)}`,
        createdBy: params.createdBy,
        lines,
      },
      tx,
    );
  }

  /**
   * Flujo 4 — Consolidación: cobrador entrega efectivo a oficina.
   * Débito:  1.1.1 Caja Principal (recibe)
   * Crédito: 1.2.1 Caja Ruta     (entrega)
   */
  async registrarConsolidacion(
    params: RegistrarConsolidacionParams,
    tx?: TransaccionPrisma,
  ) {
    const cuentaDestino = params.accountCodeDestino ?? '1.1.1';
    return this.registrarAsiento(
      {
        referenceType: 'CONSOLIDACION',
        referenceId: params.referenceId,
        description: `Consolidación de ${formatCurrency(params.monto)} de ruta a oficina`,
        createdBy: params.createdBy,
        lines: [
          {
            accountCode: cuentaDestino, // Destino dinámico
            debitAmount: params.monto,
            cajaId: params.cajaDestinoId,
            cajaDelta: +params.monto, // caja principal/banco RECIBE
          },
          {
            accountCode: '1.2.1',
            creditAmount: params.monto,
            cajaId: params.cajaOrigenId,
            cajaDelta: -params.monto, // caja de ruta ENTREGA
          },
        ],
      },
      tx,
    );
  }

  /**
   * Flujo 5 — Descuadre de arqueo.
   * Sobrante (diferencia > 0): va a 2.4 Ajustes Pendientes (pasivo)
   * Faltante (diferencia < 0): se debita de 1.4.1 Deuda Cobrador
   */
  async registrarArqueoDescuadre(
    params: RegistrarArqueoDescuadreParams,
    tx?: TransaccionPrisma,
  ) {
    const { diferencia } = params;
    const abs = Math.abs(diferencia);

    const lines: JournalLineDto[] =
      diferencia > 0
        ? [
            // Sobrante: la caja tiene más de lo esperado
            {
              accountCode: '1.2.1',
              debitAmount: abs,
              cajaId: params.cajaId,
              cajaDelta: 0,
            }, // ya está en caja, no mueve
            { accountCode: '2.4', creditAmount: abs }, // se registra como ajuste pendiente
          ]
        : [
            // Faltante: el cobrador debe reintegrar
            { accountCode: '1.4.1', debitAmount: abs }, // cuenta por cobrar al cobrador
            {
              accountCode: '1.2.1',
              creditAmount: abs,
              cajaId: params.cajaId,
              cajaDelta: -abs,
            }, // reduce la caja
          ];

    return this.registrarAsiento(
      {
        referenceType: 'ARQUEO',
        referenceId: params.arqueoId,
        description: `Descuadre de arqueo — ${diferencia > 0 ? 'sobrante' : 'faltante'} de ${formatCurrency(abs)}`,
        createdBy: params.createdBy,
        lines,
      },
      tx,
    );
  }

  /**
   * Flujo 6 — Abono a deuda de cobrador.
   * Débito:  1.x.x Caja Destino (entrada de efectivo)
   * Crédito: 1.4.1 Deuda Cobrador (reduce el activo por cobrar)
   */
  async registrarAbonoDeuda(
    params: RegistrarAbonoDeudaParams,
    tx?: TransaccionPrisma,
  ) {
    return this.registrarAsiento(
      {
        referenceType: 'ABONO_DEUDA',
        referenceId: params.cobradorId,
        description: `Abono a deuda de cobrador — monto: ${formatCurrency(params.monto)}`,
        createdBy: params.createdBy,
        lines: [
          {
            accountCode: params.accountCode,
            debitAmount: params.monto,
            cajaId: params.cajaId,
            cajaDelta: +params.monto,
          },
          {
            accountCode: '1.4.1',
            creditAmount: params.monto,
          },
        ],
      },
      tx,
    );
  }

  // ─── Métodos de consulta ──────────────────────────────────────────────────

  /**
   * Saldo de una cuenta contable calculado desde el libro mayor.
   * Respeta la naturaleza de la cuenta:
   *   DEBITORA  → saldo = débitos - créditos  (Activos, Gastos)
   *   ACREEDORA → saldo = créditos - débitos  (Pasivos, Patrimonio, Ingresos)
   */
  async getSaldoCuenta(accountCode: string): Promise<{
    debitos: Prisma.Decimal;
    creditos: Prisma.Decimal;
    saldo: number;
    nature: string;
  }> {
    const account = await this.prisma.account.findUniqueOrThrow({
      where: { code: accountCode },
      select: { nature: true },
    });

    const result = await this.prisma.journalLine.aggregate({
      where: { accountCode },
      _sum: { debitAmount: true, creditAmount: true },
    });

    const debitos = result._sum.debitAmount ?? new Prisma.Decimal(0);
    const creditos = result._sum.creditAmount ?? new Prisma.Decimal(0);

    const saldo =
      account.nature === 'DEBITORA'
        ? Number(debitos) - Number(creditos)
        : Number(creditos) - Number(debitos);

    return { debitos, creditos, saldo, nature: account.nature };
  }

  /**
   * Verifica integridad global del libro mayor.
   * La suma de TODOS los débitos debe ser exactamente igual a la de todos los créditos.
   * Usa `Decimal.isZero()` — sin tolerancia flotante.
   */
  async verificarIntegridadGlobal(): Promise<{
    balanced: boolean;
    totalDebitos: number;
    totalCreditos: number;
    diferencia: number;
  }> {
    const result = await this.prisma.journalLine.aggregate({
      _sum: { debitAmount: true, creditAmount: true },
    });

    const totalDebitos = result._sum.debitAmount ?? new Prisma.Decimal(0);
    const totalCreditos = result._sum.creditAmount ?? new Prisma.Decimal(0);
    const diferencia = totalDebitos.sub(totalCreditos);

    if (!diferencia.isZero()) {
      this.logger.error(
        `[Ledger] ⚠️ DESBALANCE GLOBAL detectado: ${diferencia.toString()}`,
      );
    }

    return {
      balanced: diferencia.isZero(),
      totalDebitos: Number(totalDebitos),
      totalCreditos: Number(totalCreditos),
      diferencia: diferencia.toNumber(),
    };
  }

  /**
   * Deshace asientos ya registrados, dejando rastro de los dos.
   *
   * No borra nada: por cada asiento original escribe otro con los débitos y
   * los créditos cambiados de lado, que es como se deshace en contabilidad.
   * El original queda para saber qué pasó y la reversa para saber que se
   * deshizo. La caja vuelve sola, porque cada línea lleva su `cajaDelta` con
   * el signo contrario al que tuvo.
   *
   * Es idempotente: una reversa se identifica por el asiento que deshace, así
   * que llamar dos veces no descuenta dos veces.
   *
   * Devuelve los ids de las reversas que escribió.
   */
  async reversarAsientos(
    tx: TransaccionPrisma,
    params: {
      referenceIds: string[];
      referenceTypes: ReferenceTypeContable[];
      createdBy: string;
      motivo?: string;
    },
  ): Promise<string[]> {
    const { referenceIds, referenceTypes, createdBy, motivo } = params;
    if (!referenceIds?.length) return [];

    const originales = await tx.journalEntry.findMany({
      where: {
        referenceId: { in: referenceIds },
        referenceType: { in: referenceTypes },
      },
      include: { lines: true },
    });

    const reversas: string[] = [];

    for (const original of originales) {
      if (!Array.isArray(original.lines) || original.lines.length === 0) {
        continue;
      }

      const referenceIdReversa = `REVERSA:${original.id}`;

      const yaRevertido = await tx.journalEntry.findFirst({
        where: { referenceType: 'AJUSTE', referenceId: referenceIdReversa },
        select: { id: true },
      });
      if (yaRevertido?.id) {
        reversas.push(yaRevertido.id);
        continue;
      }

      const lineas = original.lines
        .map((line) => {
          const debito = Number(line.debitAmount || 0);
          const credito = Number(line.creditAmount || 0);

          return {
            accountCode: line.accountCode,
            debitAmount: credito > 0 ? credito : undefined,
            creditAmount: debito > 0 ? debito : undefined,
            cajaId: line.cajaId || undefined,
            // Lo que salió de la caja vuelve y lo que entró sale.
            cajaDelta:
              line.cajaId && (debito > 0 || credito > 0)
                ? line.cajaDelta !== null && line.cajaDelta !== undefined
                  ? -Number(line.cajaDelta)
                  : credito - debito
                : undefined,
          };
        })
        .filter(
          (l) =>
            Number(l.debitAmount || 0) > 0 || Number(l.creditAmount || 0) > 0,
        );

      if (lineas.length < 2) continue;

      const reversa = await this.registrarAsiento(
        {
          referenceType: 'AJUSTE',
          referenceId: referenceIdReversa,
          description:
            `Reversa de ${original.referenceType} ${original.referenceId}` +
            (motivo ? ` — ${motivo}` : ''),
          createdBy,
          lines: lineas,
        },
        tx,
      );

      if (reversa?.id) reversas.push(reversa.id);
    }

    return reversas;
  }

  /**
   * Radiografía completa del estado contable, para mirarla cuando uno quiera.
   *
   * Las comprobaciones existían pero solo corrían en el cron de las 2 de la
   * mañana, y solo avisaban si algo estaba roto. Para hacer una prueba en
   * producción hace falta lo contrario: mirar el estado ANTES de tocar nada,
   * hacer la operación, y volver a mirar. Si los números son los mismos, la
   * operación no rompió nada; si cambiaron, se sabe exactamente cuál.
   *
   * Solo lee. No escribe ni corrige nada.
   */
  async revisarIntegridad() {
    // Las consultas de esta revision devuelven filas con columnas calculadas (`count`,
    // `sum`), que no corresponden a ningun modelo: el tipo honesto es una fila de valores
    // sin tipar, y `n()` es justo el conversor que las pasa a numero.
    const q = (sql: string): Promise<Array<Record<string, unknown>>> =>
      this.prisma.$queryRawUnsafe(sql);
    const n = (v: unknown) => Number(v ?? 0);

    const [global, cajas, descuadrados, centavos, negativas, inventario] =
      await Promise.all([
        this.verificarIntegridadGlobal(),
        this.verificarIntegridadCajas(),
        // Un asiento que no cuadra consigo mismo. Es más fuerte que el balance
        // global: dos asientos torcidos al revés se compensan y el global sale
        // limpio.
        q(`select count(*)::int t from (
             select e.id from asientos_contables e
             join asientos_lineas l on l."journalEntryId" = e.id
             group by e.id
             having sum(coalesce(l."debitAmount",0) - coalesce(l."creditAmount",0)) <> 0
           ) x`),
        q(`select
             (select count(*)::int from asientos_lineas
               where coalesce("debitAmount",0) % 1 <> 0
                  or coalesce("creditAmount",0) % 1 <> 0) lineas,
             (select count(*)::int from cajas where "saldoActual" % 1 <> 0) cajas,
             (select count(*)::int from cuotas where monto % 1 <> 0) cuotas`),
        q(
          `select count(*)::int t from cajas where "saldoActual" < 0 and activa = true`,
        ),
        q(`select
             (select coalesce(sum(coalesce("debitAmount",0)-coalesce("creditAmount",0)),0)
                from asientos_lineas where "accountCode" like '1.5%') libro,
             (select coalesce(sum(stock*costo),0) from "Producto" where "eliminadoEn" is null) bodega`),
      ]);

    const cajasDescuadradas = cajas.filter((c) => !c.correct);
    const totalCentavos =
      n(centavos[0].lineas) + n(centavos[0].cajas) + n(centavos[0].cuotas);
    const difInventario = n(inventario[0].libro) - n(inventario[0].bodega);

    const problemas: string[] = [];
    if (!global.balanced) {
      problemas.push(`El libro no cuadra por ${global.diferencia}.`);
    }
    if (n(descuadrados[0].t) > 0) {
      problemas.push(
        `${descuadrados[0].t} asiento(s) no cuadran por sí solos.`,
      );
    }
    if (cajasDescuadradas.length > 0) {
      problemas.push(
        `${cajasDescuadradas.length} caja(s) con saldo distinto al del libro: ` +
          cajasDescuadradas
            .map((c) => `${c.nombre} (${c.diferencia})`)
            .join(', '),
      );
    }
    if (n(negativas[0].t) > 0) {
      problemas.push(`${negativas[0].t} caja(s) en negativo.`);
    }
    if (totalCentavos > 0) {
      problemas.push(
        `${totalCentavos} valor(es) con centavos. El sistema maneja pesos enteros.`,
      );
    }
    if (difInventario !== 0) {
      problemas.push(
        `El inventario del libro difiere de la bodega en ${difInventario}. ` +
          'Se corrige una vez con "regularizar inventario".',
      );
    }

    return {
      revisadoEn: new Date().toISOString(),
      todoEnOrden: problemas.length === 0,
      problemas,
      libro: {
        cuadrado: global.balanced,
        debitos: global.totalDebitos,
        creditos: global.totalCreditos,
        diferencia: global.diferencia,
        asientosDescuadrados: n(descuadrados[0].t),
      },
      cajas: cajas.map((c) => ({
        nombre: c.nombre,
        saldo: c.saldoCaja,
        segunElLibro: c.saldoLibro,
        diferencia: c.diferencia,
        cuadra: c.correct,
      })),
      cajasEnNegativo: n(negativas[0].t),
      centavos: {
        total: totalCentavos,
        lineasDeAsiento: n(centavos[0].lineas),
        cajas: n(centavos[0].cajas),
        cuotas: n(centavos[0].cuotas),
      },
      inventario: {
        segunElLibro: n(inventario[0].libro),
        enBodega: n(inventario[0].bodega),
        diferencia: difInventario,
      },
    };
  }

  /**
   * Verifica que el `saldoActual` de cada Caja coincida con la suma de sus líneas en el Ledger.
   */
  async verificarIntegridadCajas(): Promise<
    Array<{
      cajaId: string;
      nombre: string;
      saldoCaja: number;
      saldoLibro: number;
      diferencia: number;
      correct: boolean;
    }>
  > {
    const cajas = await this.prisma.caja.findMany({
      where: { activa: true },
      select: { id: true, nombre: true, saldoActual: true },
    });

    const report: Array<{
      cajaId: string;
      nombre: string;
      saldoCaja: number;
      saldoLibro: number;
      diferencia: number;
      correct: boolean;
    }> = [];

    for (const caja of cajas) {
      // Las líneas guardadas desde que existe `cajaDelta` dicen exactamente
      // cuánto movieron la caja. Antes había que deducirlo como
      // débitos - créditos, que solo es correcto para cuentas de activo.
      // Las históricas tienen `cajaDelta` NULL: se suman por separado las
      // explícitas y las heredadas. Antes, una sola línea antigua hacía que
      // todo el libro de la caja se recalculara como débitos - créditos,
      // descartando el delta explícito de las líneas nuevas.
      const conDelta = await this.prisma.journalLine.aggregate({
        where: { cajaId: caja.id, cajaDelta: { not: null } },
        _sum: { cajaDelta: true },
      });
      const legado = await this.prisma.journalLine.aggregate({
        where: { cajaId: caja.id, cajaDelta: null },
        _sum: { debitAmount: true, creditAmount: true },
      });

      const saldoLibro =
        Number(conDelta._sum.cajaDelta ?? 0) +
        Number(legado._sum.debitAmount ?? 0) -
        Number(legado._sum.creditAmount ?? 0);
      const saldoCaja = Number(caja.saldoActual);
      const diferencia = saldoCaja - saldoLibro;

      const correct = Math.abs(diferencia) < 0.01; // Tolerancia para decimales

      if (!correct) {
        this.logger.error(
          `[Ledger] ❌ DESCUADRE en Caja "${caja.nombre}" (${caja.id}): Caja: ${saldoCaja} | Libro: ${saldoLibro} | Dif: ${diferencia}`,
        );
      }

      report.push({
        cajaId: caja.id,
        nombre: caja.nombre,
        saldoCaja,
        saldoLibro,
        diferencia,
        correct,
      });
    }

    return report;
  }

  /**
   * Flujo 8 — Baja por Pérdida (Castigo de Cartera).
   * Débito:  4.3 Pérdidas Incobrables (Gasto)
   * Crédito: 1.3.1 Cartera Vigente (Activo ↓)
   */
  async registrarBajaCartera(
    params: RegistrarBajaCarteraParams,
    tx?: TransaccionPrisma,
  ) {
    return this.registrarAsiento(
      {
        referenceType: 'CASTIGO_CARTERA',
        referenceId: params.prestamoId,
        description: `Castigo de cartera por pérdida incobrable #${params.prestamoId}`,
        createdBy: params.createdBy,
        lines: [
          {
            accountCode: '4.3', // Pérdidas Incobrables
            debitAmount: params.monto,
          },
          {
            accountCode: '1.3.1', // Cartera Vigente
            creditAmount: params.monto,
          },
        ],
      },
      tx,
    );
  }

  /**
   * Corrección autorizada de precio pactado o cuota inicial de un crédito de
   * artículo ya contabilizado. Replica el asiento de VENTA_ARTICULO con los
   * deltas: la inicial mueve caja de verdad (hay Transacción aparte), el
   * financiado mueve 1.3.1 y el precio mueve 3.4. Cuadra porque
   * Δinicial + Δfinanciado = Δprecio.
   */
  async registrarAjusteVentaArticulo(
    params: {
      prestamoId: string;
      precioAnterior: number;
      precioNuevo: number;
      inicialAnterior: number;
      inicialNueva: number;
      cajaId?: string;
      cuentaCaja?: string;
      createdBy: string;
    },
    tx?: TransaccionPrisma,
  ) {
    const dPrecio = params.precioNuevo - params.precioAnterior;
    const dInicial = params.inicialNueva - params.inicialAnterior;
    const dFinanciado = dPrecio - dInicial;

    const lines: JournalLineDto[] = [];
    if (dInicial !== 0) {
      if (!params.cajaId || !params.cuentaCaja) {
        throw new BadRequestException(
          'La corrección de la cuota inicial requiere una caja activa.',
        );
      }
      lines.push({
        accountCode: params.cuentaCaja,
        ...(dInicial > 0
          ? { debitAmount: dInicial }
          : { creditAmount: -dInicial }),
        cajaId: params.cajaId,
        cajaDelta: dInicial,
      });
    }
    if (dFinanciado !== 0) {
      lines.push({
        accountCode: '1.3.1',
        ...(dFinanciado > 0
          ? { debitAmount: dFinanciado }
          : { creditAmount: -dFinanciado }),
      });
    }
    if (dPrecio !== 0) {
      lines.push({
        accountCode: '3.4',
        ...(dPrecio > 0
          ? { creditAmount: dPrecio }
          : { debitAmount: -dPrecio }),
      });
    }
    if (lines.length < 2) return null;

    return this.registrarAsiento(
      {
        referenceType: 'AJUSTE',
        referenceId: params.prestamoId,
        description: `Ajuste de venta de artículo por corrección — préstamo #${params.prestamoId}`,
        createdBy: params.createdBy,
        lines,
      },
      tx,
    );
  }

  /**
   * Ajuste del costo reconocido cuando se corrige el artículo asociado a una
   * venta ya contabilizada. Replica las líneas de costo del asiento
   * VENTA_ARTICULO (5.1 gasto / 1.5 inventario) por la diferencia de costo.
   */
  async registrarAjusteCostoArticulo(
    params: {
      prestamoId: string;
      costoAnterior: number;
      costoNuevo: number;
      createdBy: string;
    },
    tx?: TransaccionPrisma,
  ) {
    const delta = params.costoNuevo - params.costoAnterior;
    if (delta === 0) return null;
    const abs = Math.abs(delta);
    return this.registrarAsiento(
      {
        referenceType: 'AJUSTE',
        referenceId: params.prestamoId,
        description: `Ajuste de costo de artículo por corrección — préstamo #${params.prestamoId}`,
        createdBy: params.createdBy,
        lines: delta > 0
          ? [
              { accountCode: '5.1', debitAmount: abs },
              { accountCode: '1.5', creditAmount: abs },
            ]
          : [
              { accountCode: '5.1', creditAmount: abs },
              { accountCode: '1.5', debitAmount: abs },
            ],
      },
      tx,
    );
  }

  /**
   * Excedente de una corrección de obligación: dinero legítimamente
   * recibido que ya no tiene obligación que lo respalde.
   *
   * - SALDO_FAVOR: el cliente tiene un crédito a su favor → pasivo 2.4
   *   (Ajustes Pendientes). Los débitos revierten el reconocimiento que el
   *   pago original hizo en 1.3.1 (capital), 3.1 (interés) y 3.2 (mora).
   * - DEVOLUCION: el dinero sale por caja → la misma reversa pero el
   *   crédito va a la cuenta de caja indicada.
   */
  async registrarExcedenteCuota(
    params: {
      prestamoId: string;
      capital: number;
      interes: number;
      mora: number;
      contrapartida: 'SALDO_FAVOR' | { cuentaCaja: string; cajaId: string };
      createdBy: string;
    },
    tx?: TransaccionPrisma,
  ) {
    const total = params.capital + params.interes + params.mora;
    if (total <= 0) return null;
    const lines: JournalLineDto[] = [];
    if (params.capital > 0) lines.push({ accountCode: '1.3.1', debitAmount: params.capital });
    if (params.interes > 0) lines.push({ accountCode: '3.1', debitAmount: params.interes });
    if (params.mora > 0) lines.push({ accountCode: '3.2', debitAmount: params.mora });
    if (params.contrapartida === 'SALDO_FAVOR') {
      lines.push({ accountCode: '2.4', creditAmount: total });
    } else {
      lines.push({
        accountCode: params.contrapartida.cuentaCaja,
        creditAmount: total,
        cajaId: params.contrapartida.cajaId,
        cajaDelta: -total,
      });
    }
    return this.registrarAsiento(
      {
        referenceType: 'AJUSTE',
        referenceId: params.prestamoId,
        description: `Excedente por corrección de obligación — préstamo #${params.prestamoId}`,
        createdBy: params.createdBy,
        lines,
      },
      tx,
    );
  }

  /**
   * Flujo 9 — Ajuste de Cartera por Modificación.
   * Débito/Crédito: 1.3.1 Cartera Vigente
   * Contrapartida:  2.3 Ajustes Contables
   */
  async registrarAjusteCartera(
    params: RegistrarAjusteCarteraParams,
    tx?: TransaccionPrisma,
  ) {
    const esIncremento = params.montoDiferencia > 0;
    const montoAbs = Math.abs(params.montoDiferencia);

    return this.registrarAsiento(
      {
        referenceType: 'AJUSTE',
        referenceId: params.prestamoId,
        description: `Ajuste de saldo por modificación de préstamo #${params.prestamoId}`,
        createdBy: params.createdBy,
        lines: [
          {
            accountCode: '1.3.1',
            [esIncremento ? 'debitAmount' : 'creditAmount']: montoAbs,
          },
          {
            accountCode: '2.3', // Ajustes Contables (Patrimonio/Ajuste)
            [esIncremento ? 'creditAmount' : 'debitAmount']: montoAbs,
          },
        ],
      },
      tx,
    );
  }
}
