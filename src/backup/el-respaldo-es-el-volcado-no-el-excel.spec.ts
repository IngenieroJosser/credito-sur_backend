import * as os from 'os';
import * as path from 'path';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { BackupService } from './backup.service';
import { BackupExcelService } from './backup-excel.service';
import {
  comoDependencia,
  comoPrisma,
  type DobleDePrisma,
} from '../common/testing/dobles';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));
const ejecutar = jest.mocked(execFile);

/**
 * Lo que hace que un respaldo sea un respaldo es el VOLCADO, no el Excel.
 *
 * ── Lo que decía el código, literal ───────────────────────────────────────
 *
 *     // El backup es EXITOSO si el Excel se generó. El dump SQL es opcional:
 *     // si pg_dump no está instalado se registra como advertencia pero no falla.
 *
 * Y `pg_dump` NO estaba instalado en la imagen —comprobado dentro del
 * contenedor: `sh: pg_dump: not found`—. Así que cada corrida quedaba marcada
 * EXITOSO, con una hoja de cálculo de dieciséis pestañas y nada con lo que
 * devolver la base a su sitio. Eso no es un respaldo degradado: es no tener
 * respaldo y creerlo.
 *
 * Y al revés: el Excel se cae por memoria —el camino que mataba el proceso— y
 * eso no puede tirar un respaldo que sí tiene su volcado.
 */

type FilaActualizada = {
  estado: string;
  error: string | null;
  filePath: string | null;
  metadata?: { artifacts?: { xlsx?: Record<string, unknown> } };
};

function montar(opciones: {
  excel: unknown;
  dumpFunciona: boolean;
  catalogoLegible?: boolean;
}) {
  const actualizaciones: FilaActualizada[] = [];
  const prisma: Partial<DobleDePrisma> = {
    backupRun: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'run-1' }),
      update: jest
        .fn()
        .mockImplementation((args: { data: FilaActualizada }) => {
          actualizaciones.push(args.data);
          return Promise.resolve({ id: 'run-1', ...args.data });
        }),
    },
  };

  const exportar = jest.fn().mockResolvedValue(opciones.excel);
  const servicio = new BackupService(
    comoPrisma(prisma),
    comoDependencia<BackupExcelService>({ exportSnapshotToXlsx: exportar }),
  );
  ejecutar.mockImplementation(((
    _exe: string,
    args: string[],
    _options: unknown,
    callback: (err: Error | null) => void,
  ) => {
    if (args[0] === '--list') {
      callback(
        opciones.catalogoLegible === false
          ? new Error('Archivo ilegible')
          : null,
      );
    } else {
      writeFileSync(args[args.indexOf('--file') + 1], 'volcado simulado');
      callback(opciones.dumpFunciona ? null : new Error('Error simulado'));
    }
  }) as typeof execFile);
  return { servicio, actualizaciones, exportar };
}

describe('el respaldo vale por su volcado SQL', () => {
  const guardado = { ...process.env };

  beforeEach(() => {
    ejecutar.mockReset();
    process.env.DATABASE_URL =
      'postgresql://postgres:postgres@127.0.0.1:5434/credito_sur_test';
    process.env.BACKUP_DIR = mkdtempSync(
      path.join(os.tmpdir(), 'respaldo-prueba-'),
    );
    process.env.CREDISUR_ENTORNO = 'pruebas';
    process.env.BACKUP_XLSX_EXPERIMENTAL = '1';
  });

  afterEach(() => {
    rmSync(process.env.BACKUP_DIR!, { recursive: true, force: true });
    process.env = { ...guardado };
  });

  it('sin volcado, el respaldo es FALLIDO aunque el Excel saliera perfecto', async () => {
    /*
     * Este es el caso que ocurría en la imagen real: Excel completo, pg_dump
     * ausente. Antes: EXITOSO. Ahora: FALLIDO, y el motivo lo dice.
     */
    const { servicio, actualizaciones } = montar({
      dumpFunciona: false,
      excel: {
        filePath: '/app/backups/respaldo.xlsx',
        fileSize: 2_400_000,
        sheets: { Clientes: 5000, Pagos: 64000 },
      },
    });
    await servicio.runManualBackup();

    const fila = actualizaciones.at(-1)!;
    expect(fila.estado).toBe('FALLIDO');
    expect(fila.error).toMatch(/no se gener/i);
    // Y dice por qué importa, para quien lee el historial sin saber del tema.
    expect(fila.error).toMatch(/restaura la base/i);
    expect(fila.filePath).toBeNull();
  });

  it('el Excel omitido por memoria NO tira el respaldo, y queda escrito por qué', async () => {
    const { servicio, actualizaciones } = montar({
      dumpFunciona: true,
      excel: {
        omitida: true,
        motivo:
          'El Excel de respaldo se detuvo en 190 MB de heap, con el tope del proceso en 258 MB. Hojas completadas: Clientes, Créditos.',
        hojasHechas: ['Clientes', 'Créditos'],
        heapUsadoMB: 190,
        topeDeHeapMB: 258,
      },
    });

    await servicio.runManualBackup();

    const fila = actualizaciones.at(-1)!;
    expect(fila.estado).toBe('EXITOSO');
    expect(fila.error).toMatch(/Excel omitido/);
    expect(fila.error).toMatch(/258 MB/);

    const xlsx = fila.metadata?.artifacts?.xlsx;
    expect(xlsx).toMatchObject({
      skipped: true,
      hojasHechas: ['Clientes', 'Créditos'],
      heapUsadoMB: 190,
      topeDeHeapMB: 258,
    });
  });

  it('un Excel que ni se pudo hacer se distingue de uno omitido a propósito', async () => {
    const { servicio, actualizaciones } = montar({
      dumpFunciona: true,
      excel: null,
    });

    await servicio.runManualBackup();

    const fila = actualizaciones.at(-1)!;
    expect(fila.error).toMatch(/No se pudo generar la hoja/);
    expect(fila.metadata?.artifacts?.xlsx).toMatchObject({ skipped: true });
  });

  it('no intenta construir el Excel en producción ni con el opt-in experimental', async () => {
    process.env.NODE_ENV = 'production';
    const { servicio, actualizaciones, exportar } = montar({
      dumpFunciona: true,
      excel: null,
    });
    await servicio.runManualBackup();
    expect(exportar).not.toHaveBeenCalled();
    expect(actualizaciones.at(-1)?.estado).toBe('EXITOSO');
    expect(actualizaciones.at(-1)?.metadata?.artifacts?.xlsx?.reason).toMatch(
      /desactivada/,
    );
  });

  it('no publica un volcado que pg_restore no puede leer', async () => {
    const { servicio, actualizaciones, exportar } = montar({
      dumpFunciona: true,
      catalogoLegible: false,
      excel: null,
    });
    await servicio.runManualBackup();
    expect(exportar).not.toHaveBeenCalled();
    expect(actualizaciones.at(-1)).toMatchObject({
      estado: 'FALLIDO',
      filePath: null,
    });
  });
});

