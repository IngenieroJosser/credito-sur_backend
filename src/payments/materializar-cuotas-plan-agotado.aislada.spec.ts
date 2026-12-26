import { randomUUID } from 'node:crypto';
import { EstadoPrestamo, RolUsuario, MetodoPago } from '@prisma/client';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { comoDependencia, dependenciaSinUsar } from '../common/testing/dobles';
import { AuditService } from '../audit/audit.service';
import { AccountingService } from '../accounting/accounting.service';
import { LedgerService } from '../accounting/ledger.service';
import { MoraService } from '../loans/mora.service';
import * as mora from '../loans/mora.service';
import { LoansService } from '../loans/loans.service';
import { editarPlanAdministrativo } from '../loans/editar-plan-administrativo';
import { RoutesService } from '../routes/routes.service';
import { RoutesController } from '../routes/routes.controller';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { getBogotaDayKey } from '../utils/date-utils';
import { PaymentsService } from './payments.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { materializarCuotasDePrestamoEnTx } from './materializar-cuotas-plan-agotado';

describeConBaseAislada(
  'Recuperación de un plan agotado',
  'concurrencia de cuotas',
  (db) => {
    const fecha = (dias: number) => new Date(Date.now() + dias * 86400000);
    async function escenario(
      estado: EstadoPrestamo,
      ultima = -14,
      saldo = 680000,
    ) {
      const clave = randomUUID().slice(0, 8);
      const crearActor = async (rol: RolUsuario) => db.usuario.create({
        data: {
          correo: clave + rol + '@example.invalid',
          nombres: 'Prueba',
          apellidos: 'Ruta',
          rol,
          hashContrasena: 'sin-acceso',
        },
        select: { id: true, rol: true },
      });
      const usuario = await crearActor(RolUsuario.COBRADOR);
      const actor = usuario;
      const admin = await crearActor(RolUsuario.ADMIN);
      const supervisor = await crearActor(RolUsuario.SUPERVISOR);
      const actores = [usuario, admin, supervisor];
      const ruta = await db.ruta.create({
        data: {
          codigo: clave,
          nombre: 'Ruta sintética',
          zona: 'Prueba',
          cobradorId: usuario.id,
          supervisorId: supervisor.id,
        },
      });
      const cliente = await db.cliente.create({
        data: {
          codigo: clave,
          dni: clave,
          nombres: 'Cliente',
          apellidos: 'Prueba',
          telefono: '3000000000',
          creadoPorId: usuario.id,
          estadoAprobacion: 'APROBADO',
        },
      });
      await db.asignacionRuta.create({
        data: {
          clienteId: cliente.id,
          rutaId: ruta.id,
          cobradorId: usuario.id,
        },
      });
      const caja = await db.caja.create({
        data: {
          codigo: clave,
          nombre: 'Caja sintética',
          tipo: 'RUTA',
          rutaId: ruta.id,
          responsableId: usuario.id,
        },
      });
      const p = await db.prestamo.create({
        data: {
          numeroPrestamo: 'QA-' + clave,
          clienteId: cliente.id,
          rutaId: ruta.id,
          creadoPorId: usuario.id,
          tipoPrestamo: 'ARTICULO',
          estado,
          estadoAprobacion: 'APROBADO',
          monto: 1020000 + saldo,
          precioVentaArticulo: 1020000 + saldo,
          capitalPagado: 1020000,
          totalPagado: 1020000,
          saldoPendiente: saldo,
          tasaInteres: 0,
          tasaInteresMora: 0,
          plazoMeses: 5,
          frecuenciaPago: 'QUINCENAL',
          cantidadCuotas: 6,
          fechaInicio: fecha(ultima - 84),
          fechaFin: fecha(ultima),
          cargaHistoricaEn: fecha(-1),
          cuotas: {
            create: Array.from({ length: 6 }, (_, i) => ({
              numeroCuota: i + 1,
              fechaVencimiento: fecha(ultima + (i - 5) * 14),
              estado: 'PAGADA',
              monto: 170000,
              montoCapital: 170000,
              montoInteres: 0,
              montoPagado: 170000,
            })),
          },
        },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });
      const audit = new AuditService(db);
      const rutas = new RoutesService(
        db,
        audit,
        dependenciaSinUsar(),
        dependenciaSinUsar(),
      );
      const ledger = new LedgerService(db);
      const avisos = {
        broadcastPagosActualizados: jest.fn(),
        broadcastPrestamosActualizados: jest.fn(),
        broadcastRutasActualizadas: jest.fn(),
        broadcastDashboardsActualizados: jest.fn(),
      };
      const pagos = new PaymentsService(
        db,
        dependenciaSinUsar(),
        audit,
        comoDependencia<NotificacionesGateway>(avisos),
        dependenciaSinUsar(),
        ledger,
        new MoraService(
          db,
          dependenciaSinUsar(),
          dependenciaSinUsar(),
          dependenciaSinUsar(),
          dependenciaSinUsar(),
        ),
        new AccountingService(
          db,
          dependenciaSinUsar(),
          dependenciaSinUsar(),
          ledger,
        ),
      );
      const leer = () =>
        db.prestamo.findUniqueOrThrow({
          where: { id: p.id },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
      const materializar = () =>
        db.$transaction((tx) => materializarCuotasDePrestamoEnTx(tx, p.id), {
          timeout: 15000,
        });
      const visitar = async (dia: Date) =>
        (
          await rutas.getDailyVisits(ruta.id, getBogotaDayKey(dia), actor)
        ).obligaciones.filter((o) => o.prestamoId === p.id);
      const cobrar = (llave: string, montoTotal = 170000) =>
        pagos.create(
          {
            prestamoId: p.id,
            cobradorId: usuario.id,
            clienteId: cliente.id,
            rutaId: ruta.id,
            tipoRegistro: 'ABONO',
            metodoPago: MetodoPago.EFECTIVO,
            montoTotal,
            idempotencyKey: llave,
          },
          undefined,
          actor,
        );
      const limpiar = async () => {
        const where = { prestamoId: p.id };
        await db.$transaction([
          db.registroAuditoria.deleteMany({
            where: { OR: [{ entidadId: p.id }, { usuarioId: usuario.id }] },
          }),
          db.registroVisita.deleteMany({ where }),
          db.detallePago.deleteMany({ where: { pago: where } }),
          db.pago.deleteMany({ where }),
          db.journalLine.deleteMany({
            where: { journalEntry: { createdBy: usuario.id } },
          }),
          db.journalEntry.deleteMany({ where: { createdBy: usuario.id } }),
          db.transaccion.deleteMany({ where: { cajaId: caja.id } }),
          db.cuota.deleteMany({ where }),
          db.prestamo.delete({ where: { id: p.id } }),
          db.asignacionRuta.deleteMany({ where: { rutaId: ruta.id } }),
          db.caja.delete({ where: { id: caja.id } }),
          db.ruta.delete({ where: { id: ruta.id } }),
          db.cliente.delete({ where: { id: cliente.id } }),
          db.usuario.deleteMany({ where: { id: { in: actores.map(a => a.id) } } }),
        ]);
      };
      return {
        p,
        ruta,
        rutas,
        actor,
        actores,
        avisos,
        crearActor,
        admin,
        caja,
        leer,
        materializar,
        visitar,
        cobrar,
        limpiar,
        ledger,
      };
    }

    it('la cuota recuperada aparece en ambas consultas de ruta solo para los roles autorizados', async () => {
      const s = await escenario(EstadoPrestamo.PAGADO);
      try {
        await s.materializar();
        const controller = new RoutesController(s.rutas);
        const guard = new RolesGuard(new Reflector());
        const fechaCobro = getBogotaDayKey((await s.leer()).cuotas[6].fechaVencimiento);
        const diaAnterior = getBogotaDayKey(fecha(-1));
        const rolesPermitidos: RolUsuario[] = [
          'COBRADOR', 'SUPERVISOR', 'COORDINADOR', 'ADMIN', 'SUPER_ADMINISTRADOR',
        ];
        for (const rol of Object.values(RolUsuario)) {
          let user = s.actores.find(a => a.rol === rol);
          if (!user) {
            user = await s.crearActor(rol);
            s.actores.push(user);
          }
          const req = { user };
          for (const handler of [controller.getDailyVisits, controller.getDailyVisitsBatch]) {
            const contexto = new ExecutionContextHost([req], RoutesController, handler);
            expect(guard.canActivate(contexto)).toBe(rolesPermitidos.includes(rol));
          }
          if (!rolesPermitidos.includes(rol)) continue;
          const individual = await controller.getDailyVisits(s.ruta.id, fechaCobro, req);
          const lote = await controller.getDailyVisitsBatch({ rutaIds: [s.ruta.id], fecha: fechaCobro }, req);
          expect(lote[s.ruta.id]).toEqual(individual);
          expect(individual.obligaciones.filter(o => o.prestamoId === s.p.id)).toMatchObject([
            { cuotaObjetivo: { numeroCuota: 7 }, prestamo: { tipoPrestamo: 'ARTICULO' } },
          ]);
          expect((await controller.getDailyVisits(s.ruta.id, diaAnterior, req)).obligaciones).toHaveLength(0);
        }
        for (const rol of [RolUsuario.COBRADOR, RolUsuario.SUPERVISOR]) {
          const req = { user: { id: randomUUID(), rol } };
          await expect(controller.getDailyVisits(s.ruta.id, fechaCobro, req)).rejects.toMatchObject({ status: 403 });
          expect(await controller.getDailyVisitsBatch({ rutaIds: [s.ruta.id], fecha: fechaCobro }, req)).toEqual({});
        }
      } finally {
        await s.limpiar();
      }
    });

    it.each([
      EstadoPrestamo.ACTIVO,
      EstadoPrestamo.EN_MORA,
      EstadoPrestamo.PAGADO,
    ])(
      '6/6 en %s: 16 procesos simultáneos crean un solo calendario',
      async (estado) => {
        const s = await escenario(estado, -14, 680001);
        try {
          const lotes = await Promise.all(
            Array.from({ length: 16 }, () => s.materializar()),
          );
          expect(lotes.reduce((n, r) => n + r.cuotasCreadas, 0)).toBe(5);
          const p = await s.leer();
          expect(p.cuotas.map((q) => q.numeroCuota)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
          ]);
          expect(p.cuotas.slice(6).map((q) => Number(q.monto))).toEqual([
            170000, 170000, 170000, 170000, 1,
          ]);
          expect(
            p.cuotas.slice(6).every((q) => Number(q.montoPagado) === 0),
          ).toBe(true);
          expect(p.cantidadCuotas).toBe(11);
          expect(Number(p.saldoPendiente)).toBe(680001);
          expect(Number(p.totalPagado)).toBe(1020000);
          expect(await s.visitar(fecha(-1))).toHaveLength(0);
          const hoy = await s.visitar(fecha(0));
          expect(hoy).toHaveLength(1);
          expect(hoy[0].cuotaObjetivo).toMatchObject({
            numeroCuota: 7,
            saldoExigibleEnFechaOperativa: 170000,
          });
          expect(
            await db.registroAuditoria.count({
              where: {
                entidadId: p.id,
                accion: 'MATERIALIZAR_CUOTAS_SALDO_DESCUBIERTO',
              },
            }),
          ).toBe(1);
          expect(await db.pago.count({ where: { prestamoId: p.id } })).toBe(0);
          expect((await s.materializar()).cuotasCreadas).toBe(0);
        } finally {
          await s.limpiar();
        }
      },
      60000,
    );

    it('permite corregir el abono histórico de una cuota con cobro real sin tocar recibo ni caja', async () => {
      const s = await escenario(EstadoPrestamo.ACTIVO);
      try {
        await s.materializar();
        await s.cobrar(randomUUID(), 50000);
        const servicio = new LoansService(
          db, dependenciaSinUsar(), new AuditService(db), dependenciaSinUsar(),
          comoDependencia<NotificacionesGateway>(s.avisos), dependenciaSinUsar(), s.ledger,
        );
        const antes = await s.leer();
        const cuota = antes.cuotas[6];
        const recibos = () => db.pago.findMany({ where: { prestamoId: s.p.id }, include: { detalles: true } });
        const recibo = await recibos();
        expect(recibo).toHaveLength(1);
        expect(Number(cuota.montoPagado)).toBe(50000);
        const datos = (montoPagado: number) => ({
          version: antes.version,
          correccionesCuotas: [{ cuotaId: cuota.id, montoCapital: 170000, montoInteres: 0, montoPagado }],
          fechasCuotas: [{ cuotaId: cuota.id, nuevaFechaVencimiento: getBogotaDayKey(fecha(3)) }],
        });
        await expect(servicio.editarPlanAdministrativo(s.p.id, datos(49000), s.admin)).rejects.toThrow(/recibos vigentes/);
        expect(await s.leer()).toEqual(antes);
        const sim = await servicio.editarPlanAdministrativo(s.p.id, datos(80000), s.admin);
        expect(sim.saldoPendiente).toBe(600000);
        const confirmar = {
          ...datos(80000), huella: sim.huella, motivo: 'La tarjeta acredita un abono previo',
          tipoCambio: 'CORRECCION' as const, autorizaAjusteCartera: true,
        };
        await servicio.editarPlanAdministrativo(s.p.id, confirmar, s.admin, confirmar);
        const despues = await s.leer();
        expect(Number(despues.cuotas[6].montoPagado)).toBe(80000);
        expect(Number(despues.totalPagado)).toBe(Number(antes.totalPagado) + 30000);
        expect(Number(despues.saldoPendiente)).toBe(600000);
        expect(despues.cuotas[6].fechaPago).toEqual(cuota.fechaPago);
        expect(await recibos()).toEqual(recibo);
        expect(Number((await db.caja.findUniqueOrThrow({ where: { id: s.caja.id } })).saldoActual)).toBe(50000);
        expect(await db.transaccion.count({ where: { cajaId: s.caja.id } })).toBe(1);
        expect(await db.journalEntry.count({ where: { createdBy: s.actor.id } })).toBe(1);
      } finally {
        await s.limpiar();
      }
    }, 60000);

    it('corrige fechas e importes de cuotas no consecutivas o revierte todo el lote', async () => {
      const s = await escenario(EstadoPrestamo.ACTIVO);
      try {
        await s.materializar();
        const antes = await s.leer();
        const servicio = new LoansService(
          db, dependenciaSinUsar(), new AuditService(db), dependenciaSinUsar(),
          comoDependencia<NotificacionesGateway>(s.avisos), dependenciaSinUsar(), s.ledger,
        );
        const cambios = {
          version: antes.version,
          correccionesCuotas: [{ cuotaId: antes.cuotas[0].id, montoCapital: 170000, montoInteres: 0, montoPagado: 160000 }],
          fechasCuotas: [
            { cuotaId: antes.cuotas[0].id, nuevaFechaPago: getBogotaDayKey(fecha(-80)) },
            { cuotaId: antes.cuotas[9].id, nuevaFechaVencimiento: getBogotaDayKey(fecha(60)) },
          ],
        };
        const sim = await servicio.editarPlanAdministrativo(s.p.id, cambios, s.admin);
        const confirmar = {
          ...cambios, huella: sim.huella, motivo: 'Corrección de la tarjeta física',
          tipoCambio: 'CORRECCION' as const, autorizaAjusteCartera: true,
        };
        const guardar = (datos: typeof confirmar) => servicio.editarPlanAdministrativo(s.p.id, datos, s.admin, datos);
        const auditoria = () => db.registroAuditoria.count({ where: { entidadId: s.p.id } });
        const inicial = await auditoria();
        await expect(guardar({ ...confirmar, fechasCuotas: [
          cambios.fechasCuotas[0], { cuotaId: antes.cuotas[9].id, nuevaFechaVencimiento: getBogotaDayKey(fecha(61)) },
        ] })).rejects.toMatchObject({ status: 409 });
        const recalcular = mora.recalcularResumenMoraCliente;
        const fallo = jest.spyOn(mora, 'recalcularResumenMoraCliente')
          .mockImplementationOnce(recalcular)
          .mockRejectedValueOnce(new Error('Fallo después de escribir las fechas'));
        try {
          await expect(guardar(confirmar)).rejects.toThrow('Fallo después de escribir las fechas');
        } finally {
          fallo.mockRestore();
        }
        expect(await s.leer()).toEqual(antes);
        expect(await auditoria()).toBe(inicial);
        await guardar(confirmar);
        const luego = await s.leer();
        expect(Number(luego.cuotas[0].montoPagado)).toBe(160000);
        expect(getBogotaDayKey(luego.cuotas[0].fechaPago!)).toBe(cambios.fechasCuotas[0].nuevaFechaPago);
        expect(getBogotaDayKey(luego.fechaFin!)).toBe(cambios.fechasCuotas[1].nuevaFechaVencimiento);
        expect(Number(luego.saldoPendiente)).toBe(690000);
        expect(await auditoria()).toBeGreaterThan(inicial);
        await expect(guardar(confirmar)).rejects.toMatchObject({ status: 409 });
        expect(await s.leer()).toEqual(luego);
      } finally {
        await s.limpiar();
      }
    }, 60000);

    it('si una edición queda desactualizada por el barrido no sobrescribe el calendario', async () => {
      const s = await escenario(EstadoPrestamo.ACTIVO);
      try {
        const cambios = {
          version: s.p.version,
          correccionesCuotas: [
            {
              cuotaId: s.p.cuotas[0].id,
              montoCapital: 170000,
              montoInteres: 0,
            },
          ],
        };
        const calcular = () => ({
          monto: 1700000,
          interesTotal: 0,
          cantidad: 6,
          plazoInteresMeses: null,
          cuotas: [],
        });
        const sim = await editarPlanAdministrativo(
          db,
          s.p.id,
          cambios,
          s.admin,
          calcular,
          { ledger: s.ledger },
        );
        expect(sim.cuotas).toHaveLength(10);
        await s.materializar();
        await expect(
          editarPlanAdministrativo(db, s.p.id, cambios, s.admin, calcular, {
            ledger: s.ledger,
            confirmar: {
              ...cambios,
              huella: sim.huella,
              autorizaAjusteCartera: true,
              tipoCambio: 'CORRECCION',
              motivo: 'Revisión del calendario histórico',
            },
          }),
        ).rejects.toThrow();
        expect((await s.leer()).cuotas).toHaveLength(10);
      } finally {
        await s.limpiar();
      }
    }, 60000);

    it('un cobro y dos barridos en paralelo no crean deuda ni cobran dos veces', async () => {
      const s = await escenario(EstadoPrestamo.ACTIVO, -28);
      try {
        const llave = randomUUID();
        await Promise.all([
          s.cobrar(llave),
          s.materializar(),
          s.materializar(),
        ]);
        await s.cobrar(llave);
        const p = await s.leer();
        expect(p.cuotas).toHaveLength(10);
        expect(p.cuotas.slice(6).map((q) => Number(q.monto))).toEqual([
          170000, 170000, 170000, 170000,
        ]);
        expect(Number(p.saldoPendiente)).toBe(510000);
        expect(await db.pago.count({ where: { prestamoId: p.id } })).toBe(1);
        expect(s.avisos.broadcastRutasActualizadas).toHaveBeenCalledTimes(1);
        expect(
          await db.transaccion.count({ where: { cajaId: s.caja.id } }),
        ).toBe(1);
        expect(
          Number(
            (await db.caja.findUniqueOrThrow({ where: { id: s.caja.id } }))
              .saldoActual,
          ),
        ).toBe(170000);
        expect(
          await db.journalEntry.count({ where: { createdBy: s.actor.id } }),
        ).toBe(1);
      } finally {
        await s.limpiar();
      }
    }, 60000);

    it('revierte todo el calendario si falla la transacción después de crear las cuotas', async () => {
      const s = await escenario(EstadoPrestamo.PAGADO);
      try {
        await expect(
          db.$transaction(async (tx) => {
            await materializarCuotasDePrestamoEnTx(tx, s.p.id);
            throw new Error('Fallo simulado');
          }),
        ).rejects.toThrow('Fallo simulado');
        expect((await s.leer()).cuotas).toHaveLength(6);
        expect((await s.leer()).estado).toBe('PAGADO');
        expect(
          await db.registroAuditoria.count({ where: { entidadId: s.p.id } }),
        ).toBe(0);
      } finally {
        await s.limpiar();
      }
    }, 60000);
  },
);
