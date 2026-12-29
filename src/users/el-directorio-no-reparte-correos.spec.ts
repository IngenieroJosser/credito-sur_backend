import { EstadoUsuario, RolUsuario } from '@prisma/client';
import { UsersService } from './users.service';
import { comoDependencia, comoPrisma } from '../common/testing/dobles';
import type { AuditService } from '../audit/audit.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';

/**
 * El directorio de usuarios no reparte correos ni telefonos a quien no manda.
 *
 * ── Que se mide aqui, y por que hacia falta ─────────────────────────────
 *
 * Una prueba de autorizacion HTTP comprueba QUIEN puede llamar al endpoint.
 * Esto es lo otro: QUE trae la respuesta cuando la llamada SI esta
 * autorizada. Son dos preguntas distintas y la primera no contesta la
 * segunda.
 *
 * Medido el 09-12-2026 contra la base aislada `credisur_e2e_fase4`, llamando
 * `GET /usuarios` con los cinco roles que tienen usuario en el seed:
 *
 *   | rol             | registros | campos por registro |
 *   |-----------------|-----------|---------------------|
 *   | ADMIN           | 8         | 12 (correo, telefono, nombreUsuario, permisos, ultimoIngreso, creadoEn, esPrincipal...) |
 *   | CONTADOR        | 8         | 5 |
 *   | PUNTO_DE_VENTA  | 8         | 5 |
 *   | COBRADOR        | 8         | 5 |
 *
 * Los cinco campos del recorte son `id`, `nombres`, `apellidos`, `rol` y
 * `estado`: lo justo para pintar un nombre en una pantalla y en la copia
 * offline. El recorte esta escrito a proposito en `obtenerTodos`
 * (`puedeVerDirectorioCompleto`) y su comentario dice de donde viene: «antes
 * cualquier rol veia el directorio entero, incluidos correos de superadmins».
 *
 * Lo que NO habia era una prueba. Buscado en todo `src`: ni una sola
 * mencion a ese recorte en los `.spec.ts`. Y perderlo no rompe nada visible
 * —basta quitar el `if`, o anadir un rol a la lista por comodidad— asi que
 * se iria sin que ninguna pantalla se queje.
 *
 * El `hashContrasena` no entra en esta cuenta: no esta en el `select`, de
 * modo que Prisma no lo trae ni para los administradores.
 */

const FILA_CRUDA = {
  id: 'u-1',
  nombres: 'Ana',
  apellidos: 'Munoz',
  correo: 'ana@credisur.com',
  nombreUsuario: 'amunoz',
  rol: RolUsuario.COBRADOR,
  esPrincipal: false,
  estado: EstadoUsuario.ACTIVO,
  telefono: '3001234567',
  creadoEn: new Date('2026-01-01T00:00:00.000Z'),
  ultimoIngreso: new Date('2026-12-01T00:00:00.000Z'),
  ultimaActividad: new Date('2026-12-02T00:00:00.000Z'),
  asignacionesRoles: [
    { rol: { permisos: [{ permiso: { accion: 'cobranzas' } }] } },
  ],
  permisosPersonalizados: [{ permiso: { accion: 'reportes' } }],
};

const CAMPOS_SENSIBLES = [
  'correo',
  'telefono',
  'nombreUsuario',
  'ultimoIngreso',
  'creadoEn',
  'esPrincipal',
  'permisos',
] as const;

const CAMPOS_DEL_RECORTE = ['id', 'nombres', 'apellidos', 'rol', 'estado'];

function servicio() {
  const prisma = {
    usuario: {
      findMany: jest.fn().mockResolvedValue([FILA_CRUDA]),
    },
  };
  const service = new UsersService(
    comoPrisma(prisma),
    comoDependencia<AuditService>({ create: jest.fn() }),
    comoDependencia<NotificacionesGateway>({
      broadcastUsuariosActualizados: jest.fn(),
    }),
  );
  return { service, prisma };
}

const MANDAN = [
  RolUsuario.SUPER_ADMINISTRADOR,
  RolUsuario.ADMIN,
  RolUsuario.COORDINADOR,
  RolUsuario.SUPERVISOR,
];

const NO_MANDAN = [
  RolUsuario.COBRADOR,
  RolUsuario.CONTADOR,
  RolUsuario.PUNTO_DE_VENTA,
];

describe('el directorio de usuarios no reparte correos a quien no manda', () => {
  it.each(NO_MANDAN)(
    'un %s recibe solo los cinco campos del recorte',
    async (rol) => {
      const { service } = servicio();

      const [usuario] = await service.obtenerTodos(false, { rol });

      expect(Object.keys(usuario).sort()).toEqual(
        [...CAMPOS_DEL_RECORTE].sort(),
      );
    },
  );

  it.each(NO_MANDAN)(
    'a un %s no le llega ningun dato de contacto',
    async (rol) => {
      const { service } = servicio();

      const [usuario] = await service.obtenerTodos(false, { rol });

      const filtrados = CAMPOS_SENSIBLES.filter((campo) => campo in usuario);
      expect({ rol, filtrados }).toEqual({ rol, filtrados: [] });
    },
  );

  it.each(MANDAN)('un %s sigue viendo el directorio completo', async (rol) => {
    const { service } = servicio();

    const [usuario] = await service.obtenerTodos(false, { rol });

    const ausentes = CAMPOS_SENSIBLES.filter((campo) => !(campo in usuario));
    expect({ rol, ausentes }).toEqual({ rol, ausentes: [] });
    expect(usuario).toMatchObject({ correo: 'ana@credisur.com' });
  });

  it.each([...MANDAN, ...NO_MANDAN])('solo administración recibe la actividad: %s', async (rol) => {
    const { service } = servicio();
    const [usuario] = await service.obtenerTodos(false, { rol });
    const autorizado = rol === RolUsuario.ADMIN || rol === RolUsuario.SUPER_ADMINISTRADOR;
    expect('ultimaActividad' in usuario).toBe(autorizado);
  });

  it('sin actor no se reparte nada: el recorte es el valor por defecto', async () => {
    const { service } = servicio();

    const [sinActor] = await service.obtenerTodos(false, null);
    const [sinArgumento] = await service.obtenerTodos();

    expect(Object.keys(sinActor).sort()).toEqual(
      [...CAMPOS_DEL_RECORTE].sort(),
    );
    expect(Object.keys(sinArgumento).sort()).toEqual(
      [...CAMPOS_DEL_RECORTE].sort(),
    );
  });

  it('un rol escrito en minusculas tambien manda: la comparacion normaliza', async () => {
    const { service } = servicio();

    const [usuario] = await service.obtenerTodos(false, {
      rol: 'admin' as RolUsuario,
    });

    expect(usuario).toMatchObject({ correo: 'ana@credisur.com' });
  });

  it('las relaciones de permisos no se esparcen en la respuesta', async () => {
    const { service } = servicio();

    const [usuario] = await service.obtenerTodos(false, {
      rol: RolUsuario.ADMIN,
    });

    expect('asignacionesRoles' in usuario).toBe(false);
    expect('permisosPersonalizados' in usuario).toBe(false);
    expect(usuario).toMatchObject({ permisos: ['cobranzas', 'reportes'] });
  });

  it('el hashContrasena no se pide ni para los administradores', async () => {
    const { service, prisma } = servicio();

    await service.obtenerTodos(false, { rol: RolUsuario.SUPER_ADMINISTRADOR });

    const select = prisma.usuario.findMany.mock.calls[0][0].select;
    expect('hashContrasena' in select).toBe(false);
  });
});
