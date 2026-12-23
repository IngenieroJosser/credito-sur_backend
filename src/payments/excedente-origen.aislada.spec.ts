import { randomUUID } from 'node:crypto';
import { RolUsuario, MetodoPago } from '@prisma/client';
import { LedgerService } from '../accounting/ledger.service';
import { AccountingService } from '../accounting/accounting.service';
import { AuditService } from '../audit/audit.service';
import { MoraService } from '../loans/mora.service';
import { LoansService } from '../loans/loans.service';
import { RoutesService } from '../routes/routes.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { StorageService } from '../upload/storage.service';
import { comoDependencia, dependenciaSinUsar } from '../common/testing/dobles';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { getBogotaDayKey } from '../utils/date-utils';
import { PaymentsService } from './payments.service';

describeConBaseAislada('Excedentes recibidos en la cuota origen', 'excedentes', db => {
  it.each([
    { valor: 260000, primero: 267000, transferencia: false },
    { valor: 200000, primero: 400000, transferencia: true },
  ])('concilia ruta, plan, caja y reversión ($valor, $primero, transferencia=$transferencia)', async ({ valor, primero, transferencia }) => {
    const clave = randomUUID().slice(0, 8);
    const hoy = new Date();
    const fecha = getBogotaDayKey(hoy);
    const usuario = await db.usuario.create({ data: { correo: `ex-${clave}@example.invalid`, nombres: 'Cobrador', apellidos: 'QA', rol: 'COBRADOR', hashContrasena: 'sin-acceso' } });
    const admin = await db.usuario.create({ data: { correo: `ex-admin-${clave}@example.invalid`, nombres: 'Admin', apellidos: 'QA', rol: 'SUPER_ADMINISTRADOR', hashContrasena: 'sin-acceso' } });
    const actor = { id: usuario.id, rol: RolUsuario.COBRADOR };
    const actorAdmin = { id: admin.id, rol: RolUsuario.SUPER_ADMINISTRADOR };
    const ruta = await db.ruta.create({ data: { codigo: `EX-${clave}`, nombre: 'Ruta QA Excedentes', zona: 'Prueba', cobradorId: usuario.id } });
    const caja = await db.caja.create({ data: { codigo: `EX-${clave}`, nombre: 'Caja QA Excedentes', tipo: 'RUTA', rutaId: ruta.id, responsableId: usuario.id } });
    const cliente = await db.cliente.create({ data: { codigo: clave, dni: clave, nombres: 'Cliente', apellidos: 'QA Excedentes', telefono: '3000000000', creadoPorId: admin.id, estadoAprobacion: 'APROBADO' } });
    await db.asignacionRuta.create({ data: { rutaId: ruta.id, clienteId: cliente.id, cobradorId: usuario.id } });
    const prestamo = await db.prestamo.create({ data: {
      numeroPrestamo: `EX-${clave}`, clienteId: cliente.id, rutaId: ruta.id, creadoPorId: admin.id, tipoPrestamo: 'EFECTIVO',
      estado: 'ACTIVO', estadoAprobacion: 'APROBADO', monto: (valor - 10000) * 3, interesTotal: 30000, saldoPendiente: valor * 3, tasaInteres: 5, tasaInteresMora: 0, plazoMeses: 1, frecuenciaPago: 'DIARIO', cantidadCuotas: 3,
      fechaInicio: new Date(hoy.getTime() - 86400000 * 5), fechaFin: new Date(hoy.getTime() + 86400000 * 2),
      cuotas: { create: [0,1,2].map(i => ({ numeroCuota: i+1, fechaVencimiento: new Date(hoy.getTime()+i*86400000), monto: valor, montoCapital: valor-10000, montoInteres: 10000 })) },
    }, include: { cuotas: { orderBy: { numeroCuota: 'asc' } } } });
    const ledger = new LedgerService(db);
    const audit = new AuditService(db);
    const gateway = { broadcastPagosActualizados: jest.fn(), broadcastPrestamosActualizados: jest.fn(), broadcastRutasActualizadas: jest.fn(), broadcastDashboardsActualizados: jest.fn(), broadcastAprobacionesActualizadas: jest.fn() };
    const notifications = { notifyApprovers: jest.fn(), create: jest.fn(), notifyUser: jest.fn(), notifyRoles: jest.fn(), createDeduped: jest.fn() };
    const servicio = new PaymentsService(db, comoDependencia<NotificacionesService>(notifications), audit, comoDependencia<NotificacionesGateway>(gateway),
      comoDependencia<StorageService>({ subirArchivo: jest.fn().mockResolvedValue({ formato: 'png', publicId: 'qa-local', url: null, tamanoBytes: 1 }) }),
      ledger, new MoraService(db, dependenciaSinUsar(), dependenciaSinUsar(), dependenciaSinUsar(), dependenciaSinUsar()),
      new AccountingService(db, dependenciaSinUsar(), dependenciaSinUsar(), ledger));
    const rutas = new RoutesService(db, audit, comoDependencia<NotificacionesGateway>(gateway), comoDependencia<NotificacionesService>(notifications));
    const loans = new LoansService(db, dependenciaSinUsar(), audit, dependenciaSinUsar(), dependenciaSinUsar(), dependenciaSinUsar(), ledger);
    const q = prestamo.cuotas;
    const get = () => db.prestamo.findUniqueOrThrow({ where: { id: prestamo.id }, include: { cuotas: { orderBy: { numeroCuota: 'asc' } } } });
    const visitar = () => rutas.getDailyVisits(ruta.id, fecha, actor);
    const saldoCaja = async () => Number((await db.caja.findUniqueOrThrow({ where: { id: caja.id } })).saldoActual);
    const cobrar = (i: number, montoTotal: number, tipoRegistro: 'PAGO' | 'ABONO', metodoPago: MetodoPago = MetodoPago.EFECTIVO, llave = randomUUID()) => servicio.create({
      clienteId: cliente.id, prestamoId: prestamo.id, rutaId: ruta.id, cobradorId: usuario.id, montoTotal, tipoRegistro,
      cuotaId: q[i].id, cuotaNumeroEsperada: i+1, metodoPago, fechaPago: hoy.toISOString(), idempotencyKey: llave,
    }, metodoPago === MetodoPago.TRANSFERENCIA ? { originalname: 'prueba.png', mimetype: 'image/png' } as Express.Multer.File : undefined, actor);
    expect((await visitar()).resumen.recaudo).toBe(0);
    const llave = randomUUID();
    const primeroRes = await cobrar(0, primero, 'ABONO', transferencia ? MetodoPago.TRANSFERENCIA : MetodoPago.EFECTIVO, llave);
    if (transferencia) {
      expect((await get()).totalPagado.toNumber()).toBe(0);
      expect((await visitar()).resumen.recaudo).toBe(0);
      const solicitud = await db.aprobacion.findFirstOrThrow({ where: { referenciaId: prestamo.id, tipoAprobacion: 'PAGO_TRANSFERENCIA' } });
      const aprobaciones = new ApprovalsService(db, comoDependencia<NotificacionesService>(notifications), comoDependencia<NotificacionesGateway>(gateway), ledger);
      await aprobaciones.approveItem(solicitud.id, 'PAGO_TRANSFERENCIA', admin.id, 'QA', undefined, admin.rol);
    } else {
      await cobrar(0, primero, 'ABONO', MetodoPago.EFECTIVO, llave);
      expect(await saldoCaja()).toBe(primero);
    }
    expect(primeroRes).toBeTruthy();
    const pago = await db.pago.findFirstOrThrow({ where: { prestamoId: prestamo.id }, include: { detalles: true } });
    expect(pago.detalles).toHaveLength(1);
    expect(Number(pago.detalles[0].montoExcedente)).toBe(primero-valor);
    expect(Number(pago.detalles[0].monto)).toBe(valor);
    const abierto = await get();
    expect(Number(abierto.saldoPendiente)).toBe(valor*3-primero);
    expect(abierto.cuotas.map(c => Number(c.montoPagado))).toEqual([valor,0,0]);
    expect(abierto.cuotas.map(c => Number(c.monto))).toEqual([valor,valor,valor]);
    expect((await visitar()).resumen.recaudo).toBe(primero);
    expect(await loans.getLoanById(prestamo.id)).toMatchObject({ saldoFavorCliente: primero-valor });
    const asiento = await db.journalEntry.findFirstOrThrow({ where: { referenceId: pago.id, referenceType: 'PAGO' }, include: { lines: true } });
    expect(asiento.lines.reduce((s,l)=>s+Number(l.debitAmount),0)).toBe(primero);
    expect(asiento.lines.reduce((s,l)=>s+Number(l.creditAmount),0)).toBe(primero);
    expect(Number(asiento.lines.find(l=>l.accountCode==='2.4')?.creditAmount)).toBe(primero-valor);
    await cobrar(1, valor, 'PAGO');
    const ultimo = valor*3-primero-valor;
    if (ultimo>0) await cobrar(2, ultimo, 'PAGO');
    const cerrado = await get();
    expect(cerrado.estado).toBe('PAGADO');
    expect(Number(cerrado.saldoPendiente)).toBe(0);
    expect(Number(cerrado.excedenteLiquidado)).toBe(primero-valor);
    expect(cerrado.cuotas.every(c=>c.estado==='PAGADA')).toBe(true);
    expect(Number(cerrado.capitalPagado)+Number(cerrado.interesPagado)).toBe(valor*3);
    await servicio.revertPaymentForRepair({ pagoId: pago.id, confirmPagoId: pago.id, actor: actorAdmin, motivo: 'Prueba de reversión de excedente' });
    const reabierto = await get();
    expect(Number(reabierto.saldoPendiente)).toBe(primero);
    expect(Number(reabierto.totalPagado)).toBe(valor*3-primero);
    expect(Number(reabierto.excedenteLiquidado)).toBe(0);
    expect(await db.detallePago.count({ where: { pagoId: pago.id } })).toBe(1);
    expect(await db.reversionPago.count({ where: { pagoId: pago.id } })).toBe(1);
    expect((await visitar()).resumen.recaudo).toBe(valor*3-primero);
    // Reintentar la reversión es idempotente: devuelve el mismo resultado sin
    // lanzar ni crear una segunda reversión ni volver a mover el saldo.
    const reintento = await servicio.revertPaymentForRepair({ pagoId: pago.id, confirmPagoId: pago.id, actor: actorAdmin, motivo: 'Reintento de reversión' });
    expect(reintento.pagoId).toBe(pago.id);
    expect(await db.reversionPago.count({ where: { pagoId: pago.id } })).toBe(1);
    expect(Number((await get()).saldoPendiente)).toBe(primero);
  }, 60000);
});

