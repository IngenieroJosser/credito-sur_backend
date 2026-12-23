import { randomUUID } from 'node:crypto';
import { Prisma, RolUsuario } from '@prisma/client';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { editarPlanAdministrativo } from './editar-plan-administrativo';
import type {
  ConfirmarPlanAdministrativoDto,
  CorreccionCuotaDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import { LedgerService } from '../accounting/ledger.service';

function estadoPorPago(
  pagado: number,
  monto: number,
): 'PAGADA' | 'PARCIAL' | 'PENDIENTE' {
  if (monto > 0 && pagado >= monto) return 'PAGADA';
  if (pagado > 0) return 'PARCIAL';
  return 'PENDIENTE';
}

/**
 * Corrección directa de la obligación de una cuota (alternativa B):
 * el pago legítimo se conserva y solo se corrige el valor pactado.
 * Cubre la matriz del mandato §8 sobre la base aislada fase3_pruebas.
 */
describeConBaseAislada(
  'Corrección de la obligación de cuotas con PostgreSQL aislado',
  'corrección de cuotas',
  (prisma) => {

    const calcular = (prestamo: { monto: unknown; interesTotal: unknown; cantidadCuotas: number }) => ({
      monto: Number(prestamo.monto),
      interesTotal: Number(prestamo.interesTotal),
      cantidad: prestamo.cantidadCuotas,
      plazoInteresMeses: null,
      cuotas: [],
    });

    interface CuotaSpec {
      capital: number;
      interes: number;
      mora?: number;
      pagado?: number;
      estado?: 'PENDIENTE' | 'PARCIAL' | 'PAGADA' | 'VENCIDA';
      prorroga?: boolean;
    }

    async function montarCredito(opciones: {
      tipo?: 'EFECTIVO' | 'ARTICULO';
      historico?: boolean;
      cuotas: CuotaSpec[];
      fechas?: string[];
      condonado?: number;
      conDesembolso?: boolean;
      conPago?: boolean;
      conCaja?: boolean;
      conTransaccionPago?: boolean;
    }) {
      const clave = randomUUID().slice(0, 12);
      const usuario = await prisma.usuario.create({
        data: {
          correo: `cuota-${clave}@example.invalid`,
          nombres: 'Admin',
          apellidos: 'Prueba',
          rol: 'ADMIN',
          hashContrasena: 'sin-acceso',
        },
      });
      const titular = await prisma.cliente.create({
        data: {
          dni: clave,
          codigo: clave,
          nombres: 'Cliente',
          apellidos: 'Prueba',
          telefono: '3000000000',
          creadoPorId: usuario.id,
        },
      });
      const tipo = opciones.tipo ?? 'EFECTIVO';
      const fechas = opciones.fechas ?? opciones.cuotas.map((_, i) =>
        `2025-0${(i % 9) + 1}-10`);
      const vencimientos = fechas.map((d) => new Date(d + 'T05:00:00.000Z'));
      let saldo = 0;
      const datosCuotas = opciones.cuotas.map((c, i) => {
        const monto = c.capital + c.interes + (c.mora ?? 0);
        const pagado = c.pagado ?? 0;
        saldo += monto - pagado;
        return {
          numeroCuota: i + 1,
          fechaVencimiento: vencimientos[i],
          monto,
          montoCapital: c.capital,
          montoInteres: c.interes,
          montoInteresMora: c.mora ?? 0,
          montoPagado: pagado,
          estado: c.estado ?? estadoPorPago(pagado, monto),
          fechaPago: pagado > 0 ? vencimientos[i] : null,
          fechaVencimientoProrroga: c.prorroga ? new Date('2099-01-15T05:00:00.000Z') : null,
        };
      });
      const monto = datosCuotas.reduce((s, c) => s + c.montoCapital, 0);
      const interesTotal = datosCuotas.reduce((s, c) => s + c.montoInteres, 0) + (opciones.condonado ?? 0);
      const credito = await prisma.prestamo.create({
        data: {
          numeroPrestamo: `CUOTA-${clave}`,
          tipoPrestamo: tipo,
          clienteId: titular.id,
          creadoPorId: usuario.id,
          monto,
          cuotaInicial: tipo === 'ARTICULO' ? 50000 : 0,
          precioVentaArticulo: tipo === 'ARTICULO' ? monto + 50000 : null,
          interesTotal,
          interesCondonado: opciones.condonado ?? 0,
          totalPagado: datosCuotas.reduce((s, c) => s + c.montoPagado, 0),
          capitalPagado: datosCuotas.reduce((s, c) => s + Math.min(c.montoPagado, c.montoCapital), 0),
          saldoPendiente: saldo,
          tasaInteres: tipo === 'ARTICULO' ? 0 : 10,
          tasaInteresMora: 0,
          plazoMeses: datosCuotas.length,
          frecuenciaPago: 'MENSUAL',
          cantidadCuotas: datosCuotas.length,
          estado: 'ACTIVO',
          estadoAprobacion: 'APROBADO',
          fechaInicio: vencimientos[0],
          fechaPrimerCobro: vencimientos[0],
          fechaFin: vencimientos.at(-1)!,
          cargaHistoricaEn: opciones.historico ? vencimientos[0] : null,
          cuotas: { create: datosCuotas },
        },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });
      let pago: { id: string; numeroPago: string; montoTotal: unknown } | null = null;
      if (opciones.conPago) {
        const conAbono = credito.cuotas.filter((c) => Number(c.montoPagado) > 0);
        pago = await prisma.pago.create({
          data: {
            numeroPago: `PAGO-${clave}`,
            clienteId: titular.id,
            prestamoId: credito.id,
            cobradorId: usuario.id,
            montoTotal: conAbono.reduce((s, c) => s + Number(c.montoPagado), 0),
            metodoPago: 'EFECTIVO',
            tipoRegistro: 'ABONO',
            fechaPago: vencimientos[0],
            detalles: {
              create: conAbono.map((c) => ({
                cuotaId: c.id,
                monto: Number(c.montoPagado),
                montoCapital: Math.min(Number(c.montoPagado), Number(c.montoCapital)),
                montoInteres: Math.max(0, Number(c.montoPagado) - Number(c.montoCapital)),
                montoInteresMora: 0,
              })),
            },
          },
        });
      }
      if (opciones.conDesembolso) {
        const asiento = await prisma.journalEntry.create({
          data: {
            referenceType: 'DESEMBOLSO',
            referenceId: credito.id,
            createdBy: usuario.id,
            description: 'Desembolso de prueba',
          },
        });
        await prisma.journalLine.createMany({
          data: [
            { journalEntryId: asiento.id, accountCode: '1.3.1', debitAmount: monto },
            { journalEntryId: asiento.id, accountCode: '1.1.1', creditAmount: monto },
          ],
        });
      }
      let cajaId: string | null = null;
      if (opciones.conCaja) {
        const caja = await prisma.caja.create({
          data: {
            codigo: `CAJA-${clave}`.slice(0, 20),
            nombre: 'Caja de prueba',
            tipo: 'PRINCIPAL',
            responsableId: usuario.id,
            activa: true,
            saldoActual: opciones.conTransaccionPago && pago ? Number(pago.montoTotal) : 0,
          },
        });
        cajaId = caja.id;
      }
      if (opciones.conTransaccionPago && pago) {
        await prisma.transaccion.create({
          data: {
            numeroTransaccion: `TRX-${clave}`,
            cajaId: cajaId!,
            tipo: 'INGRESO',
            monto: Number(pago.montoTotal),
            descripcion: 'Pago de prueba',
            creadoPorId: usuario.id,
            tipoReferencia: 'PAGO',
            referenciaId: pago.numeroPago,
          },
        });
      }
      return { clave, usuario, titular, credito, pago, cajaId };
    }

    async function limpiar(m: Awaited<ReturnType<typeof montarCredito>>) {
      const prestamos = { creadoPorId: m.usuario.id };
      await prisma.$transaction([
        prisma.ajusteCuota.deleteMany({ where: { prestamo: prestamos } }),
        prisma.registroAuditoria.deleteMany({ where: { usuarioId: m.usuario.id } }),
        prisma.transaccion.deleteMany({ where: { creadoPorId: m.usuario.id } }),
        prisma.journalLine.deleteMany({ where: { journalEntry: { createdBy: m.usuario.id } } }),
        prisma.journalEntry.deleteMany({ where: { createdBy: m.usuario.id } }),
        prisma.detallePago.deleteMany({ where: { pago: { prestamo: prestamos } } }),
        prisma.pago.deleteMany({ where: { prestamo: prestamos } }),
        prisma.cuota.deleteMany({ where: { prestamo: prestamos } }),
        prisma.prestamo.deleteMany({ where: prestamos }),
        prisma.caja.deleteMany({ where: { responsableId: m.usuario.id } }),
        prisma.cliente.deleteMany({ where: { creadoPorId: m.usuario.id } }),
        prisma.usuario.delete({ where: { id: m.usuario.id } }),
      ]);
    }

    const actorDe = (m: Awaited<ReturnType<typeof montarCredito>>) =>
      ({ id: m.usuario.id, rol: RolUsuario.ADMIN });
    const ledger = () => new LedgerService(prisma);
    let correlativo = 0;
    const generarNumero = (prefijo: string) => `${prefijo}-TEST-${++correlativo}`;

    type Escenario = Awaited<ReturnType<typeof montarCredito>>;
    type CorreccionCuotaSpec = {
      cuotaId: string;
      montoCapital: number;
      montoInteres: number;
      montoInteresMora?: number;
      montoPagado?: number;
    };
    const dtoCorreccion = (
      m: Escenario,
      correcciones: CorreccionCuotaSpec[],
    ): EditarPlanAdministrativoDto => ({
      version: m.credito.version,
      correccionesCuotas: correcciones,
    });

    const dtoConfirmacion = (
      cambios: EditarPlanAdministrativoDto,
      huella: string,
      motivo: string,
    ): ConfirmarPlanAdministrativoDto => ({
      ...cambios,
      motivo,
      tipoCambio: 'CORRECCION',
      autorizaAjusteCartera: true,
      huella,
    });

    const confirmarCorreccion = (
      m: Escenario,
      cambios: EditarPlanAdministrativoDto,
      simulacion: { huella: string },
      motivo: string,
    ) =>
      editarPlanAdministrativo(
        prisma, m.credito.id, cambios, actorDe(m), calcular,{ confirmar: dtoConfirmacion(cambios, simulacion.huella, motivo), ledger: ledger(), generarNumero: generarNumero });

    async function cuotasDe(id: string) {
      return prisma.cuota.findMany({
        where: { prestamoId: id },
        orderBy: { numeroCuota: 'asc' },
      });
    }

    async function simularCorreccion(
      m: Escenario,
      correcciones: CorreccionCuotaSpec[],
    ) {
      const cambios = dtoCorreccion(m, correcciones);
      const simulacion = await editarPlanAdministrativo(
        prisma, m.credito.id, cambios, actorDe(m), calcular,{ confirmar: undefined, ledger: ledger(), generarNumero: undefined });
      return { cambios, simulacion };
    }

    async function lineasDeAsiento(donde: Prisma.JournalEntryWhereInput) {
      const asiento = await prisma.journalEntry.findFirstOrThrow({
        where: donde, include: { lines: true },
      });
      return asiento.lines.map((l) => ({
        accountCode: l.accountCode,
        debit: l.debitAmount == null ? 0 : Number(l.debitAmount),
        credit: l.creditAmount == null ? 0 : Number(l.creditAmount),
      }));
    }

    it('caso obligatorio: cuota de $105.000 corregida a $90.000 con $50.000 abonados', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10', '2099-02-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const antesCuotas = await cuotasDe(m.credito.id);
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 80000, montoInteres: 10000 },
        ]);
        expect(simulacion.correccionesCuotas).toEqual([
          expect.objectContaining({
            numeroCuota: 1,
            antes: expect.objectContaining({ monto: 105000, montoPagado: 50000 }),
            despues: expect.objectContaining({ monto: 90000, montoPagado: 50000 }),
          }),
        ]);
        expect(simulacion.ajusteCorreccion).toEqual(
          expect.objectContaining({ tipo: 'EFECTIVO', diferenciaCapital: -10000 }),
        );
        // La simulación no escribe nada.
        expect(await cuotasDe(m.credito.id)).toEqual(antesCuotas);
        expect(await prisma.registroAuditoria.count({ where: { entidadId: m.credito.id } })).toBe(0);

        await confirmarCorreccion(m, cambios, simulacion,
          'La cuota estaba valorada por encima de lo pactado.');

        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } }, pagos: { include: { detalles: true } } },
        });
        const cuota1 = despues.cuotas[0];
        expect(Number(cuota1.monto)).toBe(90000);
        expect(Number(cuota1.montoCapital)).toBe(80000);
        expect(Number(cuota1.montoInteres)).toBe(10000);
        expect(Number(cuota1.montoPagado)).toBe(50000);
        expect(cuota1.estado).toBe('PARCIAL');
        // El pago y su soporte quedan intactos.
        expect(despues.pagos).toHaveLength(1);
        expect(despues.pagos[0].id).toBe(m.pago!.id);
        expect(despues.pagos[0].detalles).toHaveLength(1);
        // Saldo: 275000 pendientes − 15000 de obligación corregida.
        expect(Number(despues.saldoPendiente)).toBe(260000);
        expect(Number(despues.monto)).toBe(280000);
        // Ajuste de cartera por la diferencia de capital.
        expect(
          await lineasDeAsiento({ referenceId: m.credito.id, referenceType: 'AJUSTE' }),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ accountCode: '1.3.1', credit: 10000 }),
            expect.objectContaining({ accountCode: '2.3', debit: 10000 }),
          ]),
        );
        const auditoria = await prisma.registroAuditoria.findFirstOrThrow({
          where: { entidadId: m.credito.id },
        });
        expect(auditoria).toMatchObject({
          accion: 'EDITAR_PLAN_ADMINISTRATIVO',
          usuarioId: m.usuario.id,
        });
        expect(auditoria.cambios).toMatchObject({
          correccionesCuotas: [
            expect.objectContaining({ numeroCuota: 1 }),
          ],
        });
      } finally {
        await limpiar(m);
      }
    });

    it('cuota corregida a un importe igual al abonado queda PAGADA', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 50000, interes: 10000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 40000, montoInteres: 10000 },
        ]);
        expect(simulacion.excedente?.total ?? 0).toBe(0);
        await confirmarCorreccion(m, cambios, simulacion,
          'La cuota corregida equivale a lo abonado.');
        const cuota1 = (await cuotasDe(m.credito.id))[0];
        expect(Number(cuota1.monto)).toBe(50000);
        expect(Number(cuota1.montoPagado)).toBe(50000);
        expect(cuota1.estado).toBe('PAGADA');
      } finally {
        await limpiar(m);
      }
    });

    it('cuota corregida por debajo del abono: excedente a saldo a favor con asiento 2.4', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 30000, montoInteres: 10000 },
        ]);
        expect(simulacion.excedente?.total).toBe(10000);
        expect(simulacion.excedente?.remanentes).toEqual([
          expect.objectContaining({ monto: 10000, numeroCuota: 1 }),
        ]);
        await confirmarCorreccion(m, cambios, simulacion,
          'El valor pactado era menor a lo aplicado.');
        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
        });
        const cuota1 = (await cuotasDe(m.credito.id))[0];
        expect(cuota1.estado).toBe('PAGADA');
        // Sin distribución: solo queda la obligación de la cuota 2 (110000).
        expect(Number(despues.saldoPendiente)).toBe(110000);
        // El excedente no genera transacción de caja ni pago nuevo.
        expect(await prisma.transaccion.count({ where: { referenciaId: m.credito.id } })).toBe(0);
        expect(await prisma.pago.count({ where: { prestamoId: m.credito.id } })).toBe(1);
        const ajustes = await prisma.ajusteCuota.findMany({ where: { prestamoId: m.credito.id } });
        expect(ajustes).toHaveLength(1);
        expect(ajustes[0]).toMatchObject({
          tratamiento: 'SALDO_FAVOR', cuotaDestinoId: null,
        });
        expect(Number(ajustes[0].monto)).toBe(10000);
        expect(await lineasDeAsiento({ id: ajustes[0].journalEntryId! })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ accountCode: '2.4', credit: 10000 }),
          ]),
        );
      } finally {
        await limpiar(m);
      }
    });

    it('re-corregir el mismo abono no vuelve a generar el excedente ya aplicado', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        cuotas: [
          { capital: 160000, interes: 19000, pagado: 179000, estado: 'PAGADA' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        // Primera corrección: la obligación baja de 179.000 a 170.000 y los
        // 9.000 de más quedan registrados como excedente (saldo a favor).
        const primera = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 160000, montoInteres: 10000 },
        ]);
        expect(primera.simulacion.excedente?.total).toBe(9000);
        await confirmarCorreccion(m, primera.cambios, primera.simulacion,
          'El valor pactado era menor a lo aplicado.');
        // Segunda corrección con el mismo abono de 179.000: los 9.000 ya
        // están en ajustes_cuota — no puede nacer otro excedente ni moverse
        // otra vez el saldo (caso reportado: abono 179 → modal 170 → 179
        // generaba 9.000 fantasma en cada guardado).
        const fresco = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
        });
        m.credito.version = fresco.version;
        const segunda = await simularCorreccion(m, [
          {
            cuotaId: cuota.id,
            montoCapital: 160000,
            montoInteres: 10000,
            montoPagado: 179000,
          },
        ]);
        expect(segunda.simulacion.excedente?.total ?? 0).toBe(0);
        await confirmarCorreccion(m, segunda.cambios, segunda.simulacion,
          'Se vuelve a guardar la misma corrección.');
        const ajustes = await prisma.ajusteCuota.findMany({
          where: { prestamoId: m.credito.id },
        });
        expect(ajustes).toHaveLength(1);
        expect(Number(ajustes[0].monto)).toBe(9000);
        const cuota1 = (await cuotasDe(m.credito.id))[0];
        expect(Number(cuota1.montoPagado)).toBe(170000);
        const credito = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
        });
        expect(Number(credito.totalPagado)).toBe(179000);
      } finally {
        await limpiar(m);
      }
    });

    it('el excedente queda como saldo a favor en la cuota de origen sin tocar las demás', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000, pagado: 20000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2025-07-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const otra = m.credito.cuotas[1];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 30000, montoInteres: 10000 },
        ]);
        expect(simulacion.excedente?.remanentes).toEqual([
          expect.objectContaining({ monto: 10000, numeroCuota: 1 }),
        ]);
        await confirmarCorreccion(m, cambios, simulacion,
          'El abono superó la obligación corregida.');
        const cuotas = await cuotasDe(m.credito.id);
        expect(cuotas[0].estado).toBe('PAGADA');
        expect(Number(cuotas[0].montoPagado)).toBe(40000);
        // La cuota 2 conserva su obligación y su abono: el excedente no se
        // reparte ni prepaga otras cuotas.
        expect(cuotas[1].id).toBe(otra.id);
        expect(Number(cuotas[1].montoPagado)).toBe(20000);
        const ajustes = await prisma.ajusteCuota.findMany({ where: { prestamoId: m.credito.id } });
        expect(ajustes).toHaveLength(1);
        expect(ajustes[0]).toMatchObject({
          tratamiento: 'SALDO_FAVOR',
          cuotaOrigenId: cuota.id, cuotaDestinoId: null,
        });
        expect(Number(ajustes[0].monto)).toBe(10000);
      } finally {
        await limpiar(m);
      }
    });

    it('crédito liquidado con excedente queda PAGADO con saldo a favor', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 105000, estado: 'PAGADA' },
        ],
        fechas: ['2025-06-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 70000, montoInteres: 10000 },
        ]);
        expect(simulacion.excedente?.total).toBe(25000);
        expect(simulacion.estadoPropuesto).toBe('PAGADO');
        await confirmarCorreccion(m, cambios, simulacion,
          'Cuota corregida y crédito liquidado.');
        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
          include: { cuotas: true },
        });
        expect(despues.estado).toBe('PAGADO');
        expect(Number(despues.saldoPendiente)).toBe(0);
        expect(despues.cuotas[0].estado).toBe('PAGADA');
        const ajustes = await prisma.ajusteCuota.findMany({ where: { prestamoId: m.credito.id } });
        expect(ajustes).toHaveLength(1);
        expect(ajustes[0].tratamiento).toBe('SALDO_FAVOR');
        expect(Number(ajustes[0].monto)).toBe(25000);
      } finally {
        await limpiar(m);
      }
    });

    it('solo reabre el crédito al confirmar una cuota corregida con deuda', async () => {
      const m = await montarCredito({
        historico: true, cuotas: [{ capital: 90000, interes: 10000, pagado: 100000 }],
      });
      try {
        const where = { id: m.credito.id };
        await prisma.prestamo.update({ where, data: { estado: 'PAGADO' } });
        const cambios = {
          version: m.credito.version,
          correccionesCuotas: [{ cuotaId: m.credito.cuotas[0].id, montoCapital: 90000, montoInteres: 20000 }],
        };
        const sim = await editarPlanAdministrativo(prisma, where.id, cambios, actorDe(m), calcular,{ confirmar: undefined, ledger: ledger(), generarNumero: undefined });
        expect((await prisma.prestamo.findUniqueOrThrow({ where })).estado).toBe('PAGADO');
        await editarPlanAdministrativo(prisma, where.id, cambios, actorDe(m), calcular,{ confirmar: {
          ...dtoConfirmacion(cambios, sim.huella, 'Corregir interés pactado'),
        }, ledger: ledger(), generarNumero: undefined });
        const despues = await prisma.prestamo.findUniqueOrThrow({ where, include: { cuotas: true } });
        expect(Number(despues.saldoPendiente)).toBe(10000);
        expect(despues.estado).toBe('EN_MORA');
        expect(despues.cuotas[0]).toMatchObject({ estado: 'PARCIAL', fechaPago: null });
      } finally { await limpiar(m); }
    });

    it('conserva prórroga y corrige el cargo de mora de la cuota', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, mora: 5000, pagado: 50000, estado: 'PARCIAL', prorroga: true },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-03-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 80000, montoInteres: 10000, montoInteresMora: 3000 },
        ]);
        expect(simulacion.correccionesCuotas![0].despues).toMatchObject({
          monto: 93000, montoInteresMora: 3000,
        });
        await confirmarCorreccion(m, cambios, simulacion,
          'Se corrige capital, interés y cargo de prórroga.');
        const cuota1 = (await cuotasDe(m.credito.id))[0];
        expect(Number(cuota1.montoInteresMora)).toBe(3000);
        expect(cuota1.fechaVencimientoProrroga).not.toBeNull();
        expect(Number(cuota1.montoPagado)).toBe(50000);
      } finally {
        await limpiar(m);
      }
    });

    it('la corrección no altera el interés ya condonado del crédito', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        condonado: 5000,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10', '2099-02-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 30000, montoInteres: 10000 },
        ]);
        await confirmarCorreccion(m, cambios, simulacion,
          'El excedente queda como saldo a favor, sin condonar interés.');
        const despues = await prisma.prestamo.findUniqueOrThrow({ where: { id: m.credito.id } });
        // Sin condonación: el condonado registrado no cambia.
        expect(Number(despues.interesCondonado)).toBe(5000);
      } finally {
        await limpiar(m);
      }
    });

    it('crédito histórico de artículo corrige la obligación sin exigir asiento de desembolso', async () => {
      const m = await montarCredito({
        tipo: 'ARTICULO',
        historico: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 0, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 0 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 80000, montoInteres: 0 },
        ]);
        expect(simulacion.ajusteCorreccion).toBeNull();
        await confirmarCorreccion(m, cambios, simulacion,
          'Cuota de artículo histórico mal valorada.');
        const cuota1 = (await cuotasDe(m.credito.id))[0];
        expect(Number(cuota1.monto)).toBe(80000);
        expect(Number(cuota1.montoPagado)).toBe(50000);
        expect(cuota1.estado).toBe('PARCIAL');
        expect(await prisma.journalEntry.count({ where: { referenceId: m.credito.id } })).toBe(0);
      } finally {
        await limpiar(m);
      }
    });

    it('la simulación se puede cancelar sin escribir y la confirmación es idempotente', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const cambios = {
          version: m.credito.version,
          correccionesCuotas: [
            { cuotaId: cuota.id, montoCapital: 80000, montoInteres: 10000 },
          ],
        };
        const simulacion = await editarPlanAdministrativo(
          prisma, m.credito.id, cambios, actorDe(m), calcular,
        );
        // "Cancelar" = nunca llamar a confirmar: nada cambió.
        const intacto = await prisma.prestamo.findUniqueOrThrow({ where: { id: m.credito.id } });
        expect(intacto.version).toBe(m.credito.version);
        expect(Number(intacto.monto)).toBe(Number(m.credito.monto));
        expect(await prisma.registroAuditoria.count({ where: { entidadId: m.credito.id } })).toBe(0);

        const confirmar = dtoConfirmacion(cambios, simulacion.huella,
          'Corrección verificada con el soporte.');
        await editarPlanAdministrativo(prisma, m.credito.id, cambios, actorDe(m), calcular,{ confirmar: confirmar, ledger: ledger(), generarNumero: generarNumero });
        // Reintento con la misma huella: la versión ya cambió → 409, sin duplicar.
        await expect(
          editarPlanAdministrativo(prisma, m.credito.id, cambios, actorDe(m), calcular,{ confirmar: confirmar, ledger: ledger(), generarNumero: generarNumero }),
        ).rejects.toMatchObject({ status: 409 });
        expect(await prisma.pago.count({ where: { prestamoId: m.credito.id } })).toBe(1);
        expect(await prisma.transaccion.count({ where: { referenciaId: m.credito.id } })).toBe(0);
      } finally {
        await limpiar(m);
      }
    });

    it('una modificación concurrente invalida la huella de la simulación', async () => {
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const cambios = {
          version: m.credito.version,
          correccionesCuotas: [
            { cuotaId: cuota.id, montoCapital: 80000, montoInteres: 10000 },
          ],
        };
        const simulacion = await editarPlanAdministrativo(
          prisma, m.credito.id, cambios, actorDe(m), calcular,
        );
        // Otro operador toca la cuota mientras tanto.
        await prisma.cuota.update({
          where: { id: cuota.id },
          data: { montoInteresMora: 777 },
        });
        await expect(
          editarPlanAdministrativo(prisma, m.credito.id, cambios, actorDe(m), calcular,{ confirmar: dtoConfirmacion(cambios, simulacion.huella,
              'Intento con simulación desactualizada.'), ledger: ledger(), generarNumero: generarNumero }),
        ).rejects.toMatchObject({ status: 409 });
        const cuota1 = (await cuotasDe(m.credito.id))[0];
        expect(Number(cuota1.monto)).toBe(105000);
      } finally {
        await limpiar(m);
      }
    });

    it('cartera histórica: corrige el abonado de una cuota sin pago real', async () => {
      const m = await montarCredito({
        historico: true,
        cuotas: [
          { capital: 90000, interes: 15000 },
          { capital: 100000, interes: 10000 },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2099-01-10', '2099-02-10', '2099-03-10'],
      });
      try {
        // La importación deja los acumulados coherentes; la siembra del
        // fixture no los calcula, así que se fijan a mano.
        await prisma.prestamo.update({
          where: { id: m.credito.id },
          data: { totalPagado: 0, capitalPagado: 0, interesPagado: 0 },
        });
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 90000, montoInteres: 15000, montoPagado: 30000 },
        ]);
        expect(simulacion.correccionesCuotas![0].despues).toMatchObject({
          montoPagado: 30000,
        });
        expect(simulacion.saldoPendiente).toBe(295000);
        await confirmarCorreccion(m, cambios, simulacion,
          'El cliente abonó $30.000 a la primera cuota, no la canceló.');
        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
        const cuota1 = despues.cuotas[0];
        expect(Number(cuota1.montoPagado)).toBe(30000);
        expect(cuota1.estado).toBe('PARCIAL');
        expect(Number(despues.saldoPendiente)).toBe(295000);
        // La cobertura histórica es interés primero, capital después.
        expect(Number(despues.totalPagado)).toBe(30000);
        expect(Number(despues.interesPagado)).toBe(15000);
        expect(Number(despues.capitalPagado)).toBe(15000);
      } finally {
        await limpiar(m);
      }
    });

    it.each([false, true, 'legacy'] as const)('concilia los seis recibos sin duplicar la cobertura importada (corrección previa: %s)', async (duplicado) => {
      const aplicado = [220000, 220000, 220000, 220000, 220000, 220000, 220000, 47000, 0, 0];
      const recibos = [220000, 220000, 267000, 400000, 260000, 220000, 0, 0, 0, 0];
      const m = await montarCredito({ tipo: 'ARTICULO', historico: true,
        cuotas: aplicado.map(pagado => ({ capital: 220000, interes: 0, pagado })) });
      try {
        if (duplicado === true) {
          await prisma.prestamo.update({ where: { id: m.credito.id }, data: { totalPagado: 1854000 } });
          const asiento = await ledger().registrarExcedenteCuota({ prestamoId:m.credito.id, capital:267000, interes:0, mora:0, createdBy:m.usuario.id });
          if (!asiento) throw new Error('No se registró el excedente de prueba.');
          await prisma.ajusteCuota.createMany({ data: [2,3,4].map(i=>({
            prestamoId:m.credito.id, cuotaOrigenId:m.credito.cuotas[i].id, monto:recibos[i]-aplicado[i],
            montoCapital:recibos[i]-aplicado[i], tratamiento:'SALDO_FAVOR', creadoPorId:m.usuario.id, journalEntryId:asiento.id,
          })) });
        } else if (duplicado === 'legacy') {
          await prisma.prestamo.update({where:{id:m.credito.id},data:{totalPagado:1854000}});
          await prisma.ajusteCuota.createMany({data:[
            {prestamoId:m.credito.id,monto:267000,montoCapital:267000,tratamiento:'SALDO_FAVOR',creadoPorId:m.usuario.id},
            {prestamoId:m.credito.id,cuotaOrigenId:m.credito.cuotas[2].id,cuotaDestinoId:m.credito.cuotas[6].id,
              monto:47000,montoCapital:47000,tratamiento:'CAPITAL',creadoPorId:m.usuario.id},
          ]});
        }
        const correcciones = m.credito.cuotas.slice(0,8).map((q,i)=>({
          cuotaId:q.id,montoCapital:220000,montoInteres:0,montoPagado:recibos[i],
        }));
        if (!duplicado) await expect(simularCorreccion(m,correcciones.slice(0,6))).rejects.toThrow(/no concilian/);
        if (duplicado==='legacy') await expect(simularCorreccion(m,correcciones.slice(0,6))).rejects.toThrow(/sin cuota de origen/);
        const { cambios, simulacion } = await simularCorreccion(m,correcciones);
        expect(simulacion).toMatchObject({ saldoPendiente:613000, recibosHistoricosConciliados:1587000 });
        await confirmarCorreccion(m,cambios,simulacion,'Los seis recibos históricos corresponden al mismo dinero ya aplicado.');
        const despues=await prisma.prestamo.findUniqueOrThrow({where:{id:m.credito.id}});
        expect(Number(despues.totalPagado)).toBe(1587000);
        expect(Number(despues.capitalPagado)).toBe(1587000);
        expect(Number(despues.saldoPendiente)).toBe(613000);
        const cuotas=await cuotasDe(m.credito.id);
        const ajustes=await prisma.ajusteCuota.findMany({where:{prestamoId:m.credito.id}});
        expect(ajustes.every(a=>a.tratamiento==='RECIBO_HISTORICO')).toBe(true);
        expect(cuotas.map(q=>Number(q.montoPagado)+ajustes.filter(a=>a.cuotaOrigenId===q.id).reduce((s,a)=>s+Number(a.monto),0)
          -ajustes.filter(a=>a.cuotaDestinoId===q.id).reduce((s,a)=>s+Number(a.monto),0))).toEqual(recibos);
        expect(cuotas.map(q=>Number(q.monto))).toEqual(Array(10).fill(220000));
        expect(cuotas[6].fechaPago).toBeNull();
        expect(await prisma.pago.count({where:{prestamoId:m.credito.id}})).toBe(0);
        expect(await prisma.transaccion.count({where:{creadoPorId:m.usuario.id}})).toBe(0);
        const asientos=await prisma.journalEntry.findMany({where:{createdBy:m.usuario.id},include:{lines:true}});
        expect(asientos).toHaveLength(duplicado===true?2:0);
        expect(asientos.flatMap(a=>a.lines).reduce((s,l)=>s+Number(l.debitAmount)-Number(l.creditAmount),0)).toBe(0);
        expect(asientos.flatMap(a=>a.lines).filter(l=>l.accountCode==='2.4').reduce((s,l)=>s+Number(l.debitAmount)-Number(l.creditAmount),0)).toBe(0);
        m.credito.version=despues.version;
        const reintento=await simularCorreccion(m,correcciones);
        await confirmarCorreccion(m,reintento.cambios,reintento.simulacion,'Reconciliación repetida sin nuevo dinero.');
        expect(Number((await prisma.prestamo.findUniqueOrThrow({where:{id:m.credito.id}})).totalPagado)).toBe(1587000);
        expect((await prisma.ajusteCuota.findMany({where:{prestamoId:m.credito.id},select:{id:true}})).map(a=>a.id).sort()).toEqual(ajustes.map(a=>a.id).sort());
      } finally { await limpiar(m); }
    });

    it('corrige el capital pendiente cuando los seis recibos verificados difieren de la cobertura histórica', async () => {
      const anterior=[54000,54000,31000,54500,54500,50000,17000,0,0,0,0,0];
      const recibos=[54000,54000,31000,100000,55000,50000,0,0,0,0,0,0];
      const m=await montarCredito({tipo:'ARTICULO',historico:true,cuotas:anterior.map(pagado=>({capital:54500,interes:0,pagado})),
        fechas:['2025-10-03','2025-10-17','2025-10-31','2025-11-14','2025-11-28','2025-12-12','2099-01-10','2099-01-24','2099-02-07','2099-02-21','2099-03-07','2099-03-21']});
      try {
        await prisma.prestamo.update({where:{id:m.credito.id},data:{cuotaInicial:100000,precioVentaArticulo:754000,totalPagado:361000,estado:'EN_MORA'}});
        await prisma.ajusteCuota.createMany({data:[
          {prestamoId:m.credito.id,cuotaOrigenId:m.credito.cuotas[3].id,monto:45500,montoCapital:45500,tratamiento:'SALDO_FAVOR',creadoPorId:m.usuario.id},
          {prestamoId:m.credito.id,cuotaOrigenId:m.credito.cuotas[4].id,monto:500,montoCapital:500,tratamiento:'SALDO_FAVOR',creadoPorId:m.usuario.id},
          {prestamoId:m.credito.id,monto:500,montoCapital:500,tratamiento:'CAPITAL',creadoPorId:m.usuario.id},
        ]});
        const correcciones=m.credito.cuotas.slice(0,7).map((q,i)=>({cuotaId:q.id,montoCapital:54500,montoInteres:0,montoPagado:recibos[i]}));
        await expect(simularCorreccion(m,correcciones.slice(0,6))).rejects.toThrow(/sin cuota de origen/);
        const {cambios,simulacion}=await simularCorreccion(m,correcciones);
        expect(simulacion).toMatchObject({saldoPendiente:310000,recibosHistoricosConciliados:344000,estadoPropuesto:'ACTIVO'});
        await confirmarCorreccion(m,cambios,simulacion,'Se verificaron los seis recibos históricos y no existe un séptimo recibo.');
        const despues=await prisma.prestamo.findUniqueOrThrow({where:{id:m.credito.id}});
        expect(Number(despues.totalPagado)+Number(despues.cuotaInicial)).toBe(444000);
        expect(Number(despues.capitalPagado)).toBe(344000);
        expect(Number(despues.saldoPendiente)).toBe(310000);
        expect(Number(despues.monto)).toBe(654000);
        expect(despues.estado).toBe('ACTIVO');
        const cuotas=await cuotasDe(m.credito.id);
        expect(cuotas.map(q=>Number(q.montoPagado))).toEqual([54500,54500,54500,54500,54500,54500,17000,0,0,0,0,0]);
        expect(cuotas.every(q=>Number(q.monto)===54500)).toBe(true);
        expect(cuotas[6].fechaPago).toBeNull();
        const ajustes=await prisma.ajusteCuota.findMany({where:{prestamoId:m.credito.id}});
        expect(cuotas.map(q=>Number(q.montoPagado)+ajustes.filter(a=>a.cuotaOrigenId===q.id).reduce((s,a)=>s+Number(a.monto),0)
          -ajustes.filter(a=>a.cuotaDestinoId===q.id).reduce((s,a)=>s+Number(a.monto),0))).toEqual(recibos);
        expect(await prisma.pago.count({where:{prestamoId:m.credito.id}})).toBe(0);
        expect(await prisma.transaccion.count({where:{creadoPorId:m.usuario.id}})).toBe(0);
        expect(await prisma.journalEntry.count({where:{referenceId:m.credito.id}})).toBe(0);
      } finally { await limpiar(m); }
    });

    it('cartera histórica: quitar el abonado reabre la cuota y devuelve el saldo', async () => {
      const m = await montarCredito({
        historico: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2099-01-10', '2099-02-10'],
      });
      try {
        await prisma.prestamo.update({
          where: { id: m.credito.id },
          data: { totalPagado: 50000, capitalPagado: 35000, interesPagado: 15000 },
        });
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 90000, montoInteres: 15000, montoPagado: 0 },
        ]);
        expect(simulacion.saldoPendiente).toBe(215000);
        await confirmarCorreccion(m, cambios, simulacion,
          'La cuota no tenía abono: quedó pendiente completa.');
        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
        const cuota1 = despues.cuotas[0];
        expect(Number(cuota1.montoPagado)).toBe(0);
        expect(cuota1.estado).toBe('PENDIENTE');
        expect(cuota1.fechaPago).toBeNull();
        expect(Number(despues.saldoPendiente)).toBe(215000);
        expect(Number(despues.totalPagado)).toBe(0);
        expect(Number(despues.capitalPagado)).toBe(0);
        expect(Number(despues.interesPagado)).toBe(0);
      } finally {
        await limpiar(m);
      }
    });

    /** Intento de corrección sin confirmación: para las pruebas de rechazo. */
    const intentoCorreccion = (
      m: Awaited<ReturnType<typeof montarCredito>>,
      correccion: CorreccionCuotaDto,
    ) => editarPlanAdministrativo(prisma, m.credito.id, {
      version: m.credito.version,
      correccionesCuotas: [correccion],
    }, actorDe(m), calcular, { confirmar: undefined, ledger: ledger(), generarNumero: undefined });

    it('el abonado corregido no se mezcla con pagos reales ni con créditos nuevos', async () => {
      // Crédito nacido en el sistema: el dinero tiene DetallePago detrás.
      const m = await montarCredito({
        conDesembolso: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2025-06-10', '2099-01-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        await expect(intentoCorreccion(m, {
          cuotaId: cuota.id, montoCapital: 90000, montoInteres: 15000, montoPagado: 40000,
        })).rejects.toThrow(/pagos reales/);
      } finally {
        await limpiar(m);
      }
    });

    it('el abonado corregido también aplica en una cuota con DetallePago', async () => {
      const m = await montarCredito({
        historico: true,
        conPago: true,
        cuotas: [
          { capital: 90000, interes: 15000, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2099-01-10', '2099-02-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const saldoAntes = Number(m.credito.saldoPendiente);
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 90000, montoInteres: 15000, montoPagado: 40000 },
        ]);
        await confirmarCorreccion(m, cambios, simulacion,
          'El abono real fue menor que el importado.');
        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: m.credito.id },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } }, pagos: { include: { detalles: true } } },
        });
        // La cuota reconoce los $40.000 corregidos y el préstamo mueve sus
        // totales; el DetallePago queda intacto como rastro del dinero.
        expect(Number(despues.cuotas[0].montoPagado)).toBe(40000);
        expect(Number(despues.saldoPendiente)).toBe(saldoAntes + 10000);
        expect(Number(despues.totalPagado)).toBe(40000);
        expect(despues.pagos).toHaveLength(1);
        expect(despues.pagos[0].detalles).toHaveLength(1);
      } finally {
        await limpiar(m);
      }
    });

    it('un abonado corregido por encima de la cuota queda como saldo a favor, sin exigir tratamiento', async () => {
      const m = await montarCredito({
        historico: true,
        cuotas: [
          { capital: 90000, interes: 15000 },
          { capital: 100000, interes: 10000 },
        ],
        fechas: ['2099-01-10', '2099-02-10'],
      });
      try {
        const cuota = m.credito.cuotas[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota.id, montoCapital: 90000, montoInteres: 15000, montoPagado: 150000 },
        ]);
        expect(simulacion.excedente!.total).toBe(45000);
        expect(simulacion.excedente!.remanentes).toEqual([
          expect.objectContaining({ numeroCuota: 1, monto: 45000 }),
        ]);
        await confirmarCorreccion(m, cambios, simulacion,
          'El abono real fue mayor que la cuota pactada.');
        const despues = await prisma.prestamo.findUniqueOrThrow({ where: { id: m.credito.id } });
        // Queda la cuota 2 íntegra; los $45.000 extra son saldo a favor,
        // no deuda.
        expect(Number(despues.saldoPendiente)).toBe(110000);
        expect(Number(despues.totalPagado)).toBe(150000);
      } finally {
        await limpiar(m);
      }
    });

    /*
     * Regresión (caso Diana Cuesta, cartera histórica): corregir la
     * obligación de UNA cuota no puede liberar ni regenerar las demás.
     * Antes, la regla `historiaAsumida` descartaba toda cuota posterior a
     * la última con rastro real —el abonado importado y la fecha de pago
     * no cuentan como rastro— y el plan se rehechía: montos, fechas y
     * abonos se movían en cascada aunque el usuario solo tocara una fila.
     */
    it('corregir una cuota de un histórico no mueve las demás ni borra su fecha de pago', async () => {
      const m = await montarCredito({
        tipo: 'ARTICULO',
        historico: true,
        cuotas: [
          { capital: 100000, interes: 0, pagado: 100000, estado: 'PAGADA' },
          { capital: 100000, interes: 0, pagado: 100000, estado: 'PAGADA' },
          { capital: 100000, interes: 0, pagado: 50000, estado: 'PARCIAL' },
          { capital: 100000, interes: 0 },
        ],
        fechas: ['2025-10-01', '2025-10-15', '2025-10-31', '2099-01-15'],
      });
      try {
        const antes = await cuotasDe(m.credito.id);
        const cuota1 = antes[0];
        const { cambios, simulacion } = await simularCorreccion(m, [
          { cuotaId: cuota1.id, montoCapital: 99500, montoInteres: 0 },
        ]);
        // El excedente de $500 queda como saldo a favor en la cuota de origen.
        expect(simulacion.excedente?.total).toBe(500);
        expect(simulacion.excedente?.remanentes).toEqual([
          expect.objectContaining({ numeroCuota: 1, monto: 500 }),
        ]);
        await confirmarCorreccion(m, cambios, simulacion,
          'La cuota 1 quedó en $99.500 según la tarjeta.');
        const despues = await cuotasDe(m.credito.id);
        expect(despues).toHaveLength(4);
        // Cuota 1 corregida en el lugar.
        expect(Number(despues[0].monto)).toBe(99500);
        expect(Number(despues[0].montoPagado)).toBe(99500);
        // Cuotas 2 y 4 intactas: mismos importes y mismas fechas.
        for (const i of [1, 3]) {
          expect(Number(despues[i].monto)).toBe(Number(antes[i].monto));
          expect(Number(despues[i].montoPagado)).toBe(Number(antes[i].montoPagado));
          expect(despues[i].fechaVencimiento.getTime())
            .toBe(antes[i].fechaVencimiento.getTime());
          expect(despues[i].fechaPago?.getTime() ?? null)
            .toBe(antes[i].fechaPago?.getTime() ?? null);
        }
        // La cuota 3 no recibe el excedente: conserva su obligación y abono.
        expect(Number(despues[2].monto)).toBe(100000);
        expect(Number(despues[2].montoPagado)).toBe(50000);
        expect(despues[2].estado).toBe('PARCIAL');
        expect(despues[2].fechaVencimiento.getTime())
          .toBe(antes[2].fechaVencimiento.getTime());
      } finally {
        await limpiar(m);
      }
    });
  });
