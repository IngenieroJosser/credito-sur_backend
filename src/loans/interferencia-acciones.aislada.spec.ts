import { randomUUID } from 'node:crypto';
import {
  EstadoCuota,
  EstadoPrestamo,
  MetodoPago,
  RolUsuario,
  TipoAprobacion,
} from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { LedgerService } from '../accounting/ledger.service';
import { MoraService } from './mora.service';
import { LoansService } from './loans.service';
import { PaymentsService } from '../payments/payments.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { AccountingService } from '../accounting/accounting.service';
import { permisosEfectivosDeUsuario } from '../auth/permisos-efectivos';
import type { AuditService } from '../audit/audit.service';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { PushService } from '../push/push.service';
import type { ConfiguracionService } from '../configuracion/configuracion.service';
import type { CloudinaryService } from '../upload/cloudinary.service';
import type { MetricasService } from '../common/metricas.service';

/**
 * Pruebas de interferencia: varias acciones reales sobre el mismo cliente,
 * sus créditos y sus libros, contra PostgreSQL aislado. No son specs de un
 * método — son cadenas: lo que hace el pago en efectivo tiene que verse
 * igual que lo que hace la transferencia aprobada, la prórroga, la baja o
 * la reversión, y el riesgo del cliente tiene que reflejar el estado final,
 * no el del último proceso que pasó.
 */
