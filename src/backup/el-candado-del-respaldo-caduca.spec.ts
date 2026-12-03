import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConflictException } from '@nestjs/common';
import { BackupService } from './backup.service';
import {
  comoDependencia,
  comoPrisma,
  type DobleDePrisma,
} from '../common/testing/dobles';
import type { BackupExcelService } from './backup-excel.service';

/**
 * El candado del respaldo caduca, y un fallo no lo deja puesto.
 *
 * ── Lo que pasaba, medido ─────────────────────────────────────────────────
 *
 * `POST /backup/run` creaba la fila `EN_PROCESO` y DESPUES hacia los dos
 * `mkdir`, que estaban FUERA del `try` que marca la fila como FALLIDO. Con la
 * carpeta por omision -`/app/backups`, que es de root mientras el proceso
 * corre como `credisur`- el `mkdir` lanzaba `EACCES`, la peticion devolvia un
 * 500 con un codigo opaco, y la fila se quedaba `EN_PROCESO` para siempre.
 *
 * A partir de ahi, TODOS los intentos daban 409 «Ya hay un backup en
 * ejecucion», y desde la aplicacion no habia forma de desatascarlo: hubo que
 * borrar la fila en la base a mano, dos veces, para poder seguir midiendo.
 *
 * El mismo candado se queda puesto cuando el proceso muere a mitad, que es lo
 * que pasa de verdad: el camino del Excel agota el heap de V8 (258 MB) y mata
 * el proceso a los 23 segundos con la base de prueba. Eso sigue sin arreglar y
 * esta escrito en `docs/despliegue-de-estabilizacion.md`.
 */

function servicio(prisma: Partial<DobleDePrisma>) {
  return new BackupService(
    comoPrisma(prisma),
    comoDependencia<BackupExcelService>({
      exportSnapshotToXlsx: jest.fn().mockResolvedValue(null),
    }),
  );
}

const HORA = 60 * 60 * 1000;

describe('el candado del respaldo', () => {
  const antes = process.env.BACKUP_DIR;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DATABASE_URL = 'postgresql://x/y';
  });
  afterEach(() => {
    if (antes === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = antes;
  });

  it('un respaldo reciente SI bloquea: dos a la vez se pisan el archivo', async () => {
    const prisma = {
      backupRun: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'r1', estado: 'EN_PROCESO' }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn(),
      },
    };
    await expect(
      servicio(prisma as unknown as Partial<DobleDePrisma>).runManualBackup(),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.backupRun.create).not.toHaveBeenCalled();
  });

  it('la consulta del candado solo mira la ultima hora', async () => {
    const prisma = {
      backupRun: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockRejectedValue(new Error('corta aqui')),
      },
    };
    await servicio(prisma as unknown as Partial<DobleDePrisma>)
      .runManualBackup()
      .catch(() => undefined);

    const consulta = prisma.backupRun.findFirst.mock.calls[0][0];
    expect(consulta.where.estado).toBe('EN_PROCESO');
    const desde = consulta.where.startedAt?.gte as Date;
    expect(desde).toBeInstanceOf(Date);
    // Una hora hacia atras, con holgura para el tiempo que tarda la prueba.
    const antiguedad = Date.now() - desde.getTime();
    expect(antiguedad).toBeGreaterThan(HORA - 5000);
    expect(antiguedad).toBeLessThan(HORA + 5000);
  });

  it('las filas colgadas de mas de una hora se cierran como FALLIDO', async () => {
    const prisma = {
      backupRun: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        create: jest.fn().mockRejectedValue(new Error('corta aqui')),
      },
    };
    await servicio(prisma as unknown as Partial<DobleDePrisma>)
      .runManualBackup()
      .catch(() => undefined);

    const cierre = prisma.backupRun.updateMany.mock.calls[0][0];
    expect(cierre.where.estado).toBe('EN_PROCESO');
    expect(cierre.where.startedAt?.lt).toBeInstanceOf(Date);
    expect(cierre.data.estado).toBe('FALLIDO');
    expect(cierre.data.finishedAt).toBeInstanceOf(Date);
    // Con su motivo escrito: una fila FALLIDO sin motivo no se puede diagnosticar.
    expect(String(cierre.data.error)).toContain('EN_PROCESO');
  });

  it('si no se puede crear la carpeta, la fila se cierra en vez de quedarse puesta', async () => {
    /*
     * El corazon del asunto. `BACKUP_DIR` apunta a una ruta imposible, el
     * `mkdir` falla, y lo que se comprueba es que la fila que ya se habia
     * creado se MARCA, en vez de quedarse bloqueando los intentos futuros.
     */
    /*
     * La carpeta se apunta DENTRO de un archivo que existe, para que el
     * `mkdir` falle en cualquier sistema. El primer intento de esta prueba
     * usaba `/proc/...`, que en Linux no se puede crear pero en Windows -donde
     * corre Jest aqui- es una ruta normal: la prueba pasaba por OTRO camino
     * (el doble del Excel devolviendo null) y, comprobada al reves, NO cazaba
     * el defecto. Es la leccion de siempre: la comprobacion al reves es la que
     * dice si la prueba mira.
     */
    const archivo = path.join(
      os.tmpdir(),
      `no-es-carpeta-${process.pid}-${Date.now()}.txt`,
    );
    fs.writeFileSync(archivo, 'esto es un archivo, no una carpeta');
    process.env.BACKUP_DIR = path.join(archivo, 'respaldos');
    const actualizaciones: unknown[] = [];
    const prisma = {
      backupRun: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({ id: 'r9' }),
        update: jest.fn().mockImplementation((args: unknown) => {
          actualizaciones.push(args);
          return Promise.resolve({ id: 'r9' });
        }),
      },
    };

    await servicio(prisma as unknown as Partial<DobleDePrisma>)
      .runManualBackup()
      .catch(() => undefined);

    expect(prisma.backupRun.create).toHaveBeenCalled();
    expect(actualizaciones.length).toBeGreaterThan(0);
    const datos = (
      actualizaciones[0] as { data: { estado: string; finishedAt: unknown } }
    ).data;
    expect(datos.estado).toBe('FALLIDO');
    expect(datos.finishedAt).toBeInstanceOf(Date);
    // Y el motivo tiene que nombrar el fallo de la CARPETA, no otro error que
    // pase por aqui de rebote: eso es lo que distingue este camino.
    const crudo = (actualizaciones[0] as { data: { error?: unknown } }).data
      .error;
    const motivo = typeof crudo === 'string' ? crudo : JSON.stringify(crudo);
    expect(motivo).toMatch(/ENOTDIR|EEXIST|ENOENT|EACCES|no es un directorio/i);
  });
});