/**
 * El punto de control del heap.
 *
 * Medido en un contenedor con los límites de Render y la base de pruebas: la
 * exportación mataba el proceso a los 23 segundos con `exit=139`,
 * `oom=false` y «Reached heap limit». Así que ahora hay un control entre hoja
 * y hoja, que es el único sitio donde parar sirve de algo: el archivo se
 * escribe al final, de modo que abortar ahí no puede dejar un Excel a medias
 * haciéndose pasar por completo.
 */
describe('la exportacion se para antes de matar el proceso', () => {
  function servicioDeExcel() {
    return new BackupExcelService(comoPrisma({}));
  }

  it('por debajo del umbral, anota la hoja y sigue', () => {
    const servicio = servicioDeExcel();
    const anotar = servicio as unknown as {
      anotarHoja: (s: Record<string, number>, n: string, f: number) => void;
      medirElHeap: () => { usadoMB: number; topeMB: number };
    };

    // El heap de verdad de este proceso, que en una prueba está holgado.
    const { usadoMB, topeMB } = anotar.medirElHeap();
    expect(usadoMB).toBeLessThan(topeMB * 0.72);

    const hojas: Record<string, number> = {};
    expect(() => anotar.anotarHoja(hojas, 'Clientes', 5000)).not.toThrow();
    expect(hojas).toEqual({ Clientes: 5000 });
  });

  it('por encima del umbral corta, y dice las hojas y las dos cifras', () => {
    const servicio = servicioDeExcel();
    const interno = servicio as unknown as {
      anotarHoja: (s: Record<string, number>, n: string, f: number) => void;
      medirElHeap: () => { usadoMB: number; topeMB: number };
    };

    // El defecto puesto a mano: el heap ya pasado del 72 % del tope.
    jest
      .spyOn(interno, 'medirElHeap')
      .mockReturnValue({ usadoMB: 200, topeMB: 258 });

    const hojas: Record<string, number> = { Clientes: 5000 };
    let error: unknown;
    try {
      interno.anotarHoja(hojas, 'Cuotas', 168000);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(Error);
    const mensaje = (error as Error).message;
    expect(mensaje).toContain('200 MB');
    expect(mensaje).toContain('258 MB');
    expect(mensaje).toContain('Clientes');
    expect(mensaje).toContain('Cuotas');

    // La hoja igual queda anotada: se para DESPUES de contarla, para que el
    // historial diga hasta donde llego.
    expect(hojas.Cuotas).toBe(168000);
  });

  it('la exportacion devuelve «omitida» en vez de lanzar', async () => {
    /*
     * Importa que sea un resultado y no una excepción: el respaldo puede ser
     * válido sin Excel, y si esto lanzara, el `catch` de arriba marcaría
     * FALLIDO un respaldo que tiene su volcado.
     */
    const servicio = servicioDeExcel();
    const interno = servicio as unknown as {
      construirElLibro: (ruta: string) => Promise<unknown>;
    };
    jest.spyOn(interno, 'construirElLibro').mockImplementation(() => {
      const anotar = servicio as unknown as {
        anotarHoja: (s: Record<string, number>, n: string, f: number) => void;
        medirElHeap: () => { usadoMB: number; topeMB: number };
      };
      jest
        .spyOn(anotar, 'medirElHeap')
        .mockReturnValue({ usadoMB: 210, topeMB: 258 });
      anotar.anotarHoja({}, 'Clientes', 5000);
      return Promise.resolve(null);
    });

    const resultado = await servicio.exportSnapshotToXlsx('/tmp/da-igual.xlsx');

    expect(resultado).toMatchObject({
      omitida: true,
      heapUsadoMB: 210,
      topeDeHeapMB: 258,
      hojasHechas: ['Clientes'],
    });
  });
});
