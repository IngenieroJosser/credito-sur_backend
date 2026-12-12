import { RolUsuario } from '@prisma/client';
import { UploadController } from './upload.controller';
import {
  comoPrisma,
  comoRespuesta,
  dependenciaSinUsar,
} from '../common/testing/dobles';

/**
 * Control de acceso a los archivos servidos por nombre.
 *
 * Antes, cualquier usuario autenticado podía pedir cualquier fichero de
 * ./uploads con solo saber (o adivinar) su nombre: un IDOR sobre documentos de
 * clientes. Estas pruebas fijan las reglas que lo impiden.
 */
describe('UploadController.serveFile: quién puede ver un archivo', () => {
  /**
   * El doble de la respuesta de Express: solo los tres metodos que `serveFile` usa, mas lo
   * que la prueba despues lee. Se declara en vez de `res: any` para que un metodo nuevo en
   * el controlador (un `redirect`, por ejemplo) salga como fallo de compilacion aqui.
   */
  type RespuestaImitada = {
    code: number;
    body: unknown;
    enviado: string | null;
    status(c: number): RespuestaImitada;
    json(b: unknown): RespuestaImitada;
    sendFile(nombre: string): void;
  };

  const hacerRes = () => {
    const res: RespuestaImitada = {
      code: 0,
      body: null,
      enviado: null as string | null,
      status(c: number) {
        this.code = c;
        return this;
      },
      json(b: unknown) {
        this.body = b;
        return this;
      },
      sendFile(nombre: string) {
        this.enviado = nombre;
      },
    };
    return res;
  };

  const controlador = (
    media: Record<string, unknown> | null,
    clienteVisible: Record<string, unknown> | null = null,
  ) => {
    const prisma = {
      multimedia: { findFirst: jest.fn().mockResolvedValue(media) },
      cliente: { findFirst: jest.fn().mockResolvedValue(clienteVisible) },
    };
    return {
      ctrl: new UploadController(
        dependenciaSinUsar(),
        comoPrisma(prisma),
        dependenciaSinUsar(),
      ),
      prisma,
    };
  };

  it('rechaza nombres con recorrido de directorios', async () => {
    const { ctrl, prisma } = controlador(null);
    const res = hacerRes();
    await ctrl.serveFile(
      '../../.env',
      { user: { id: 'u1', rol: RolUsuario.ADMIN } },
      comoRespuesta(res),
    );
    expect(res.code).toBe(400);
    // Ni siquiera consulta la base: se corta antes.
    expect(prisma.multimedia.findFirst).not.toHaveBeenCalled();
  });

  it('un archivo que no está registrado devuelve 404 (no se puede enumerar la carpeta)', async () => {
    const { ctrl } = controlador(null);
    const res = hacerRes();
    await ctrl.serveFile(
      'cualquiera.pdf',
      { user: { id: 'u1', rol: RolUsuario.ADMIN } },
      comoRespuesta(res),
    );
    expect(res.code).toBe(404);
    expect(res.enviado).toBeNull();
  });

  it('sirve un archivo público a cualquiera', async () => {
    const { ctrl } = controlador({
      esPublico: true,
      clienteId: null,
      usuarioId: null,
    });
    const res = hacerRes();
    await ctrl.serveFile(
      'logo.png',
      { user: { rol: RolUsuario.COBRADOR, id: 'u1' } },
      comoRespuesta(res),
    );
    expect(res.enviado).toBe('logo.png');
  });

  it('sirve el archivo a su propio dueño', async () => {
    const { ctrl } = controlador({
      esPublico: false,
      clienteId: null,
      usuarioId: 'u1',
    });
    const res = hacerRes();
    await ctrl.serveFile(
      'mi-foto.png',
      { user: { rol: RolUsuario.COBRADOR, id: 'u1' } },
      comoRespuesta(res),
    );
    expect(res.enviado).toBe('mi-foto.png');
  });

  it('un cobrador NO ve el documento de un cliente que no es de su ruta', async () => {
    // El cliente no aparece dentro de su alcance: cliente.findFirst devuelve null
    const { ctrl } = controlador(
      { esPublico: false, clienteId: 'c9', usuarioId: null },
      null,
    );
    const res = hacerRes();
    await ctrl.serveFile(
      'cedula-c9.jpg',
      { user: { rol: RolUsuario.COBRADOR, id: 'u1' } },
      comoRespuesta(res),
    );
    expect(res.code).toBe(404);
    expect(res.enviado).toBeNull();
  });

  it('un cobrador SÍ ve el documento de un cliente de su ruta', async () => {
    const { ctrl } = controlador(
      { esPublico: false, clienteId: 'c1', usuarioId: null },
      { id: 'c1' },
    );
    const res = hacerRes();
    await ctrl.serveFile(
      'cedula-c1.jpg',
      { user: { rol: RolUsuario.COBRADOR, id: 'u1' } },
      comoRespuesta(res),
    );
    expect(res.enviado).toBe('cedula-c1.jpg');
  });

  it('los roles de alcance amplio ven documentos de cliente', async () => {
    for (const rol of [
      RolUsuario.SUPER_ADMINISTRADOR,
      RolUsuario.ADMIN,
      RolUsuario.COORDINADOR,
      RolUsuario.CONTADOR,
    ]) {
      const { ctrl } = controlador({
        esPublico: false,
        clienteId: 'c1',
        usuarioId: null,
      });
      const res = hacerRes();
      await ctrl.serveFile(
        'doc.pdf',
        { user: { rol, id: 'x' } },
        comoRespuesta(res),
      );
      expect({ rol, enviado: res.enviado }).toEqual({
        rol,
        enviado: 'doc.pdf',
      });
    }
  });
});
