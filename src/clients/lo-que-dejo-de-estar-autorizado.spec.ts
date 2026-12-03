import { ClientsService } from './clients.service';
import { RolUsuario } from '@prisma/client';
import { comoPrisma, type DobleDePrisma } from '../common/testing/dobles';

/**
 * Un registro puede dejar de estar autorizado SIN haber sido borrado.
 *
 * ── El caso ───────────────────────────────────────────────────────────────
 *
 * El delta (`GET /clients?desde=`) sabe decir dos cosas: «esto cambió» y
 * «esto se borró». Un cliente que se reasigna a otra ruta no es ninguna de
 * las dos: sale del alcance del cobrador anterior, por lo que deja de
 * aparecer en su delta, y nunca se borra. Su nombre, dirección, teléfono y
 * deuda se quedan en ese teléfono indefinidamente.
 *
 * Y el servidor no puede avisarlo por su cuenta: al cambiar el cobrador de
 * una ruta, las filas de `asignaciones_rutas` pasan a apuntar al NUEVO
 * cobrador, así que del anterior no queda rastro que consultar. La
 * comprobación fiable es al revés —el dispositivo pregunta qué le
 * corresponde y borra el resto—, y eso es `GET /clients/ids-autorizados`.
 *
 * ── Lo que fijan estas pruebas ────────────────────────────────────────────
 *
 * Que la lista de ids salga del MISMO alcance que gobierna todas las demás
 * lecturas. Si algún día `collectorClientScope` cambia y esta consulta no,
 * la poda del dispositivo borraría lo que sí está autorizado —o peor,
 * conservaría lo que no—.
 */

function servicio() {
  const findMany = jest.fn().mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]);
  const doble: Partial<DobleDePrisma> = {
    cliente: { findMany },
  };
  // Las otras cuatro dependencias no se tocan en este metodo: va solo a la
  // base. Si manana si se tocan, esta prueba revienta y hay que decir con que.
  const svc = new ClientsService(
    comoPrisma(doble) as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  return { svc, findMany };
}

describe('GET /clients/ids-autorizados', () => {
  it('el COBRADOR solo recibe los ids de su ruta', async () => {
    const { svc, findMany } = servicio();

    await svc.idsAutorizados({ id: 'cob-1', rol: RolUsuario.COBRADOR });

    const where = findMany.mock.calls[0][0].where;
    expect(where.eliminadoEn).toBeNull();
    /*
     * Las DOS ramas del `OR` importan: la asignación puede llevar el cobrador
     * escrito encima (`cobradorId`) o heredarlo de la ruta
     * (`ruta.cobradorId`). Con una sola, media cartera legítima se borraría
     * del dispositivo en la primera poda.
     */
    expect(where.asignacionesRuta).toEqual({
      some: {
        activa: true,
        OR: [{ cobradorId: 'cob-1' }, { ruta: { cobradorId: 'cob-1' } }],
      },
    });
  });

  it('el SUPERVISOR solo recibe los de las rutas que lleva', async () => {
    const { svc, findMany } = servicio();

    await svc.idsAutorizados({ id: 'sup-1', rol: RolUsuario.SUPERVISOR });

    expect(findMany.mock.calls[0][0].where.asignacionesRuta).toEqual({
      some: { activa: true, ruta: { supervisorId: 'sup-1' } },
    });
  });

  it('el administrador no queda acotado, pero los borrados siguen fuera', async () => {
    const { svc, findMany } = servicio();

    await svc.idsAutorizados({ id: 'adm-1', rol: RolUsuario.ADMIN });

    const where = findMany.mock.calls[0][0].where;
    expect(where.asignacionesRuta).toBeUndefined();
    expect(where.eliminadoEn).toBeNull();
  });

  it('solo pide ids: la poda no puede costar la cartera entera', async () => {
    /*
     * Esto se llama en cada sincronización. Con un `select` ancho, la poda
     * costaría otra descarga completa y el arreglo saldría más caro que el
     * defecto.
     */
    const { svc, findMany } = servicio();

    await svc.idsAutorizados({ id: 'cob-1', rol: RolUsuario.COBRADOR });

    expect(findMany.mock.calls[0][0].select).toEqual({ id: true });
  });

  it('devuelve los ids, su total y cuándo se generó', async () => {
    const { svc } = servicio();

    const r = await svc.idsAutorizados({
      id: 'cob-1',
      rol: RolUsuario.COBRADOR,
    });

    expect(r.ids).toEqual(['c1', 'c2']);
    expect(r.total).toBe(2);
    // La marca de tiempo deja ver, desde el dispositivo, contra qué foto se
    // podó: sin ella una poda con una lista vieja no se distingue de una
    // poda correcta.
    expect(Date.parse(r.generadoEn)).not.toBeNaN();
  });

  it('sin actor no se inventa un alcance abierto para un cobrador', async () => {
    /*
     * Al revés: `collectorClientScope` devuelve `{}` cuando no hay `actor.id`.
     * Eso es correcto para un admin, pero quiere decir que la autorización la
     * pone el guard del controlador, no esta consulta. La prueba lo deja
     * escrito para que nadie llame a este método sin actor creyendo que
     * filtra.
     */
    const { svc, findMany } = servicio();

    await svc.idsAutorizados(null);

    expect(findMany.mock.calls[0][0].where.asignacionesRuta).toBeUndefined();
  });
});