describeConBaseAislada(
  'Interferencia entre acciones en PostgreSQL aislado',
  'acciones que se afectan entre sí',
  (db) => {
    // Cualquier método que el servicio llame sobre estas dependencias queda
    // como jest.fn(): el broadcast es accesorio y no debe tumbar la prueba.
    const cualquierMetodo = () =>
      new Proxy(
        {},
        {
          get: () => jest.fn(async () => undefined),
        },
      );
    const auditFalso = {
      create: jest.fn(async () => ({})),
    } as unknown as AuditService;
    const notificacionesFalsas = cualquierMetodo() as NotificacionesService;
    const gatewayFalso = cualquierMetodo() as NotificacionesGateway;
    const pushFalso = cualquierMetodo() as PushService;
    const configFalsa = cualquierMetodo() as ConfiguracionService;
    const cloudinaryFalso = cualquierMetodo() as CloudinaryService;
    const metricasFalsas = cualquierMetodo() as MetricasService;

    const ledger = new LedgerService(db as unknown as PrismaService);
    const mora = new MoraService(
      db as unknown as PrismaService,
      notificacionesFalsas,
      gatewayFalso,
      pushFalso,
      metricasFalsas,
    );
    const contabilidad = new AccountingService(
      db as unknown as PrismaService,
      notificacionesFalsas,
      gatewayFalso,
      ledger,
    );
    const pagos = new PaymentsService(
      db as unknown as PrismaService,
      notificacionesFalsas,
      auditFalso,
      gatewayFalso,
      cloudinaryFalso,
      ledger,
      mora,
      contabilidad,
    );
    const aprobaciones = new ApprovalsService(
      db as unknown as PrismaService,
      notificacionesFalsas,
      gatewayFalso,
      ledger,
    );
    const prestamos = new LoansService(
      db as unknown as PrismaService,
      notificacionesFalsas,
      auditFalso,
      pushFalso,
      gatewayFalso,
      configFalsa,
      ledger,
    );

    async function sembrarBase(clave: string) {
      const admin = await db.usuario.create({
        data: {
          correo: `ia-admin-${clave}@example.invalid`,
          nombres: 'Admin',
          apellidos: 'Interferencia',
          rol: RolUsuario.SUPER_ADMINISTRADOR,
          hashContrasena: 'sin-acceso',
        },
      });
      const cobrador = await db.usuario.create({
        data: {
          correo: `ia-cob-${clave}@example.invalid`,
          nombres: 'Cobrador',
          apellidos: 'Interferencia',
          rol: RolUsuario.COBRADOR,
          hashContrasena: 'sin-acceso',
        },
      });
      const cliente = await db.cliente.create({
        data: {
          creadoPorId: admin.id,
          codigo: clave.slice(0, 20),
          dni: clave,
          nombres: 'Cliente',
          apellidos: 'Interferencia',
          telefono: '3000000000',
        },
      });
      const ruta = await db.ruta.create({
        data: {
          cobradorId: cobrador.id,
          codigo: `IA-${clave}`.slice(0, 20),
          nombre: 'Ruta interferencia',
          zona: 'Prueba',
        },
      });
      const caja = await db.caja.create({
        data: {
          codigo: `IA-${clave}`.slice(0, 20),
          nombre: 'Caja ruta interferencia',
          tipo: 'RUTA',
          rutaId: ruta.id,
          responsableId: cobrador.id,
          saldoActual: 0,
        },
      });
      await db.asignacionRuta.create({
        data: {
          rutaId: ruta.id,
          clienteId: cliente.id,
          cobradorId: cobrador.id,
          activa: true,
        },
      });
      return { admin, cobrador, cliente, ruta, caja };
    }

    async function crearCreditoVencido(
      base: Awaited<ReturnType<typeof sembrarBase>>,
      sufijo: string,
      estado: 'ACTIVO' | 'EN_MORA' = 'EN_MORA',
    ) {
      const vencida = new Date('2020-01-06T17:00:00.000Z');
      return db.prestamo.create({
        data: {
          numeroPrestamo: `IA-${sufijo}-${randomUUID().slice(0, 6)}`,
          clienteId: base.cliente.id,
          rutaId: base.ruta.id,
          creadoPorId: base.admin.id,
          tipoPrestamo: 'EFECTIVO',
          monto: 100000,
          saldoPendiente: 100000,
          tasaInteres: 0,
          tasaInteresMora: 0,
          plazoMeses: 1,
          frecuenciaPago: 'SEMANAL',
          cantidadCuotas: 1,
          estado,
          estadoAprobacion: 'APROBADO',
          fechaInicio: new Date('2020-01-01T17:00:00.000Z'),
          fechaFin: new Date('2099-01-01T17:00:00.000Z'),
          cuotas: {
            create: {
              numeroCuota: 1,
              fechaVencimiento: vencida,
              estado: EstadoCuota.VENCIDA,
              monto: 100000,
              montoCapital: 100000,
              montoInteres: 0,
              montoInteresMora: 0,
            },
          },
        },
        include: { cuotas: true },
      });
    }

    async function nivelRiesgoDe(clienteId: string) {
      const c = await db.cliente.findUniqueOrThrow({
        where: { id: clienteId },
        select: { nivelRiesgo: true },
      });
      return c.nivelRiesgo;
    }

    it('efectivo y transferencia del mismo cliente dejan riesgo, visita y cuotas iguales', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      // El riesgo queda ROJO por los dos créditos vencidos; tras pagar los dos
      // tiene que bajar a VERDE sin esperar al cron de las 6 a. m.
      await db.cliente.update({
        where: { id: base.cliente.id },
        data: { nivelRiesgo: 'ROJO' },
      });
      const pEfectivo = await crearCreditoVencido(base, `${clave}-A`);
      const pTransferencia = await crearCreditoVencido(base, `${clave}-B`);

      await pagos.create(
        {
          prestamoId: pEfectivo.id,
          clienteId: base.cliente.id,
          cobradorId: base.cobrador.id,
          montoTotal: 100000,
          metodoPago: MetodoPago.EFECTIVO,
          rutaId: base.ruta.id,
        },
        undefined,
        { id: base.cobrador.id, rol: RolUsuario.COBRADOR },
      );

      const aprobacion = await db.aprobacion.create({
        data: {
          tipoAprobacion: TipoAprobacion.PAGO_TRANSFERENCIA,
          referenciaId: pTransferencia.id,
          tablaReferencia: 'Prestamo',
          solicitadoPorId: base.cobrador.id,
          montoSolicitud: 100000,
          datosSolicitud: {
            prestamoId: pTransferencia.id,
            cobradorId: base.cobrador.id,
            montoTotal: 100000,
            metodoPago: MetodoPago.TRANSFERENCIA,
            // Otro día: la visita es única por cliente+ruta+día, así que con
            // la misma fecha el upsert pisaría la fila del pago en efectivo
            // y la prueba no podría distinguir qué camino la escribió.
            fechaPago: '2026-06-01T12:00:00-05:00',
          },
        },
      });
      await aprobaciones.approveItem(
        aprobacion.id,
        TipoAprobacion.PAGO_TRANSFERENCIA,
        base.admin.id,
      );

      const [cuotaA, cuotaB, estadoA, estadoB] = await Promise.all([
        db.cuota.findFirstOrThrow({ where: { prestamoId: pEfectivo.id } }),
        db.cuota.findFirstOrThrow({ where: { prestamoId: pTransferencia.id } }),
        db.prestamo.findUniqueOrThrow({ where: { id: pEfectivo.id } }),
        db.prestamo.findUniqueOrThrow({ where: { id: pTransferencia.id } }),
      ]);
      expect(cuotaA.estado).toBe(EstadoCuota.PAGADA);
      expect(cuotaB.estado).toBe(EstadoCuota.PAGADA);
      // Una sola cuota pagada por completo → el crédito queda PAGADO en los
      // dos caminos, igual que si el cliente hubiera pagado en efectivo.
      expect(estadoA.estado).toBe(EstadoPrestamo.PAGADO);
      expect(estadoB.estado).toBe(EstadoPrestamo.PAGADO);

      // La visita del día queda gestionada en los dos caminos, no solo en
      // efectivo: antes la transferencia aprobada dejaba la jornada como si
      // el cliente no hubiera pagado.
      const visitas = await db.registroVisita.findMany({
        where: {
          clienteId: base.cliente.id,
          rutaId: base.ruta.id,
          estadoVisita: { in: ['pagado', 'gestionado'] },
        },
      });
      expect(visitas.length).toBeGreaterThanOrEqual(2);

      expect(await nivelRiesgoDe(base.cliente.id)).toBe('VERDE');
    });

    it('prórroga aprobada saca la cuota de mora y baja el riesgo del cliente', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      await db.cliente.update({
        where: { id: base.cliente.id },
        data: { nivelRiesgo: 'ROJO' },
      });
      const prestamo = await crearCreditoVencido(base, `${clave}-P`);

      const aprobacion = await db.aprobacion.create({
        data: {
          tipoAprobacion: TipoAprobacion.PRORROGA_PAGO,
          referenciaId: prestamo.id,
          tablaReferencia: 'Prestamo',
          solicitadoPorId: base.cobrador.id,
          datosSolicitud: {
            decision: 'PRORROGAR',
            prestamoId: prestamo.id,
            cuotaId: prestamo.cuotas[0].id,
            montoInteres: 0,
            diasGracia: 30,
          },
        },
      });
      await aprobaciones.approveItem(
        aprobacion.id,
        TipoAprobacion.PRORROGA_PAGO,
        base.admin.id,
      );

      const cuota = await db.cuota.findUniqueOrThrow({
        where: { id: prestamo.cuotas[0].id },
      });
      expect(cuota.estado).toBe(EstadoCuota.PRORROGADA);
      const actualizado = await db.prestamo.findUniqueOrThrow({
        where: { id: prestamo.id },
        select: { estado: true },
      });
      expect(actualizado.estado).toBe(EstadoPrestamo.ACTIVO);
      expect(await nivelRiesgoDe(base.cliente.id)).toBe('VERDE');
    });

    it('reprogramar una cuota vencida la saca de mora y baja el riesgo del cliente', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      await db.cliente.update({
        where: { id: base.cliente.id },
        data: { nivelRiesgo: 'ROJO' },
      });
      const prestamo = await crearCreditoVencido(base, `${clave}-R`);

      // La cuota está VENCIDA con fecha 2020; se reprograma a hoy+3 (dentro
      // del tope SEMANAL de 6 días).
      const hoyKey = new Date().toLocaleDateString('en-CA', {
        timeZone: 'America/Bogota',
      });
      const destino = new Date(`${hoyKey}T00:00:00.000-05:00`);
      destino.setUTCDate(destino.getUTCDate() + 3);
      const nuevaFecha = destino.toISOString().slice(0, 10);

      await prestamos.solicitarReprogramacion({
        prestamoId: prestamo.id,
        cuotaId: prestamo.cuotas[0].id,
        nuevaFecha,
        motivo: 'El cliente no puede pagar hoy',
        solicitadoPorId: base.cobrador.id,
      });

      // La cuota dejó de estar vencida: estado y crédito se resincronizan en
      // la misma transacción, sin esperar a la corrida de las 6 a. m.
      const cuota = await db.cuota.findUniqueOrThrow({
        where: { id: prestamo.cuotas[0].id },
      });
      expect(cuota.estado).toBe(EstadoCuota.PENDIENTE);
      const actualizado = await db.prestamo.findUniqueOrThrow({
        where: { id: prestamo.id },
        select: { estado: true },
      });
      expect(actualizado.estado).toBe(EstadoPrestamo.ACTIVO);
      expect(await nivelRiesgoDe(base.cliente.id)).toBe('VERDE');

      // Y quedó el rastro para deshacerla: aprobación pendiente + efecto
      // provisional con la fecha y el estado originales.
      const aprobacion = await db.aprobacion.findFirstOrThrow({
        where: { referenciaId: prestamo.cuotas[0].id },
      });
      expect(aprobacion.estado).toBe('PENDIENTE');
      const efecto = await db.efectoProvisional.findFirstOrThrow({
        where: { aprobacionId: aprobacion.id },
      });
      const rollback = efecto.rollbackData as Record<string, unknown>;
      expect(rollback.estadoOriginal).toBe('VENCIDA');
      expect(rollback.fechaVencimientoOriginal).toBe(
        prestamo.cuotas[0].fechaVencimiento.toISOString(),
      );

      // Rechazarla revierte fecha y estado, y el crédito vuelve a EN_MORA con
      // el riesgo del cliente otra vez arriba — no al revés.
      await prestamos.rechazarReprogramacion(
        aprobacion.id,
        base.admin.id,
        'El cliente sí puede pagar esta semana',
      );
      const cuotaRevertida = await db.cuota.findUniqueOrThrow({
        where: { id: prestamo.cuotas[0].id },
      });
      expect(cuotaRevertida.estado).toBe(EstadoCuota.VENCIDA);
      expect(cuotaRevertida.fechaVencimiento.toISOString()).toBe(
        prestamo.cuotas[0].fechaVencimiento.toISOString(),
      );
      const prestamoRevertido = await db.prestamo.findUniqueOrThrow({
        where: { id: prestamo.id },
        select: { estado: true },
      });
      expect(prestamoRevertido.estado).toBe(EstadoPrestamo.EN_MORA);
      expect(await nivelRiesgoDe(base.cliente.id)).not.toBe('VERDE');

      // La otra puerta de rechazo —la genérica de aprobaciones— revierte lo
      // mismo: fecha, estado, crédito y riesgo.
      const segunda = await prestamos.solicitarReprogramacion({
        prestamoId: prestamo.id,
        cuotaId: prestamo.cuotas[0].id,
        nuevaFecha,
        motivo: 'Segundo intento',
        solicitadoPorId: base.cobrador.id,
      });
      await aprobaciones.rejectItem(
        segunda.aprobacion!.id,
        TipoAprobacion.REPROGRAMACION_CUOTA,
        base.admin.id,
        'Rechazo por la vía genérica',
      );
      const cuotaRevertida2 = await db.cuota.findUniqueOrThrow({
        where: { id: prestamo.cuotas[0].id },
      });
      expect(cuotaRevertida2.estado).toBe(EstadoCuota.VENCIDA);
      const prestamoRevertido2 = await db.prestamo.findUniqueOrThrow({
        where: { id: prestamo.id },
        select: { estado: true },
      });
      expect(prestamoRevertido2.estado).toBe(EstadoPrestamo.EN_MORA);
    });

    it('la baja por pérdida deja el mismo rastro contable por los tres caminos', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      await db.cliente.update({
        where: { id: base.cliente.id },
        data: { nivelRiesgo: 'ROJO' },
      });
      const p1 = await crearCreditoVencido(base, `${clave}-1`);
      const p2 = await crearCreditoVencido(base, `${clave}-2`);
      const p3 = await crearCreditoVencido(base, `${clave}-3`);

      await prestamos.archiveLoan(p1.id, {
        motivo: 'Cliente no responde, pérdida confirmada en campo',
        archivarPorId: base.admin.id,
      });
      await prestamos.deleteLoan(p2.id, base.admin.id);

      const aprobacion = await db.aprobacion.create({
        data: {
          tipoAprobacion: TipoAprobacion.BAJA_POR_PERDIDA,
          referenciaId: p3.id,
          tablaReferencia: 'Prestamo',
          solicitadoPorId: base.admin.id,
          datosSolicitud: { prestamoId: p3.id },
        },
      });
      await aprobaciones.approveItem(
        aprobacion.id,
        TipoAprobacion.BAJA_POR_PERDIDA,
        base.admin.id,
      );

      for (const p of [p1, p2, p3]) {
        const final = await db.prestamo.findUniqueOrThrow({
          where: { id: p.id },
        });
        expect(final.estado).toBe(EstadoPrestamo.PERDIDA);
      }

      // Los tres caminos deben dejar el castigo de cartera en el libro; antes
      // deleteLoan no lo asentaba y approveLoanLoss castigaba también los
      // créditos de artículo (doble conteo).
      for (const p of [p1, p2, p3]) {
        const castigo = await db.journalEntry.findFirst({
          where: {
            referenceType: 'CASTIGO_CARTERA',
            referenceId: p.id,
          },
          include: { lines: true },
        });
        expect(castigo).not.toBeNull();
        expect(castigo!.lines.length).toBeGreaterThanOrEqual(2);
      }

      // El riesgo del cliente refleja que ya no quedan créditos vivos.
      expect(await nivelRiesgoDe(base.cliente.id)).toBe('VERDE');
    });

    it('eliminar un rol revoca los permisos de sus usuarios', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      const rol = await db.rol.create({
        data: {
          nombre: `Rol IA ${clave}`,
          descripcion: 'Rol de prueba de interferencia',
        },
      });
      const permiso = await db.permiso.create({
        data: {
          modulo: 'ia',
          accion: `accion-ia-${clave}`.slice(0, 50),
          nombre: `Permiso IA ${clave}`,
          descripcion: 'Permiso de prueba',
        },
      });
      await db.rolPermiso.create({
        data: { rolId: rol.id, permisoId: permiso.id },
      });
      await db.asignacionRolUsuario.create({
        data: { usuarioId: base.cobrador.id, rolId: rol.id },
      });

      const antes = await permisosEfectivosDeUsuario(
        db as unknown as PrismaService,
        base.cobrador.id,
      );
      expect(antes.map((p) => p.accion)).toContain(`accion-ia-${clave}`);

      await db.rol.update({
        where: { id: rol.id },
        data: { eliminadoEn: new Date() },
      });

      const despues = await permisosEfectivosDeUsuario(
        db as unknown as PrismaService,
        base.cobrador.id,
      );
      expect(despues.map((p) => p.accion)).not.toContain(`accion-ia-${clave}`);
    });

    it('un abono de deuda con centavos se rechaza igual que el resto del dinero', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      await expect(
        contabilidad.registrarAbonoDeuda(
          base.cobrador.id,
          1000.5,
          'Abono con centavos',
          base.admin.id,
        ),
      ).rejects.toThrow(/monto|pesos|centavos|número/i);
    });

    it('editar la cuota inicial por la vía genérica se rechaza', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      const prestamo = await crearCreditoVencido(base, `${clave}-CI`);
      await db.prestamo.update({
        where: { id: prestamo.id },
        data: { cuotaInicial: 0 },
      });

      await expect(
        prestamos.updateLoan(
          prestamo.id,
          { cuotaInicial: 5000 } as never,
          base.admin.id,
          RolUsuario.ADMIN,
        ),
      ).rejects.toThrow(/cuota inicial|edición administrativa/i);

      const intacto = await db.prestamo.findUniqueOrThrow({
        where: { id: prestamo.id },
        select: { cuotaInicial: true },
      });
      expect(Number(intacto.cuotaInicial)).toBe(0);
    });

    it('dos envíos idénticos del mismo pago en carrera dejan un solo pago', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      const prestamo = await crearCreditoVencido(base, `${clave}-D`);

      // Mismo cuerpo, sin llave: el servidor deriva una y el índice único +
      // el FOR UPDATE del préstamo tienen que dejar UN solo pago aunque las
      // dos peticiones entren en paralelo.
      const cuerpo = {
        prestamoId: prestamo.id,
        clienteId: base.cliente.id,
        cobradorId: base.cobrador.id,
        montoTotal: 100000,
        metodoPago: MetodoPago.EFECTIVO,
        rutaId: base.ruta.id,
      };
      const actor = { id: base.cobrador.id, rol: RolUsuario.COBRADOR };
      const resultados = await Promise.allSettled([
        pagos.create(cuerpo, undefined, actor),
        pagos.create(cuerpo, undefined, actor),
      ]);

      // Al menos uno entró; el otro rebotó o devolvió el replay idempotente.
      expect(
        resultados.filter((r) => r.status === 'fulfilled').length,
      ).toBeGreaterThanOrEqual(1);

      const [pagosCreados, cuota, actualizado] = await Promise.all([
        db.pago.count({ where: { prestamoId: prestamo.id } }),
        db.cuota.findFirstOrThrow({ where: { prestamoId: prestamo.id } }),
        db.prestamo.findUniqueOrThrow({
          where: { id: prestamo.id },
          select: { saldoPendiente: true, estado: true },
        }),
      ]);
      expect(pagosCreados).toBe(1);
      // Lo importante: la cuota no quedó cobrada dos veces.
      expect(Number(cuota.montoPagado)).toBe(100000);
      expect(Number(actualizado.saldoPendiente)).toBe(0);
      expect(actualizado.estado).toBe(EstadoPrestamo.PAGADO);
    });

    it('revertir un pago mientras entra otro pago deja la deuda correcta', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      const vencida = new Date('2020-01-06T17:00:00.000Z');
      // Dos cuotas de 100.000: hay con qué pagar después de revertir la primera.
      const prestamo = await db.prestamo.create({
        data: {
          numeroPrestamo: `IA-${clave}-RV`,
          clienteId: base.cliente.id,
          rutaId: base.ruta.id,
          creadoPorId: base.admin.id,
          tipoPrestamo: 'EFECTIVO',
          monto: 200000,
          saldoPendiente: 200000,
          tasaInteres: 0,
          tasaInteresMora: 0,
          plazoMeses: 2,
          frecuenciaPago: 'SEMANAL',
          cantidadCuotas: 2,
          estado: EstadoPrestamo.EN_MORA,
          estadoAprobacion: 'APROBADO',
          fechaInicio: new Date('2020-01-01T17:00:00.000Z'),
          fechaFin: new Date('2099-01-01T17:00:00.000Z'),
          cuotas: {
            create: [1, 2].map((n) => ({
              numeroCuota: n,
              fechaVencimiento: vencida,
              estado: EstadoCuota.VENCIDA,
              monto: 100000,
              montoCapital: 100000,
              montoInteres: 0,
              montoInteresMora: 0,
            })),
          },
        },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });

      // Pago de la primera cuota (llave propia: dos pagos idénticos sin llave
      // derivarían la misma y el segundo sería un replay, no un pago nuevo).
      const primero = await pagos.create(
        {
          prestamoId: prestamo.id,
          clienteId: base.cliente.id,
          cobradorId: base.cobrador.id,
          montoTotal: 100000,
          metodoPago: MetodoPago.EFECTIVO,
          rutaId: base.ruta.id,
          idempotencyKey: randomUUID(),
        },
        undefined,
        { id: base.cobrador.id, rol: RolUsuario.COBRADOR },
      );
      if (!('pago' in primero)) {
        throw new Error('El pago en efectivo debió registrarse directo');
      }
      const pagoId = primero.pago.id;

      // En carrera: reversar ese pago y registrar el pago de la otra cuota.
      // Gane quien gane, la deuda final tiene que ser exactamente una cuota.
      const actorAdmin = { id: base.admin.id, rol: RolUsuario.SUPER_ADMINISTRADOR };
      const carrera = await Promise.allSettled([
        pagos.revertPaymentForRepair({
          pagoId,
          confirmPagoId: pagoId,
          motivo: 'Pago registrado por error en la prueba de interferencia',
          actor: actorAdmin,
        }),
        pagos.create(
          {
            prestamoId: prestamo.id,
            clienteId: base.cliente.id,
            cobradorId: base.cobrador.id,
            montoTotal: 100000,
            metodoPago: MetodoPago.EFECTIVO,
            rutaId: base.ruta.id,
            idempotencyKey: randomUUID(),
          },
          undefined,
          { id: base.cobrador.id, rol: RolUsuario.COBRADOR },
        ),
      ]);
      // Los dos tienen que resolverse: si alguno rebota, la deuda final no es
      // determinística y hay que saber por qué.
      for (const r of carrera) {
        expect(r.status).toBe('fulfilled');
      }

      const cuotas = await db.cuota.findMany({
        where: { prestamoId: prestamo.id },
        orderBy: { numeroCuota: 'asc' },
      });
      const actualizado = await db.prestamo.findUniqueOrThrow({
        where: { id: prestamo.id },
        select: { saldoPendiente: true, estado: true },
      });
      const reversion = await db.reversionPago.findFirst({
        where: { pagoId: primero.pago.id },
      });

      expect(reversion).not.toBeNull();
      // Ni el pago ni la reversa se pisan: queda UNA cuota cobrada y UNA
      // pendiente, sin importar el orden en que se resolvió la carrera.
      expect(cuotas.filter((c) => c.estado === EstadoCuota.PAGADA)).toHaveLength(1);
      expect(cuotas.filter((c) => c.estado === EstadoCuota.VENCIDA)).toHaveLength(1);
      expect(Number(actualizado.saldoPendiente)).toBe(100000);
      expect(actualizado.estado).toBe(EstadoPrestamo.EN_MORA);
    });

    it('dos pagos de créditos distintos del mismo cliente en carrera dejan un solo estado final', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      await db.cliente.update({
        where: { id: base.cliente.id },
        data: { nivelRiesgo: 'ROJO' },
      });
      const p1 = await crearCreditoVencido(base, `${clave}-X`);
      const p2 = await crearCreditoVencido(base, `${clave}-Y`);

      const actor = { id: base.cobrador.id, rol: RolUsuario.COBRADOR };
      const resultados = await Promise.allSettled([
        pagos.create(
          {
            prestamoId: p1.id,
            clienteId: base.cliente.id,
            cobradorId: base.cobrador.id,
            montoTotal: 100000,
            metodoPago: MetodoPago.EFECTIVO,
            rutaId: base.ruta.id,
          },
          undefined,
          actor,
        ),
        pagos.create(
          {
            prestamoId: p2.id,
            clienteId: base.cliente.id,
            cobradorId: base.cobrador.id,
            montoTotal: 100000,
            metodoPago: MetodoPago.EFECTIVO,
            rutaId: base.ruta.id,
          },
          undefined,
          actor,
        ),
      ]);
      // Los dos pagos son de créditos distintos: los dos tienen que entrar.
      expect(resultados.every((r) => r.status === 'fulfilled')).toBe(true);

      const [cuotas, estados, riesgo] = await Promise.all([
        db.cuota.findMany({
          where: { prestamoId: { in: [p1.id, p2.id] } },
        }),
        db.prestamo.findMany({
          where: { id: { in: [p1.id, p2.id] } },
          select: { estado: true, saldoPendiente: true },
        }),
        nivelRiesgoDe(base.cliente.id),
      ]);
      expect(cuotas.every((c) => c.estado === EstadoCuota.PAGADA)).toBe(true);
      expect(estados.every((e) => e.estado === EstadoPrestamo.PAGADO)).toBe(true);
      expect(estados.every((e) => Number(e.saldoPendiente) === 0)).toBe(true);
      // El riesgo se recalcula dos veces (una por pago) y el resultado final
      // es el mismo: VERDE.
      expect(riesgo).toBe('VERDE');
    });

    it('pagar una cuota mientras se reprograma no la deja pagada y pendiente a la vez', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      await db.cliente.update({
        where: { id: base.cliente.id },
        data: { nivelRiesgo: 'ROJO' },
      });

      const hoyKey = new Date().toLocaleDateString('en-CA', {
        timeZone: 'America/Bogota',
      });
      const destino = new Date(`${hoyKey}T00:00:00.000-05:00`);
      destino.setUTCDate(destino.getUTCDate() + 3);
      const nuevaFecha = destino.toISOString().slice(0, 10);

      // Varias vueltas con la reprogramación arrancando primero: su lectura
      // de la cuota es previa a la transacción y el pago tiene que entrar en
      // la ventana entre esa lectura y el UPDATE de la cuota.
      const pausa = (ms: number) =>
        new Promise((resolve) => setTimeout(resolve, ms));
      for (let vuelta = 0; vuelta < 10; vuelta++) {
        const prestamo = await crearCreditoVencido(base, `${clave}-C${vuelta}`);
        const cuotaId = prestamo.cuotas[0].id;

        const reprogramaPromesa = prestamos.solicitarReprogramacion({
          prestamoId: prestamo.id,
          cuotaId,
          nuevaFecha,
          motivo: 'El cliente no puede pagar hoy',
          solicitadoPorId: base.cobrador.id,
          idempotencyKey: randomUUID(),
        });
        await pausa(30);
        const [reprograma, pago] = await Promise.allSettled([
          reprogramaPromesa,
          pagos.create(
            {
              prestamoId: prestamo.id,
              clienteId: base.cliente.id,
              cobradorId: base.cobrador.id,
              montoTotal: 100000,
              metodoPago: MetodoPago.EFECTIVO,
              rutaId: base.ruta.id,
              idempotencyKey: randomUUID(),
            },
            undefined,
            { id: base.cobrador.id, rol: RolUsuario.COBRADOR },
          ),
        ]);

        // Gane quien gane, el pago no se pierde: la cuota quedó cobrada una
        // sola vez y el crédito no debe seguir debiendo.
        expect(pago.status).toBe('fulfilled');

        const [cuota, actualizado] = await Promise.all([
          db.cuota.findUniqueOrThrow({ where: { id: cuotaId } }),
          db.prestamo.findUniqueOrThrow({
            where: { id: prestamo.id },
            select: { saldoPendiente: true, estado: true },
          }),
        ]);

        // La reprogramación puede rebotar si el pago ganó primero (correcto),
        // pero si aplicó, no puede resucitar una cuota ya cobrada.
        expect(cuota.estado).toBe(EstadoCuota.PAGADA);
        expect(Number(cuota.montoPagado)).toBe(100000);
        expect(Number(actualizado.saldoPendiente)).toBe(0);
        expect(actualizado.estado).toBe(EstadoPrestamo.PAGADO);

        // Y si la reprogramación sí entró, su rastro de reversión tiene que
        // existir — no un cambio a medias.
        if (reprograma.status === 'fulfilled') {
          const aprobacion = await db.aprobacion.findFirst({
            where: { referenciaId: cuotaId },
          });
          expect(aprobacion).not.toBeNull();
        }
      }
    });

    it('rechazar una reprogramación mientras entra un pago no pisa el cobro', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      const prestamo = await crearCreditoVencido(base, `${clave}-RJ`);
      const cuotaId = prestamo.cuotas[0].id;
      const fechaOriginal = prestamo.cuotas[0].fechaVencimiento;

      const hoyKey = new Date().toLocaleDateString('en-CA', {
        timeZone: 'America/Bogota',
      });
      const destino = new Date(`${hoyKey}T00:00:00.000-05:00`);
      destino.setUTCDate(destino.getUTCDate() + 3);
      const nuevaFecha = destino.toISOString().slice(0, 10);

      const solicitud = await prestamos.solicitarReprogramacion({
        prestamoId: prestamo.id,
        cuotaId,
        nuevaFecha,
        motivo: 'El cliente no puede pagar hoy',
        solicitadoPorId: base.cobrador.id,
      });
      const aprobacionId = solicitud.aprobacion!.id;

      // En carrera: rechazo por la vía genérica de aprobaciones y pago de la
      // cuota. Solo hay dos resultados coherentes: o la cuota quedó pagada
      // (y el rechazo rebotó), o quedó vencida con su fecha original (y el
      // pago no entró porque la cuota volvió a su sitio).
      const [rechazo, pago] = await Promise.allSettled([
        aprobaciones.rejectItem(
          aprobacionId,
          TipoAprobacion.REPROGRAMACION_CUOTA,
          base.admin.id,
          'Rechazo en carrera',
        ),
        pagos.create(
          {
            prestamoId: prestamo.id,
            clienteId: base.cliente.id,
            cobradorId: base.cobrador.id,
            montoTotal: 100000,
            metodoPago: MetodoPago.EFECTIVO,
            rutaId: base.ruta.id,
            idempotencyKey: randomUUID(),
          },
          undefined,
          { id: base.cobrador.id, rol: RolUsuario.COBRADOR },
        ),
      ]);
      void rechazo;

      const [cuota, actualizado, pagosCreados] = await Promise.all([
        db.cuota.findUniqueOrThrow({ where: { id: cuotaId } }),
        db.prestamo.findUniqueOrThrow({
          where: { id: prestamo.id },
          select: { saldoPendiente: true, estado: true },
        }),
        db.pago.count({ where: { prestamoId: prestamo.id } }),
      ]);

      if (cuota.estado === EstadoCuota.PAGADA) {
        // El pago ganó: cobrada una vez, crédito cancelado, y la reversión
        // de la reprogramación no la tocó.
        expect(pago.status).toBe('fulfilled');
        expect(Number(cuota.montoPagado)).toBe(100000);
        expect(Number(actualizado.saldoPendiente)).toBe(0);
        expect(actualizado.estado).toBe(EstadoPrestamo.PAGADO);
      } else {
        // La reversión ganó: la cuota volvió a vencida con su fecha original
        // y el pago no dejó registro (o el préstamo ya no aceptaba cobros).
        expect(cuota.estado).toBe(EstadoCuota.VENCIDA);
        expect(cuota.fechaVencimiento.toISOString()).toBe(
          fechaOriginal.toISOString(),
        );
        expect(Number(cuota.montoPagado)).toBe(0);
        expect(Number(actualizado.saldoPendiente)).toBe(100000);
        expect(actualizado.estado).toBe(EstadoPrestamo.EN_MORA);
        expect(pagosCreados).toBe(0);
      }
    });

    it('archivar como pérdida mientras entra un pago no castiga plata ya cobrada', async () => {
      const clave = randomUUID().slice(0, 8);
      const base = await sembrarBase(clave);
      const prestamo = await crearCreditoVencido(base, `${clave}-AR`);

      // En carrera: archivado como pérdida y pago. Si el pago confirma
      // primero, el castigo tiene que ser sobre el saldo real (0), no sobre
      // el saldo que el archivado leyó antes.
      const [archivo, pago] = await Promise.allSettled([
        prestamos.archiveLoan(prestamo.id, {
          motivo: 'Cliente no responde',
          archivarPorId: base.admin.id,
        }),
        pagos.create(
          {
            prestamoId: prestamo.id,
            clienteId: base.cliente.id,
            cobradorId: base.cobrador.id,
            montoTotal: 100000,
            metodoPago: MetodoPago.EFECTIVO,
            rutaId: base.ruta.id,
            idempotencyKey: randomUUID(),
          },
          undefined,
          { id: base.cobrador.id, rol: RolUsuario.COBRADOR },
        ),
      ]);
      expect(archivo.status).toBe('fulfilled');

      const [cuota, actualizado, castigos] = await Promise.all([
        db.cuota.findFirstOrThrow({ where: { prestamoId: prestamo.id } }),
        db.prestamo.findUniqueOrThrow({
          where: { id: prestamo.id },
          select: { estado: true },
        }),
        db.journalEntry.findMany({
          where: {
            referenceType: 'CASTIGO_CARTERA',
            referenceId: prestamo.id,
          },
          include: { lines: true },
        }),
      ]);
      const montoCastigado = castigos.reduce(
        (s, j) =>
          s +
          j.lines
            .filter((l) => l.accountCode === '1.3.1')
            .reduce(
              (a, l) =>
                a + Number(l.creditAmount || 0) - Number(l.debitAmount || 0),
              0,
            ),
        0,
      );

      expect(actualizado.estado).toBe(EstadoPrestamo.PERDIDA);
      if (cuota.estado === EstadoCuota.PAGADA) {
        // El pago entró antes del bloqueo: se cobró todo y el castigo es 0.
        expect(pago.status).toBe('fulfilled');
        expect(montoCastigado).toBe(0);
      } else {
        // El archivado entró primero: el pago rebotó y el castigo es la deuda.
        expect(cuota.estado).toBe(EstadoCuota.VENCIDA);
        expect(montoCastigado).toBe(100000);
      }
    });
  },
);
