import { Test, TestingModule } from '@nestjs/testing';
import { ClientsService } from './clients.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { ConfiguracionService } from '../configuracion/configuracion.service';
import { ConflictException } from '@nestjs/common';
import { RolUsuario } from '@prisma/client';

describe('ClientsService', () => {
  let service: ClientsService;
  let prismaService: PrismaService;

  const mockPrismaService = {
    cliente: {
      count: jest.fn(),
      aggregate: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    aprobacion: {
      findFirst: jest.fn(),
      create: jest.fn(),
    },
    registroAuditoria: { create: jest.fn() },
    multimedia: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      createMany: jest.fn(),
    },
    asignacionRuta: {
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      aggregate: jest.fn(),
      create: jest.fn(),
    },
    prestamo: {
      updateMany: jest.fn(),
      findMany: jest.fn(),
    },
    pago: {
      findMany: jest.fn(),
    },
    transaccion: {
      findMany: jest.fn(),
    },
    ruta: {
      findUnique: jest.fn(),
    },
    usuario: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  // La implementacion va aparte: dentro del literal, `mockPrismaService` se
  // referenciaba a si mismo y TypeScript no podia inferir su tipo.
  mockPrismaService.$transaction.mockImplementation(
    (cb: (tx: typeof mockPrismaService) => unknown) => cb(mockPrismaService),
  );

  const mockNotificacionesGateway = {
    broadcastClientesActualizados: jest.fn(),
    broadcastDashboardsActualizados: jest.fn(),
  };

  const mockNotificacionesService = {
    notifyApprovers: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockResolvedValue({}),
  };

  const mockConfiguracionService = {
    shouldAutoApproveClients: jest.fn().mockResolvedValue(false),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClientsService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: AuditService,
          useValue: { create: jest.fn().mockResolvedValue({}) },
        },
        {
          provide: NotificacionesService,
          useValue: mockNotificacionesService,
        },
        {
          provide: NotificacionesGateway,
          useValue: mockNotificacionesGateway,
        },
        {
          provide: ConfiguracionService,
          useValue: mockConfiguracionService,
        },
      ],
    }).compile();

    service = module.get<ClientsService>(ClientsService);
    prismaService = module.get<PrismaService>(PrismaService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('should create a client with auto-generated code', async () => {
      (prismaService.cliente.findFirst as jest.Mock).mockResolvedValue(null);

      // 1. Mock count para que retorne 10 (el siguiente será 11 -> C-0011)
      (prismaService.cliente.count as jest.Mock).mockResolvedValue(10);

      // 2. Mock usuario creador
      (prismaService.usuario.findFirst as jest.Mock).mockResolvedValue({
        id: 'user-admin',
      });

      // 3. Mock create response
      const mockClientData = {
        nombres: 'Juan',
        apellidos: 'Perez',
        creadoPorId: 'user-admin',
        dni: '12345678',
        telefono: '3001234567',
        direccion: 'Calle Falsa 123',
        rutaId: 'ruta-1', // Se excluye en el service antes de guardar en tabla cliente
        observaciones: 'Ninguna', // Se excluye
      };

      (prismaService.cliente.create as jest.Mock).mockResolvedValue({
        id: 'new-client-id',
        codigo: 'C-0011',
        ...mockClientData,
      });

      const result = await service.create(mockClientData);

      // Verificaciones
      expect(prismaService.cliente.count).toHaveBeenCalled();

      // Verificar que se llamó a create con el código generado correcto
      expect(prismaService.cliente.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            nombres: 'Juan',
            codigo: 'C-0011', // 10 + 1 format 4 digits
            creadoPorId: 'user-admin',
          }),
        }),
      );

      expect(result).toHaveProperty('id', 'new-client-id');
      expect(result).toHaveProperty('codigo', 'C-0011');
    });

    it('should throw error if no creator user found', async () => {
      (prismaService.cliente.findFirst as jest.Mock).mockResolvedValue(null);
      (prismaService.cliente.count as jest.Mock).mockResolvedValue(0);
      (prismaService.usuario.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.create({
          nombres: 'Test',
          apellidos: 'Test',
          dni: '123',
          // `telefono` es obligatorio en `CreateClientDto` (create-client.dto.ts:102). El
          // fixture lo omitia y el `as any` lo dejaba pasar: la prueba mandaba un cuerpo
          // que la validacion del endpoint habria rechazado antes de llegar al servicio.
          telefono: '3000000000',
        }),
      ).rejects.toThrow('Usuario autenticado requerido');
    });

    it('returns the existing approval when the same idempotencyKey is retried', async () => {
      (prismaService.cliente.findFirst as jest.Mock).mockResolvedValue({
        id: 'cliente-existente',
        idempotencyKey: 'offline-cliente-1',
        eliminadoEn: null,
      });
      mockPrismaService.aprobacion.findFirst.mockResolvedValue({
        id: 'approval-existente',
        referenciaId: 'cliente-existente',
      });

      const result = await service.createClient({
        nombres: 'Ana',
        apellidos: 'Perez',
        dni: '12345678',
        telefono: '3001234567',
        idempotencyKey: 'offline-cliente-1',
        creadoPorId: 'user-admin',
      });

      expect(result).toMatchObject({
        aprobacionId: 'approval-existente',
        clienteId: 'cliente-existente',
        idempotentReplay: true,
      });
      expect(prismaService.cliente.create).not.toHaveBeenCalled();
    });

    /**
     * El documento repetido tiene que llegar explicado a la pantalla.
     *
     * Es el error mas comun del dia a dia: la misma persona apuntada dos
     * veces, por dos sucursales o por la misma el martes y el jueves. El
     * servicio ya lanzaba el mensaje correcto, pero el `catch` del final de
     * `createClient` no distinguia una excepcion HTTP de un fallo inesperado y
     * la reemplazaba por `InternalServerErrorException('Error interno del
     * servidor')`. Medido contra la base de pruebas: la peticion salia con 500
     * y el registrador no tenia forma de saber que el cliente ya existia.
     *
     * Lo que se afirma no es el texto del mensaje sino las dos cosas de las que
     * depende que la pantalla pueda explicarlo: que sea un `ConflictException`
     * (409, no 500) y que el documento venga dentro.
     */
    it('el documento repetido sale como conflicto explicado, no como 500', async () => {
      (prismaService.cliente.findFirst as jest.Mock).mockResolvedValue({
        id: 'cliente-ya-registrado',
        dni: '1098765432',
        // Activo: es lo que hace que no se pueda duplicar. Un cliente
        // archivado si admite reintento, y ese camino es otro.
        eliminadoEn: null,
        estadoAprobacion: 'APROBADO',
      });

      const intento = service.createClient({
        nombres: 'Yorleidy',
        apellidos: 'Moya',
        dni: '1098765432',
        telefono: '3001234567',
        creadoPorId: 'user-admin',
      });

      await expect(intento).rejects.toBeInstanceOf(ConflictException);
      await expect(intento).rejects.toThrow('1098765432');
      expect(prismaService.cliente.create).not.toHaveBeenCalled();
    });

    it.each([RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR])(
      'autoaprueba cliente creado por %s aunque la configuración global sea false',
      async (rol) => {
        mockConfiguracionService.shouldAutoApproveClients.mockResolvedValueOnce(
          false,
        );
        mockPrismaService.cliente.findFirst.mockResolvedValueOnce(null);
        mockPrismaService.usuario.findUnique.mockResolvedValueOnce({
          id: 'actor-admin',
          rol,
        });
        mockPrismaService.cliente.create.mockResolvedValueOnce({
          id: 'cliente-auto',
          codigo: 'CLI-123456',
          estadoAprobacion: 'APROBADO',
        });
        mockPrismaService.aprobacion.create.mockResolvedValueOnce({
          id: 'aprobacion-auto',
        });

        const result = await service.createClient({
          nombres: 'Laura',
          apellidos: 'Gómez',
          dni: '1099887766',
          telefono: '3001112233',
          creadoPorId: 'actor-admin',
        });

        expect(mockPrismaService.cliente.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            estadoAprobacion: 'APROBADO',
            aprobadoPorId: 'actor-admin',
          }),
        });
        expect(mockPrismaService.aprobacion.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            estado: 'APROBADO',
            aprobadoPorId: 'actor-admin',
          }),
        });
        expect(
          mockNotificacionesService.notifyApprovers,
        ).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          clienteId: 'cliente-auto',
          aprobacionId: 'aprobacion-auto',
          mensaje: 'Cliente creado y aprobado automáticamente.',
        });
      },
    );

    it('deja en revisión el cliente creado por COBRADOR cuando la configuración global es false', async () => {
      mockConfiguracionService.shouldAutoApproveClients.mockResolvedValueOnce(
        false,
      );
      mockPrismaService.cliente.findFirst.mockResolvedValueOnce(null);
      mockPrismaService.usuario.findUnique
        .mockResolvedValueOnce({
          id: 'cobrador-1',
          rol: RolUsuario.COBRADOR,
        })
        .mockResolvedValueOnce({
          nombres: 'Carlos',
          apellidos: 'Cobrador',
        });
      mockPrismaService.cliente.create.mockResolvedValueOnce({
        id: 'cliente-pend',
        codigo: 'CLI-654321',
        estadoAprobacion: 'PENDIENTE',
      });
      mockPrismaService.aprobacion.create.mockResolvedValueOnce({
        id: 'aprobacion-pend',
      });

      const result = await service.createClient({
        nombres: 'Pedro',
        apellidos: 'Rojas',
        dni: '1099887755',
        telefono: '3004445566',
        creadoPorId: 'cobrador-1',
      });

      expect(mockPrismaService.cliente.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          estadoAprobacion: 'PENDIENTE',
        }),
      });
      expect(mockNotificacionesService.notifyApprovers).toHaveBeenCalled();
      expect(result).toMatchObject({
        clienteId: 'cliente-pend',
        aprobacionId: 'aprobacion-pend',
        mensaje: 'Cliente creado exitosamente. Pendiente de aprobación.',
      });
    });
  });

  describe('updateClient concurrency', () => {
    const actor = { id: 'admin-2', rol: RolUsuario.ADMIN };
    const anterior = { id: 'cliente-1', version: 3, nombres: 'Ana', telefono: '123', correo: 'a@example.test' };

    it.each(['update', 'updateClient'] as const)('%s conserva solo los cambios reales', async metodo => {
      mockPrismaService.cliente.findFirst.mockResolvedValueOnce(anterior);
      mockPrismaService.cliente.update.mockResolvedValueOnce({ ...anterior, version: 4, telefono: '456', correo: null });
      await service[metodo](anterior.id, { nombres: 'Ana', telefono: '456', correo: '' }, actor);
      expect(mockPrismaService.registroAuditoria.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          usuarioId: actor.id, rolUsuario: actor.rol, entidadId: anterior.id,
          valoresAnteriores: { telefono: '123', correo: anterior.correo },
          valoresNuevos: { telefono: '456', correo: null },
        }),
      });
    });

    it('identifica reemplazos de soportes sin guardar enlaces ni confiar en el autor enviado', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValueOnce(anterior);
      mockPrismaService.cliente.update.mockResolvedValueOnce({ ...anterior, version: 4 });
      mockPrismaService.multimedia.findMany.mockResolvedValueOnce([{ id: 'antes' }]).mockResolvedValueOnce([{ id: 'despues' }]);
      await service.update(anterior.id, { archivos: [{
        tipoContenido: 'FOTO_PERFIL', nombreOriginal: 'foto.jpg', tipoArchivo: 'image/jpeg',
        subidoPorId: 'otro', url: 'https://example.test/privado',
      }] }, actor);
      expect(mockPrismaService.multimedia.createMany.mock.calls[0][0].data[0].subidoPorId).toBe(actor.id);
      const registro = mockPrismaService.registroAuditoria.create.mock.calls[0][0].data;
      expect(registro.valoresAnteriores).toEqual({ archivos: ['antes'] });
      expect(registro.valoresNuevos).toEqual({ archivos: ['despues'] });
      expect(JSON.stringify(registro)).not.toContain('privado');
    });

    it('un fallo de auditoría rechaza la transacción y no anuncia la edición', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValueOnce(anterior);
      mockPrismaService.cliente.update.mockResolvedValueOnce({ ...anterior, telefono: '456' });
      mockPrismaService.registroAuditoria.create.mockRejectedValueOnce(new Error('falló el registro'));
      await expect(service.update(anterior.id, { telefono: '456' }, actor)).rejects.toThrow('falló el registro');
      expect(mockPrismaService.$transaction).toHaveBeenCalledTimes(1);
      expect(mockNotificacionesGateway.broadcastClientesActualizados).not.toHaveBeenCalled();
    });

    it('exige identidad autenticada antes de escribir y omite cambios inexistentes', async () => {
      await expect(service.updateClient(anterior.id, { nombres: 'Ana' })).rejects.toThrow('autenticado');
      expect(mockPrismaService.cliente.update).not.toHaveBeenCalled();
      mockPrismaService.cliente.findFirst.mockResolvedValueOnce(anterior);
      mockPrismaService.cliente.update.mockResolvedValueOnce({ ...anterior, version: 4 });
      await service.updateClient(anterior.id, { nombres: 'Ana' }, actor);
      expect(mockPrismaService.registroAuditoria.create).not.toHaveBeenCalled();
    });

    it('guarda los datos del cliente con la versión consultada sin cambiar quién lo creó', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValue({ id: 'cliente-1', version: 3 });
      mockPrismaService.cliente.update.mockResolvedValue({ id: 'cliente-1', version: 4 });
      await service.update('cliente-1', { nombres: 'Ana María', creadoPorId: 'admin-2', version: 3 },
        { id: 'admin-2', rol: RolUsuario.ADMIN });
      expect(mockPrismaService.cliente.update).toHaveBeenCalledWith({
        where: { id: 'cliente-1', version: 3, eliminadoEn: null },
        data: { nombres: 'Ana María', version: { increment: 1 } },
      });
    });

    it('rejects stale updates when version does not match', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValueOnce({
        id: 'cliente-1',
        version: 3,
        creadoPorId: 'admin-1',
        eliminadoEn: null,
      });

      await expect(
        service.updateClient('cliente-1', {
          nombres: 'Ana Maria',
          version: 2,
        }, actor),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(prismaService.cliente.update).not.toHaveBeenCalled();
    });

    /**
     * Corregir el numero de documento de un cliente historico (su documento
     * provisional) tiene que pasar por la misma validacion de duplicados que el
     * registro, o el indice unico de PostgreSQL devolveria un error crudo.
     */
    it('avisa cuando el documento corregido ya lo tiene otro cliente activo', async () => {
      mockPrismaService.cliente.findFirst
        .mockResolvedValueOnce({ id: 'cliente-1', version: 1, dni: '11111111' })
        .mockResolvedValueOnce({ nombres: 'Otro', apellidos: 'Cliente' });

      await expect(
        service.updateClient('cliente-1', { dni: '22222222' }, actor),
      ).rejects.toThrow('Otro Cliente');
      expect(prismaService.cliente.update).not.toHaveBeenCalled();
    });

    it('guarda el documento corregido cuando no lo tiene nadie mas', async () => {
      mockPrismaService.cliente.findFirst
        .mockResolvedValueOnce({ id: 'cliente-1', version: 1, dni: '11111111' })
        .mockResolvedValueOnce(null);
      mockPrismaService.cliente.update.mockResolvedValue({
        id: 'cliente-1',
        dni: '22222222',
      });
      mockPrismaService.cliente.findUnique.mockResolvedValue({
        id: 'cliente-1',
        dni: '22222222',
      });

      await service.updateClient('cliente-1', { dni: '22222222' }, actor);
      expect(mockPrismaService.registroAuditoria.create.mock.calls[0][0].data.valoresAnteriores.dni).toBe('11111111');

      expect(prismaService.cliente.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ dni: '22222222' }),
        }),
      );
    });
  });

  describe('role scoping', () => {
    it('forces client list queries from collectors to clients assigned to their routes', async () => {
      (prismaService.cliente.findMany as jest.Mock).mockResolvedValue([]);
      (prismaService.cliente.count as jest.Mock).mockResolvedValue(0);
      (prismaService.cliente.aggregate as jest.Mock).mockResolvedValue({
        _avg: { puntaje: 0 },
      });

      await service.getAllClients(
        { nivelRiesgo: 'all', ruta: '', search: '' },
        { id: 'cobrador-propio', rol: RolUsuario.COBRADOR },
      );

      expect(prismaService.cliente.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            eliminadoEn: null,
            asignacionesRuta: expect.objectContaining({
              some: expect.objectContaining({
                activa: true,
              }),
            }),
          }),
        }),
      );
      expect(prismaService.cliente.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          eliminadoEn: null,
          asignacionesRuta: expect.objectContaining({
            some: expect.objectContaining({
              activa: true,
            }),
          }),
        }),
      });
    });

    it('does not return client detail to a collector when the client is not assigned to them', async () => {
      (prismaService.cliente.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getClientById('cliente-ajeno', {
          id: 'cobrador-propio',
          rol: RolUsuario.COBRADOR,
        }),
      ).rejects.toThrow('Cliente no encontrado');

      expect(prismaService.cliente.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'cliente-ajeno',
            eliminadoEn: null,
            asignacionesRuta: expect.objectContaining({
              some: expect.objectContaining({
                activa: true,
              }),
            }),
          }),
        }),
      );
    });
  });

  describe('filtro por frecuencia de pago', () => {
    beforeEach(() => {
      (prismaService.cliente.findMany as jest.Mock).mockResolvedValue([]);
      (prismaService.cliente.count as jest.Mock).mockResolvedValue(0);
      (prismaService.cliente.aggregate as jest.Mock).mockResolvedValue({
        _avg: { puntaje: 0 },
      });
    });

    it('la resuelve con prestamos.some para no duplicar a quien tiene varios créditos', async () => {
      await service.getAllClients(
        { nivelRiesgo: 'all', ruta: '', search: '', frecuencia: 'SEMANAL' },
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      expect(prismaService.cliente.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            prestamos: {
              some: { eliminadoEn: null, frecuenciaPago: 'SEMANAL' },
            },
          }),
        }),
      );
      // El total filtrado sale del MISMO `where` que la página: si no, la
      // cifra y la lista dirían cosas distintas.
      expect(prismaService.cliente.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          prestamos: {
            some: { eliminadoEn: null, frecuenciaPago: 'SEMANAL' },
          },
        }),
      });
    });

    it('ignora una frecuencia desconocida en vez de devolver una lista vacía', async () => {
      await service.getAllClients(
        { nivelRiesgo: 'all', ruta: '', search: '', frecuencia: 'CADA_HORA' },
        { id: 'admin-1', rol: RolUsuario.ADMIN },
      );

      const where = (prismaService.cliente.findMany as jest.Mock).mock
        .calls[0][0].where;
      expect(where).not.toHaveProperty('prestamos');
    });

    it('la exportación usa el mismo criterio que el listado', async () => {
      await service
        .exportarClientes('excel', { frecuencia: 'MENSUAL' })
        .catch(() => undefined);

      expect(prismaService.cliente.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            prestamos: {
              some: { eliminadoEn: null, frecuenciaPago: 'MENSUAL' },
            },
          }),
        }),
      );
    });
  });

  describe('getEstadoCuentaCliente', () => {
    it('estado de cuenta muestra venta contado sin sumarla a cartera', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValue({
        id: 'cliente-1',
        codigo: 'C-0001',
        dni: '123',
        nombres: 'Ana',
        apellidos: 'Rojas',
        telefono: '300',
        correo: null,
        direccion: 'Calle 1',
      });

      mockPrismaService.prestamo.findMany.mockResolvedValue([]);
      mockPrismaService.pago.findMany.mockResolvedValue([]);
      mockPrismaService.transaccion.findMany.mockResolvedValue([
        {
          id: 'trx-venta-1',
          monto: 800000,
          descripcion: 'Venta de contado EFECTIVO: Nevera',
          notas: null,
          fechaTransaccion: new Date('2026-06-15T10:00:00.000Z'),
          referenciaId: 'VENTA:abc',
          caja: {
            nombre: 'Caja Oficina',
            codigo: 'CAJA-OFICINA',
          },
        },
      ]);

      const result = await service.getEstadoCuentaCliente('cliente-1');

      expect(result.resumen.saldoPendiente).toBe(0);
      expect(result.resumen.totalVentasContado).toBe(800000);
      expect(result.prestamos).toHaveLength(0);
      expect(result.movimientosComerciales).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            tipo: 'VENTA_CONTADO',
            monto: 800000,
          }),
        ]),
      );
    });

    it('estado de cuenta calcula totalPagado desde Pago y no duplica con Transaccion', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValue({
        id: 'cliente-1',
        codigo: 'C-0001',
        dni: '123',
        nombres: 'Ana',
        apellidos: 'Rojas',
        telefono: '300',
        correo: null,
        direccion: 'Calle 1',
      });

      mockPrismaService.prestamo.findMany.mockResolvedValue([
        {
          id: 'prestamo-1',
          numeroPrestamo: 'P-001',
          tipoPrestamo: 'EFECTIVO',
          estado: 'ACTIVO',
          estadoAprobacion: 'APROBADO',
          producto: null,
          monto: 500000,
          saldoPendiente: 450000,
          totalPagado: 50000,
          cuotaInicial: 0,
          interesTotal: 0,
          fechaInicio: new Date(),
          fechaFin: new Date(),
          cuotas: [],
        },
      ]);

      mockPrismaService.pago.findMany.mockResolvedValue([
        {
          id: 'pago-1',
          numeroPago: 'PG-001',
          prestamoId: 'prestamo-1',
          montoTotal: 50000,
          metodoPago: 'EFECTIVO',
          fechaPago: new Date(),
          notas: null,
          prestamo: {
            numeroPrestamo: 'P-001',
            tipoPrestamo: 'EFECTIVO',
          },
          detalles: [],
        },
      ]);

      mockPrismaService.transaccion.findMany.mockResolvedValue([
        {
          id: 'trx-pago-1',
          tipoReferencia: 'PAGO',
          monto: 50000,
        },
      ]);

      const result = await service.getEstadoCuentaCliente('cliente-1');

      expect(result.resumen.totalPagado).toBe(50000);
    });

    it('estado de cuenta muestra cuota inicial como movimiento comercial separado', async () => {
      mockPrismaService.cliente.findFirst.mockResolvedValue({
        id: 'cliente-1',
        codigo: 'C-0001',
        dni: '123',
        nombres: 'Ana',
        apellidos: 'Rojas',
        telefono: '300',
        correo: null,
        direccion: 'Calle 1',
      });

      mockPrismaService.prestamo.findMany.mockResolvedValue([
        {
          id: 'prestamo-art-1',
          numeroPrestamo: 'P-ART-001',
          tipoPrestamo: 'ARTICULO',
          estado: 'ACTIVO',
          estadoAprobacion: 'APROBADO',
          producto: { nombre: 'Nevera' },
          monto: 1000000,
          saldoPendiente: 900000,
          totalPagado: 0,
          cuotaInicial: 100000,
          interesTotal: 0,
          fechaInicio: new Date(),
          fechaFin: new Date(),
          creadoEn: new Date(),
          cuotas: [],
        },
      ]);

      mockPrismaService.pago.findMany.mockResolvedValue([]);
      mockPrismaService.transaccion.findMany.mockResolvedValue([]);

      const result = await service.getEstadoCuentaCliente('cliente-1');

      expect(result.resumen.totalPagado).toBe(0);
      expect(result.resumen.totalCuotaInicial).toBe(100000);
      expect(result.movimientosComerciales).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            tipo: 'CUOTA_INICIAL',
            monto: 100000,
            prestamoId: 'prestamo-art-1',
          }),
        ]),
      );
    });
  });
  describe('findOne: el detalle trae la ruta asignada', () => {
    /**
     * El portal del cliente lee la ruta del DETALLE
     * (`asignacionesRuta[0].ruta.nombre`). El listado ya la incluia y el detalle no,
     * asi que esa pantalla mostraba "Sin Ruta" en todos los clientes.
     */
    it('incluye asignacionesRuta con la ruta, solo la activa', async () => {
      mockPrismaService.cliente.findUnique.mockResolvedValue({
        id: 'cliente-1',
      });

      await service.findOne('cliente-1');

      expect(mockPrismaService.cliente.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'cliente-1' },
          include: expect.objectContaining({
            asignacionesRuta: {
              where: { activa: true },
              include: {
                ruta: { select: { id: true, nombre: true, codigo: true } },
              },
              take: 1,
            },
          }),
        }),
      );
    });

    it('sigue trayendo los archivos activos', async () => {
      mockPrismaService.cliente.findUnique.mockResolvedValue({
        id: 'cliente-1',
      });

      await service.findOne('cliente-1');

      const [argumento] =
        mockPrismaService.cliente.findUnique.mock.calls.at(-1);
      expect(argumento.include.archivos).toEqual({
        where: { estado: 'ACTIVO' },
      });
    });

    /**
     * El portal del cliente contaba las cuotas pagadas y vencidas sobre `p.cuotas`, y
     * `prestamos: true` NO trae esa relacion: llegaba vacia y el portal mostraba 0
     * cuotas pagadas en todos los creditos.
     */
    it('los prestamos traen sus cuotas, con los campos que el portal usa', async () => {
      mockPrismaService.cliente.findUnique.mockResolvedValue({
        id: 'cliente-1',
      });

      await service.findOne('cliente-1');

      const [argumento] =
        mockPrismaService.cliente.findUnique.mock.calls.at(-1);
      expect(argumento.include.prestamos.include.cuotas.select).toEqual({
        id: true,
        numeroCuota: true,
        estado: true,
        fechaVencimiento: true,
        fechaVencimientoProrroga: true,
        montoInteresMora: true,
        // Los abonos de la importacion viven en la cuota (fechaPago +
        // montoPagado, sin Pago detras) y el historial del portal los muestra.
        monto: true,
        montoPagado: true,
        fechaPago: true,
      });
    });

    /**
     * El vinculo pago->cuota vive en `DetallePago` (`model Pago` no tiene columna
     * `cuotaId`), y `pagos: true` no traia `detalles`: el historial del portal mostraba
     * "cuota 1" en TODOS los pagos.
     */
    it('los pagos traen el numero de cuota de cada detalle', async () => {
      mockPrismaService.cliente.findUnique.mockResolvedValue({
        id: 'cliente-1',
      });

      await service.findOne('cliente-1');

      const [argumento] =
        mockPrismaService.cliente.findUnique.mock.calls.at(-1);
      expect(argumento.include.pagos.include.detalles.select).toEqual({
        // `id` de la cuota evita duplicar en el historial los abonos que SI
        // tienen Pago: la cuota tambien guarda fechaPago/montoPagado.
        cuota: { select: { id: true, numeroCuota: true } },
      });
    });
  });
});
