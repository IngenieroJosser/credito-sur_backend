import { comoPrisma } from '../common/testing/dobles';
import { AuditService } from './audit.service';

it('filtra por cliente y actor antes de paginar y usa los mismos filtros para el total', async () => {
  const cliente = { findMany: jest.fn().mockResolvedValue([{ id: 'c1', busquedaNorm: 'maria' }]) };
  const vacio = { findMany: jest.fn().mockResolvedValue([]) };
  const registroAuditoria = {
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValueOnce(11).mockResolvedValueOnce(20),
  };
  const db = comoPrisma({
    cliente, usuario: vacio, ruta: vacio, prestamo: vacio, producto: vacio,
    pago: vacio, gasto: vacio, registroAuditoria,
  });
  const resultado = await new AuditService(db).findAllPaginated(2, 5, { search: 'María José' });
  expect(resultado).toMatchObject({ total: 11, totalPaginas: 3, totalHoy: 20 });
  expect(cliente.findMany).toHaveBeenCalledTimes(1);
  const consulta = registroAuditoria.findMany.mock.calls[0][0];
  expect(consulta).toMatchObject({ take: 5, skip: 5, orderBy: [{ creadoEn: 'desc' }, { id: 'desc' }] });
  expect(consulta.where.AND).toHaveLength(2);
  expect(consulta.where.AND[0].OR).toContainEqual({
    entidad: { equals: 'Cliente', mode: 'insensitive' }, entidadId: { in: ['c1'] },
  });
  expect(consulta.where.AND[1].OR).toContainEqual({ usuario: { busquedaNorm: { contains: 'jose' } } });
  expect(registroAuditoria.count).toHaveBeenCalledWith({ where: consulta.where });
});
