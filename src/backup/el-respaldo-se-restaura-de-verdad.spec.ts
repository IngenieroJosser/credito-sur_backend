import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'node:child_process';
import { Client } from 'pg';
import { NotFoundException } from '@nestjs/common';
import { BackupService } from './backup.service';
import { BackupExcelService } from './backup-excel.service';
import {
  comoDependencia,
  comoPrisma,
  type DobleDePrisma,
} from '../common/testing/dobles';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));
// Se conserva el resto del módulo: `@prisma/adapter-pg` —que entra por
// `PrismaService`— importa `pg.types`, y un mock que devuelva solo `Client`
// lo deja en `undefined` y revienta al cargar el archivo.
jest.mock('pg', () => ({
  ...jest.requireActual<object>('pg'),
  Client: jest.fn(),
}));

const ejecutar = jest.mocked(execFile);
const Cliente = Client as unknown as jest.Mock;

/**
 * Un respaldo no verificado no es un respaldo (A.19).
 *
 * ── Lo que había ───────────────────────────────────────────────────────────
 *
 * `pg_restore --list` leía el catálogo del archivo y, con eso, la corrida se
 * daba por «EXITOSA». Pero el catálogo se lee SIN ejecutar una sola sentencia
 * del volcado: demuestra que el `.dump` no está truncado, no que la base se
 * levante de él. Nunca se había restaurado de verdad. Y al restaurarlo por
 * primera vez falló: la base quedaba a medias (39 de 49 tablas).
 *
 * ── Lo que se comprueba aquí ───────────────────────────────────────────────
 *
 * Que la verificación crea una base DESECHABLE, restaura ahí el volcado con
 * `pg_restore`, mira dentro (¿quedaron tantas tablas como el volcado declara?,
 * ¿hay usuarios?), y borra la base pase lo que pase —incluso si el restaurador
 * falla—. Y que la base de la aplicación no se usa nunca como destino.
 */

type Comportamiento = {
  crearBaseFalla?: boolean;
  restaurarFalla?: boolean;
  /** Cuántas entradas `TABLE` imprime `pg_restore --list`. */
  tablasDeclaradas?: number;
  /** Cuántas tablas base tiene la base ya restaurada. */
  tablasRestauradas?: number;
  usuarios?: number;
};

const estado = {
  creadas: [] as string[],
  borradas: [] as string[],
  conexionesDeMantenimiento: [] as string[],
  finalizadas: 0,
  dbDePgRestore: null as string | null,
  argsDePgRestore: [] as string[],
  comportamiento: {} as Comportamiento,
};

/**
 * Lo que `pg_restore --list` imprime para N tablas: N entradas `TABLE` más una
 * de `TABLE DATA` que NO debe contarse (son las filas, no el esquema).
 */
function listadoDeTablas(n: number): string {
  const lineas = Array.from(
    { length: n },
    (_, i) => `${100 + i}; 1259 ${16600 + i} TABLE public Tabla_${i} postgres`,
  );
  lineas.push(`9000; 0 16813 TABLE DATA public Tabla_0 postgres`);
  return lineas.join('\n');
}

