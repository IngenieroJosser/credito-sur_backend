import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RolUsuario } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { corregirArticuloHistorico } from './correccion-articulo-historico';

const urlPruebas = process.env.CREDISUR_IMPORTACION_TEST_URL;

(urlPruebas ? describe : describe.skip)('Corrección desde el expediente con PostgreSQL aislado', () => {
  let prisma: PrismaService;
  const anterior = process.env.DATABASE_URL;

  beforeAll(async () => {
    const url = new URL(urlPruebas!);
    if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
        !url.port || url.port === '5432' || url.pathname !== '/fase3_pruebas') {
      throw new Error('La prueba de corrección requiere la base aislada fase3_pruebas.');
    }
    process.env.DATABASE_URL = url.href;
    prisma = new PrismaService(new EventEmitter2());
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    if (anterior === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = anterior;
  });

  it('conserva un abono real, registra el motivo y exige simular nuevamente tras cambios', async () => {
    const clave = randomUUID().slice(0, 12);
    const fechaCarga = new Date('2025-04-14T14:00:00.000Z');
    const fechaAbono = new Date('2025-04-16T14:00:00.000Z');
    const vencimientos = ['2025-05-11', '2025-05-18'].map(d => new Date(d + 'T15:00:00.000Z'));
    const usuario = await prisma.usuario.create({ data: {
      correo: `correccion-${clave}@example.invalid`, nombres: 'Admin', apellidos: 'Prueba',
      rol: 'ADMIN', hashContrasena: 'sin-acceso',
    } });
    try {
      const titular = await prisma.cliente.create({ data: {
        dni: clave, codigo: clave, nombres: 'Titular', apellidos: 'Prueba', telefono: '3000000000',
        creadoPorId: usuario.id,
      } });
      const credito = await prisma.prestamo.create({ data: {
        numeroPrestamo: `CORR-${clave}`, clienteId: titular.id, creadoPorId: usuario.id,
        tipoPrestamo: 'ARTICULO', monto: 220000, cuotaInicial: 50000, precioVentaArticulo: 270000,
        capitalPagado: 50000, totalPagado: 50000, saldoPendiente: 170000,
        interesTotal: 0, tasaInteres: 0, tasaInteresMora: 0, plazoMeses: 1,
        frecuenciaPago: 'SEMANAL', cantidadCuotas: 2,
        fechaInicio: fechaCarga, fechaPrimerCobro: vencimientos[0], fechaFin: vencimientos[1],
        cargaHistoricaEn: fechaCarga, estado: 'EN_MORA', estadoAprobacion: 'APROBADO',
        cuotas: { create: vencimientos.map((fechaVencimiento, i) => ({
          numeroCuota: i + 1, fechaVencimiento, monto: 110000, montoCapital: 110000,
          montoInteres: 0, montoPagado: i === 0 ? 50000 : 0, estado: i === 0 ? 'PARCIAL' : 'VENCIDA',
        })) },
      }, include: { cuotas: { orderBy: { numeroCuota: 'asc' } } } });
      const pago = await prisma.pago.create({
        data: {
          numeroPago: `CORR-${clave}`, clienteId: titular.id, prestamoId: credito.id, cobradorId: usuario.id,
          montoTotal: 20000, metodoPago: 'EFECTIVO', tipoRegistro: 'ABONO', fechaPago: fechaAbono,
          detalles: { create: { cuotaId: credito.cuotas[0].id, monto: 20000, montoCapital: 20000,
            montoInteres: 0, montoInteresMora: 0 } },
        }, include: { detalles: true },
      });
      const actor = { id: usuario.id, rol: RolUsuario.ADMIN };
      const propuesta = { precio: 235000, inicial: 55000, abonosPosterioresALaInicial: 40000 };
      const motivo = 'Cotejo de valores con el soporte de prueba.';
      await expect(corregirArticuloHistorico(prisma, credito.id,
        { ...actor, rol: RolUsuario.COORDINADOR }, propuesta)).rejects.toMatchObject({ status: 403 });

      const revision = await corregirArticuloHistorico(prisma, credito.id, actor, propuesta);
      expect(revision.plan).toMatchObject({
        antes: { saldo: 170000 }, despues: { monto: 180000, saldo: 120000 },
        abonadoHistoricoAntes: 30000, abonadoHistoricoDespues: 40000, pagosPosterioresConservados: 20000,
      });
      expect((await prisma.prestamo.findUniqueOrThrow({ where: { id: credito.id } })).version).toBe(credito.version);
      expect(await prisma.registroAuditoria.count({ where: { entidadId: credito.id } })).toBe(0);
      await expect(corregirArticuloHistorico(prisma, credito.id, actor, propuesta,
        { ...propuesta, huella: '0'.repeat(64), motivo })).rejects.toMatchObject({ status: 409 });
      expect(await prisma.registroAuditoria.count({ where: { entidadId: credito.id } })).toBe(0);

      await corregirArticuloHistorico(prisma, credito.id, actor, propuesta,
        { ...propuesta, huella: revision.huella, motivo });
      const actualizado = await prisma.prestamo.findUniqueOrThrow({
        where: { id: credito.id },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } }, pagos: { include: { detalles: true } } },
      });
      expect(actualizado.version).toBe(credito.version + 1);
      expect(Number(actualizado.saldoPendiente)).toBe(120000);
      expect(actualizado.estado).toBe('EN_MORA');
      expect(actualizado.pagos).toEqual([pago]);
      expect(actualizado.cuotas.map(c => [c.id, Number(c.monto), c.fechaVencimiento, Number(c.montoInteresMora)]))
        .toEqual(credito.cuotas.map(c => [c.id, 90000, c.fechaVencimiento, 0]));
      expect(await prisma.registroAuditoria.findFirstOrThrow({ where: { entidadId: credito.id } }))
        .toMatchObject({ usuarioId: usuario.id, accion: 'CORREGIR_ARTICULO_HISTORICO',
          valoresAnteriores: { saldo: 170000 }, valoresNuevos: { saldo: 120000 },
          cambios: { motivo, pagosReales: 20000 } });
      await expect(corregirArticuloHistorico(prisma, credito.id, actor, propuesta,
        { ...propuesta, huella: revision.huella, motivo })).rejects.toMatchObject({ status: 409 });
      expect(await prisma.transaccion.count({ where: { referenciaId: credito.id } })).toBe(0);
      expect(await prisma.journalEntry.count({ where: { referenceId: credito.id } })).toBe(0);
    } finally {
      const prestamos = { creadoPorId: usuario.id };
      await prisma.$transaction([
        prisma.registroAuditoria.deleteMany({ where: { usuarioId: usuario.id } }),
        prisma.detallePago.deleteMany({ where: { pago: { prestamo: prestamos } } }),
        prisma.pago.deleteMany({ where: { prestamo: prestamos } }),
        prisma.cuota.deleteMany({ where: { prestamo: prestamos } }),
        prisma.prestamo.deleteMany({ where: prestamos }),
        prisma.cliente.deleteMany({ where: { creadoPorId: usuario.id } }),
        prisma.usuario.delete({ where: { id: usuario.id } }),
      ]);
    }
  });
});