describe('el respaldo se restaura de verdad en una base desechable', () => {
  const guardado = { ...process.env };
  let dir: string;
  let dump: string;
  let actualizaciones: Array<{ data: { metadata?: Record<string, unknown> } }>;

  beforeEach(() => {
    estado.creadas = [];
    estado.borradas = [];
    estado.conexionesDeMantenimiento = [];
    estado.finalizadas = 0;
    estado.dbDePgRestore = null;
    estado.argsDePgRestore = [];
    estado.comportamiento = {};

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'respaldo-verif-'));
    dump = path.join(dir, 'respaldo.dump');
    fs.writeFileSync(dump, 'volcado simulado');
    actualizaciones = [];

    process.env.DATABASE_URL =
      'postgresql://postgres:secreta@127.0.0.1:5432/credito_sur?schema=public';
    delete process.env.PG_RESTORE_URL;

    ejecutar.mockReset();
    Cliente.mockReset();

    ejecutar.mockImplementation(((
      _exe: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, salida?: { stdout: string; stderr: string }) => void,
    ) => {
      if (args[0] === '--list') {
        return cb(null, {
          stdout: listadoDeTablas(estado.comportamiento.tablasDeclaradas ?? 49),
          stderr: '',
        });
      }
      if (args[0] === '--dbname') {
        estado.argsDePgRestore = args;
        estado.dbDePgRestore = args[1];
        return cb(
          estado.comportamiento.restaurarFalla
            ? new Error('pg_restore no pudo restaurar')
            : null,
          { stdout: '', stderr: '' },
        );
      }
      cb(null, { stdout: '', stderr: '' });
    }) as typeof execFile);

    Cliente.mockImplementation((opts: { connectionString?: string }) => {
      const cs = opts?.connectionString ?? '';
      estado.conexionesDeMantenimiento.push(cs);
      return {
        connect: jest.fn().mockResolvedValue(undefined),
        end: jest.fn().mockImplementation(() => {
          estado.finalizadas++;
          return Promise.resolve();
        }),
        query: jest.fn().mockImplementation((sql: string) => {
          const b = estado.comportamiento;
          if (sql.startsWith('CREATE DATABASE')) {
            if (b.crearBaseFalla)
              return Promise.reject(new Error('no se pudo crear la base'));
            estado.creadas.push(sql);
            return Promise.resolve({ rows: [] });
          }
          if (sql.startsWith('DROP DATABASE')) {
            estado.borradas.push(sql);
            return Promise.resolve({ rows: [] });
          }
          if (sql.includes('pg_terminate_backend'))
            return Promise.resolve({ rows: [] });
          if (sql.includes('information_schema.tables')) {
            return Promise.resolve({ rows: [{ n: b.tablasRestauradas ?? 49 }] });
          }
          if (sql.includes('FROM "Usuario"')) {
            return Promise.resolve({ rows: [{ n: b.usuarios ?? 3 }] });
          }
          return Promise.resolve({ rows: [] });
        }),
      };
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...guardado };
  });

  function servicio(metadata: Record<string, unknown> = {}) {
    const prisma: Partial<DobleDePrisma> = {
      backupRun: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'run-1',
          estado: 'EXITOSO',
          filePath: dump,
          metadata: { artifacts: { dump: { path: dump } }, ...metadata },
        }),
        update: jest.fn().mockImplementation((args: unknown) => {
          actualizaciones.push(args as (typeof actualizaciones)[number]);
          return Promise.resolve({ id: 'run-1' });
        }),
      },
    };
    return new BackupService(
      comoPrisma(prisma),
      comoDependencia<BackupExcelService>({}),
    );
  }

  it('restaura en una base nueva, la inspecciona y la borra', async () => {
    const resultado = await servicio().verificarRestauracion('run-1');

    expect(resultado.verificada).toBe(true);
    expect(resultado.tablasEsperadas).toBe(49);
    expect(resultado.tablasRestauradas).toBe(49);
    expect(resultado.usuarios).toBe(3);
    expect(resultado.problemas).toEqual([]);

    // Se creó UNA base desechable y se borró una.
    expect(estado.creadas).toHaveLength(1);
    expect(estado.borradas).toHaveLength(1);
    expect(estado.creadas[0]).toMatch(/credisur_verif_/);
    // Y la que se borra es la misma que se creó.
    const nombre = estado.creadas[0].match(/"([^"]+)"/)?.[1];
    expect(estado.borradas[0]).toContain(`"${nombre}"`);

    // `pg_restore` recibió el volcado y apuntó a la base desechable, no a la de la app.
    expect(estado.argsDePgRestore).toContain('--exit-on-error');
    expect(estado.argsDePgRestore.at(-1)).toBe(dump);
    expect(estado.dbDePgRestore).toContain('credisur_verif_');
    expect(estado.dbDePgRestore).not.toContain('credito_sur');

    // La conexión de mantenimiento es «postgres», no la base de la aplicación.
    expect(estado.conexionesDeMantenimiento[0]).toContain('/postgres');
    expect(estado.conexionesDeMantenimiento[0]).not.toContain('schema=public');

    // El resultado queda guardado en la corrida, sin pisar lo que ya había.
    const meta = actualizaciones.at(-1)?.data.metadata;
    expect(meta).toMatchObject({ restauracion: { verificada: true } });
    expect(meta).toHaveProperty('artifacts');
  });

  it('si la restauración falla, lo dice y borra la base igual', async () => {
    estado.comportamiento.restaurarFalla = true;

    const resultado = await servicio().verificarRestauracion('run-1');

    expect(resultado.verificada).toBe(false);
    expect(resultado.problemas.join(' ')).toMatch(/restaur/i);
    // Lo que más importa: la base desechable NO se queda huérfana.
    expect(estado.creadas).toHaveLength(1);
    expect(estado.borradas).toHaveLength(1);
    // Y la conexión de mantenimiento se cerró.
    expect(estado.finalizadas).toBeGreaterThanOrEqual(1);
  });

  it('una restauración incompleta no cuenta como restaurada', async () => {
    // El volcado declara 49 tablas pero solo entraron 39: el esquema quedó a
    // medias, como pasó de verdad al restaurar por primera vez.
    estado.comportamiento.tablasDeclaradas = 49;
    estado.comportamiento.tablasRestauradas = 39;

    const resultado = await servicio().verificarRestauracion('run-1');

    expect(resultado.verificada).toBe(false);
    expect(resultado.tablasRestauradas).toBe(39);
    expect(resultado.problemas[0]).toMatch(/39/);
    expect(resultado.problemas[0]).toMatch(/49/);
    // La base desechable se borra igual.
    expect(estado.borradas).toHaveLength(1);
  });

  it('un volcado que ya no está en el disco se rechaza sin crear ninguna base', async () => {
    fs.rmSync(dump);

    await expect(
      servicio().verificarRestauracion('run-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(estado.creadas).toHaveLength(0);
    expect(estado.conexionesDeMantenimiento).toHaveLength(0);
  });
});
