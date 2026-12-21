import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { objetoDeJson } from '../common/json.util';
import { codigoDeError, mensajeDeError } from '../common/error.util';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Client } from 'pg';
import { BackupExcelService, ExportOmitida } from './backup-excel.service';
import { formatBogotaOffsetIso } from '../utils/date-utils';

const execFileAsync = promisify(execFile);

/**
 * Cuántas tablas base quedaron en la base restaurada.
 *
 * Se compara con las que el propio volcado declara (ver
 * `tablasQueDeclaraElVolcado`): así la comprobación de completitud no depende
 * de una lista de nombres escrita a mano —el modelo `Cuota` se mapea a la tabla
 * `cuotas`, y una migración los cambia—.
 */
const CONSULTA_TABLAS = `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;

/** Cuántos usuarios tiene la base restaurada, para distinguir «restauró» de «restauró vacío». */
const CONSULTA_USUARIOS = 'SELECT count(*)::int AS n FROM "Usuario"';

/**
 * ¿La exportación del Excel se omitió por memoria?
 *
 * Va como función y no como un `in` suelto para que TypeScript reduzca el tipo
 * en las dos ramas: con el `in` inline, la rama del éxito seguía siendo la
 * unión entera y había que repetir comprobaciones.
 */
function seOmitioElExcel(
  resultado: Awaited<
    ReturnType<BackupExcelService['exportSnapshotToXlsx']>
  > | null,
): resultado is ExportOmitida {
  return !!resultado && typeof resultado === 'object' && 'omitida' in resultado;
}

@Injectable()
export class BackupService {
  private readonly logger = new Logger(BackupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly backupExcelService: BackupExcelService,
  ) {}

  private getBackupDir(): string {
    return process.env.BACKUP_DIR || join(process.cwd(), 'backups');
  }

  private getPgDumpPath(): string {
    return process.env.PG_DUMP_PATH || 'pg_dump';
  }

  private getPgRestorePath(): string {
    if (process.env.PG_RESTORE_PATH) return process.env.PG_RESTORE_PATH;
    const dump = this.getPgDumpPath();
    return join(
      dirname(dump),
      /\.exe$/i.test(basename(dump)) ? 'pg_restore.exe' : 'pg_restore',
    );
  }

  private static excelExperimentalHabilitado() {
    return (
      process.env.NODE_ENV !== 'production' &&
      process.env.CREDISUR_ENTORNO === 'pruebas' &&
      process.env.BACKUP_XLSX_EXPERIMENTAL === '1'
    );
  }

  /**
   * Lo que se sabe de `pg_dump` en ESTA maquina, averiguado una sola vez.
   *
   * Se cachea por proceso a proposito: el binario no puede aparecer ni
   * desaparecer sin un despliegue nuevo, y un despliegue arranca otro proceso.
   */
  private pgDump: {
    disponible: boolean;
    version: string | null;
    error: string | null;
  } | null = null;

  /**
   * ¿Esta `pg_dump` donde el servicio lo busca?
   *
   * ── Por que esto vive en la API ────────────────────────────────────────────
   *
   * Porque es la unica forma de averiguarlo. La consola (shell) de Render es de
   * pago, asi que nadie puede entrar a escribir `pg_dump --version`; y la otra
   * via era generar un respaldo entero -escribiendo un Excel y una fila en
   * `BackupRun`- solo para leer el mensaje de error. Esto lo contesta sin
   * escribir nada: ejecuta `--version`, que no toca la base de datos.
   *
   * Lo consulta `GET /backup/status`, que es lo que pide la pantalla de
   * respaldos al abrirse. Asi el dueño lo ve sin pedirle nada a nadie.
   */
  private async comprobarPgDump() {
    if (this.pgDump) return this.pgDump;

    try {
      const { stdout } = await execFileAsync(
        this.getPgDumpPath(),
        ['--version'],
        // Un tope corto: la pantalla espera esta respuesta. Si el binario no
        // esta, `execFile` falla con ENOENT en el acto; el tope es para el caso
        // raro de un ejecutable que se quede colgado.
        { timeout: 10_000 },
      );
      this.pgDump = {
        disponible: true,
        version: String(stdout).trim() || null,
        error: null,
      };
    } catch (err) {
      this.pgDump = {
        disponible: false,
        version: null,
        error:
          codigoDeError(err) === 'ENOENT'
            ? `No se encontró pg_dump en «${this.getPgDumpPath()}». Sin el volcado de PostgreSQL no hay respaldo restaurable. Se configura con PG_DUMP_PATH.`
            : mensajeDeError(err, 'No se pudo ejecutar pg_dump'),
      };
    }

    return this.pgDump;
  }

  private buildBackupFilePath(runId: string): string {
    const iso = formatBogotaOffsetIso(new Date()).replace(/[:.]/g, '-');
    return join(this.getBackupDir(), `backup_${iso}_${runId}.dump`);
  }

  private buildExcelFilePath(runId: string): string {
    const iso = formatBogotaOffsetIso(new Date()).replace(/[:.]/g, '-');
    return join(this.getBackupDir(), `backup_${iso}_${runId}.xlsx`);
  }

  private async ensureDir(path: string) {
    await mkdir(path, { recursive: true });
  }

  async getStatus() {
    const [last, pgDump] = await Promise.all([
      this.prisma.backupRun.findFirst({
        orderBy: { startedAt: 'desc' },
      }),
      this.comprobarPgDump(),
    ]);

    return {
      config: {
        enabled: !!process.env.DATABASE_URL,
        backupDir: this.getBackupDir(),
        pgDumpPath: this.getPgDumpPath(),
        /*
         * Si el volcado SQL se puede generar en ESTA maquina, comprobado de
         * verdad y no deducido de la variable de entorno. Sin esto la pantalla
         * solo podia decir «la ruta configurada es pg_dump», que no es lo
         * mismo que «pg_dump esta ahi».
         */
        pgDumpDisponible: pgDump.disponible,
        pgDumpVersion: pgDump.version,
        pgDumpError: pgDump.error,
        excelExperimentalHabilitado:
          BackupService.excelExperimentalHabilitado(),
      },
      lastRun: last,
    };
  }

  async getHistory(limit = 20) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const items = await this.prisma.backupRun.findMany({
      orderBy: { startedAt: 'desc' },
      take: safeLimit,
    });
    return { items };
  }

  async getArtifactPath(id: string, type: 'dump' | 'xlsx') {
    const run = await this.prisma.backupRun.findUnique({
      where: { id },
    });

    if (!run || run.estado !== 'EXITOSO') {
      throw new NotFoundException('Backup no encontrado');
    }

    const baseDir = this.getBackupDir();
    // `metadata` es una columna Json: puede no ser un objeto.
    const artifacts = objetoDeJson(objetoDeJson(run?.metadata).artifacts) as {
      dump?: { path?: string };
      xlsx?: { path?: string };
    };

    const dumpPath =
      artifacts?.dump?.path ||
      (run.filePath?.endsWith('.dump') ? run.filePath : undefined);
    const xlsxPath = artifacts?.xlsx?.path;

    const path = type === 'dump' ? dumpPath : xlsxPath;
    if (!path) {
      throw new NotFoundException('Artefacto no disponible para este backup');
    }

    return {
      path: String(path),
      baseDir,
      contentType:
        type === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/octet-stream',
    };
  }

  async runManualBackup() {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new BadRequestException('DATABASE_URL no está configurada');
    }

    /*
     * El candado, con fecha de caducidad.
     *
     * ── Lo que pasaba ─────────────────────────────────────────────────────
     *
     * Esta consulta buscaba cualquier fila `EN_PROCESO`, sin mirar de cuándo
     * era. Una fila que se queda así -porque el proceso murió a mitad, o
     * porque falló antes de entrar al `try` que la marca- bloquea el respaldo
     * PARA SIEMPRE, y desde la aplicación no hay forma de desatascarlo: hay
     * que entrar a la base a mano.
     *
     * Visto los dos: con `BACKUP_DIR` apuntando a una carpeta no escribible,
     * el `mkdir` fallaba fuera del `try` y dejaba la fila puesta; y el camino
     * del Excel agota el heap y mata el proceso a los 23 segundos, que deja
     * la fila igual.
     *
     * ── Por qué una hora ──────────────────────────────────────────────────
     *
     * Medido: el respaldo de la base de prueba (168.000 cuotas, 64.000 pagos)
     * muere a los 23 segundos; cuando no muere, es cuestión de minutos. Una
     * hora es dos órdenes de magnitud por encima, así que no puede cortar un
     * respaldo que de verdad esté corriendo, y a la vez desatasca solo el
     * candado de un proceso que ya no existe.
     *
     * El de menos de una hora SIGUE bloqueando: dos respaldos a la vez
     * escriben el mismo archivo y se pisan.
     */
    const HORA_MS = 60 * 60 * 1000;
    const running = await this.prisma.backupRun.findFirst({
      where: {
        estado: 'EN_PROCESO',
        startedAt: { gte: new Date(Date.now() - HORA_MS) },
      },
      orderBy: { startedAt: 'desc' },
    });

    if (running) {
      throw new ConflictException('Ya hay un backup en ejecución');
    }

    // Y las que quedaron colgadas se cierran, para que el historial no diga
    // que hay un respaldo corriendo desde hace tres días.
    const colgadas = await this.prisma.backupRun.updateMany({
      where: {
        estado: 'EN_PROCESO',
        startedAt: { lt: new Date(Date.now() - HORA_MS) },
      },
      data: {
        estado: 'FALLIDO',
        finishedAt: new Date(),
        error:
          'Quedó EN_PROCESO más de una hora: el proceso que lo inició ya no existe.',
      },
    });
    if (colgadas.count) {
      this.logger.warn(
        `[backup] ${colgadas.count} respaldo(s) quedaron colgados y se cerraron como FALLIDO`,
      );
    }

    const startedAt = new Date();
    const run = await this.prisma.backupRun.create({
      data: {
        tipo: 'MANUAL',
        destino: 'LOCAL',
        estado: 'EN_PROCESO',
        startedAt,
      },
    });

    const filePath = this.buildBackupFilePath(run.id);
    const temporal = filePath + '.partial';
    const excelPath = this.buildExcelFilePath(run.id);

    try {
      // Crear las carpetas va DENTRO del `try`. Estaba fuera, y por eso un
      // `EACCES` sobre la carpeta de respaldos dejaba la fila `EN_PROCESO` sin
      // cerrar: el `catch` que la marca como FALLIDO ni se ejecutaba. Calcular
      // las rutas sí va fuera, porque el `catch` las nombra.
      await this.ensureDir(dirname(filePath));

      const startedMs = Date.now();

      const dumpStartedMs = Date.now();
      let dumpInfo: { path: string; size: number; elapsedMs: number } | null =
        null;
      let dumpError: { message: string; hint?: string } | null = null;

      try {
        const conexion = new URL(databaseUrl);
        // libpq no reconoce los parámetros del cliente Prisma.
        for (const parametro of [
          'schema',
          'connection_limit',
          'pool_timeout',
          'pgbouncer',
        ]) {
          conexion.searchParams.delete(parametro);
        }
        const password = decodeURIComponent(conexion.password);
        conexion.password = '';
        const comando = this.getPgDumpPath();
        const args = [
          '--format=c',
          '--no-password',
          '--file',
          temporal,
          conexion.href,
        ];
        await execFileAsync(comando, args, {
          timeout: 15 * 60 * 1000,
          maxBuffer: 1024 * 1024,
          env: {
            ...process.env,
            ...(password ? { PGPASSWORD: password } : {}),
          },
        });
        const info = await stat(temporal);
        if (info.size === 0)
          throw new InternalServerErrorException(
            'El volcado de PostgreSQL está vacío.',
          );
        await execFileAsync(this.getPgRestorePath(), ['--list', temporal], {
          timeout: 60_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        await rename(temporal, filePath);
        dumpInfo = {
          path: filePath,
          size: Number(info.size),
          elapsedMs: Date.now() - dumpStartedMs,
        };
      } catch (err) {
        const codigo = codigoDeError(err);
        // Node incluye la linea de comandos completa en el mensaje de error.
        const message =
          'pg_dump no terminó o pg_restore no pudo leer el archivo.';
        const hint =
          codigo === 'ENOENT'
            ? 'No se encontró pg_dump o pg_restore. Revisa PG_DUMP_PATH y PG_RESTORE_PATH.'
            : undefined;
        dumpError = { message, hint };
        this.logger.warn(`[backup] dump falló: ${hint ?? message}`);
        await rm(temporal, { force: true }).catch(() => {
          this.logger.warn('[backup] No se pudo retirar el archivo parcial.');
        });
      }

      const excelStartedMs = Date.now();
      const razonExcel = !dumpInfo
        ? 'No se generó Excel porque el volcado no se pudo validar.'
        : !BackupService.excelExperimentalHabilitado()
          ? 'Exportación completa en Excel desactivada por seguridad de memoria. Descarga el volcado de PostgreSQL.'
          : null;
      const excel = razonExcel
        ? null
        : await this.backupExcelService
            .exportSnapshotToXlsx(excelPath)
            .catch(() => {
              this.logger.warn(
                '[backup] Falló la exportación experimental en Excel.',
              );
              return null;
            });
      const excelOmitido = seOmitioElExcel(excel) ? excel : null;
      const excelHecho = seOmitioElExcel(excel) ? null : excel;

      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();

      /*
       * ── Qué hace que un respaldo sea EXITOSO ───────────────────────────
       *
       * El volcado de `pg_dump`. Y punto: es lo único con lo que se puede
       * devolver la base al estado en que estaba.
       *
       * Aquí decía exactamente lo contrario —«El backup es EXITOSO si el Excel
       * se generó. El dump SQL es opcional»— así que una corrida sin
       * `pg_dump` instalado, que es lo que pasaba en esta imagen, quedaba
       * marcada EXITOSO con una hoja de cálculo bonita y NADA con lo que
       * restaurar. El día que haga falta, eso no es un respaldo degradado: es
       * no tener respaldo y creer que sí.
       *
       * El Excel es un extra para consultar a mano. Que falte —porque no cabe
       * en memoria— rebaja el respaldo a «EXITOSO con advertencia», no a
       * fallido.
       */
      const hayConQueRestaurar = !!dumpInfo;
      /*
       * Lo del Excel se guarda SIEMPRE, también cuando el respaldo sale
       * FALLIDO por falta de volcado. Si solo se escribiera en la rama buena,
       * el día que fallen las dos cosas a la vez el historial diría «no hubo
       * volcado» y se callaría que el Excel se paró a los 190 MB de heap,
       * que es justo el dato con el que se decide si hace falta la versión en
       * streaming.
       */
      const advertenciasDelExcel = [
        excelOmitido
          ? `[Excel omitido] ${excelOmitido.motivo} El volcado SQL sí está: con él se restaura la base.`
          : null,
        !excelHecho && !excelOmitido
          ? `[Excel] ${razonExcel ?? 'No se pudo generar la hoja de cálculo.'}`
          : null,
      ].filter(Boolean) as string[];

      const advertencias = [
        dumpError ? `[pg_dump] ${dumpError.hint ?? dumpError.message}` : null,
        ...advertenciasDelExcel,
      ].filter(Boolean);

      const updated = await this.prisma.backupRun.update({
        where: { id: run.id },
        data: {
          estado: hayConQueRestaurar ? 'EXITOSO' : 'FALLIDO',
          filePath: dumpInfo?.path || null,
          fileSize: dumpInfo?.size || null,
          finishedAt,
          durationMs,
          error: hayConQueRestaurar
            ? advertencias.length
              ? advertencias.join(' | ')
              : null
            : [
                `Respaldo FALLIDO: no se generó el volcado SQL, que es lo único con lo que se restaura la base. ${
                  dumpError?.hint ?? dumpError?.message ?? ''
                }`.trim(),
                ...advertenciasDelExcel,
              ].join(' | '),
          metadata: {
            pgDumpPath: this.getPgDumpPath(),
            backupDir: this.getBackupDir(),
            elapsedMs: Date.now() - startedMs,
            artifacts: {
              dump: dumpInfo
                ? {
                    path: dumpInfo.path,
                    size: dumpInfo.size,
                    catalogoVerificado: true,
                    elapsedMs: dumpInfo.elapsedMs,
                  }
                : {
                    skipped: true,
                    reason: dumpError?.hint
                      ? `${dumpError.hint} ${dumpError.message}`
                      : dumpError?.message || 'pg_dump no ejecutado',
                  },
              xlsx: excelHecho
                ? {
                    path: excelHecho.filePath,
                    size: excelHecho.fileSize,
                    sheets: excelHecho.sheets,
                    elapsedMs: Date.now() - excelStartedMs,
                  }
                : {
                    skipped: true,
                    // Lo que se alcanzó a armar, para saber por dónde se va la
                    // memoria cuando toque hacerlo en streaming.
                    reason:
                      excelOmitido?.motivo ??
                      razonExcel ??
                      'No se generó la hoja de cálculo.',
                    hojasHechas: excelOmitido?.hojasHechas ?? [],
                    heapUsadoMB: excelOmitido?.heapUsadoMB ?? null,
                    topeDeHeapMB: excelOmitido?.topeDeHeapMB ?? null,
                    elapsedMs: Date.now() - excelStartedMs,
                  },
            },
          },
        },
      });

      return updated;
    } catch (err) {
      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      const message = mensajeDeError(err, 'Error ejecutando pg_dump');

      const isPgDumpNotFound = codigoDeError(err) === 'ENOENT';
      const hint = isPgDumpNotFound
        ? `No se encontró pg_dump. Instala PostgreSQL client tools o configura PG_DUMP_PATH (actual: ${this.getPgDumpPath()}).`
        : undefined;

      this.logger.warn(
        `[backup] fallo backup manual: ${hint ? `${hint} ` : ''}${message}`,
      );

      await this.prisma.backupRun.update({
        where: { id: run.id },
        data: {
          estado: 'FALLIDO',
          filePath: null,
          finishedAt,
          durationMs,
          error: hint ? `${hint} ${message}` : message,
          metadata: {
            pgDumpPath: this.getPgDumpPath(),
            backupDir: this.getBackupDir(),
            artifacts: {
              dump: { skipped: true },
              xlsx: { skipped: true },
            },
          },
        },
      });

      if (isPgDumpNotFound) {
        throw new BadRequestException(
          hint ||
            `No se encontró pg_dump. Instala PostgreSQL client tools o configura PG_DUMP_PATH (actual: ${this.getPgDumpPath()}).`,
        );
      }

      throw new InternalServerErrorException(
        'No se pudo ejecutar el backup (pg_dump)',
      );
    }
  }

  /**
   * La conexión de «mantenimiento»: donde crear y borrar la base desechable.
   *
   * Se toma de `PG_RESTORE_URL` si está puesta, y si no de `DATABASE_URL`
   * cambiando el nombre de la base por `postgres` (que existe en cualquier
   * PostgreSQL). No se restaura NUNCA sobre la base de la aplicación: esta
   * conexión solo sirve para `CREATE DATABASE` / `DROP DATABASE`.
   *
   * En un proveedor administrado —Neon— donde la base por defecto no admite
   * `CREATE DATABASE`, hay que fijar `PG_RESTORE_URL` a una base donde sí.
   */
  private urlDeRestauracion(): URL {
    const crudo = process.env.PG_RESTORE_URL || process.env.DATABASE_URL;
    if (!crudo) {
      throw new BadRequestException(
        'No hay conexión para verificar la restauración: configura PG_RESTORE_URL o DATABASE_URL.',
      );
    }

    const url = new URL(crudo);
    // libpq no reconoce los parámetros del cliente Prisma.
    for (const parametro of [
      'schema',
      'connection_limit',
      'pool_timeout',
      'pgbouncer',
    ]) {
      url.searchParams.delete(parametro);
    }
    if (!process.env.PG_RESTORE_URL) {
      url.pathname = '/postgres';
    }
    return url;
  }

  /**
   * Cuántas tablas declara el volcado, leídas de su propio catálogo.
   *
   * No se listan nombres a mano: se cuentan las entradas `TABLE` del archivo
   * (las `TABLE DATA` —las filas— no cuentan, por eso el lookahead). Restaurar
   * menos tablas que las declaradas significa que el esquema no entró completo,
   * que es justo el fallo que destapó A.19.
   */
  private async tablasQueDeclaraElVolcado(volcado: string): Promise<number> {
    const { stdout } = await execFileAsync(
      this.getPgRestorePath(),
      ['--list', volcado],
      { timeout: 60 * 1000, maxBuffer: 8 * 1024 * 1024 },
    );
    return String(stdout)
      .split('\n')
      .filter((linea) => /^\d+;\s+\d+\s+\d+\s+TABLE\s+(?!DATA\b)/.test(linea))
      .length;
  }

  /**
   * Restaura el volcado en una base DESECHABLE y comprueba que sirve (A.19).
   *
   * ── Por qué hacía falta ───────────────────────────────────────────────────
   *
   * Hasta ahora «respaldo verificado» quería decir que `pg_restore --list`
   * había leído el catálogo del archivo. Eso demuestra que el `.dump` no está
   * truncado, pero NO que la base se levante de él: el catálogo se lee sin
   * ejecutar una sola sentencia del volcado. Un respaldo nunca restaurado no
   * es un respaldo; es una hipótesis.
   *
   * ── Cómo, sin tocar la base real ─────────────────────────────────────────
   *
   * Se crea una base nueva —`credisur_verif_<aleatorio>`— en el MISMO servidor,
   * se restaura ahí el volcado con `--exit-on-error`, se comprueba que quedaron
   * tantas tablas como el volcado declara y que hay usuarios, y se borra la base
   * en `finally`, pase lo que pase. La base de la aplicación no se toca:
   * `--dbname` apunta solo a la desechable.
   */
  async verificarRestauracion(id: string) {
    // `getArtifactPath` ya valida que la corrida exista, esté EXITOSA y tenga
    // volcado: una sola definición decide qué es «un respaldo con volcado».
    const info = await this.getArtifactPath(id, 'dump');
    const volcado = resolve(info.path);

    try {
      await stat(volcado);
    } catch {
      throw new NotFoundException(
        'El volcado ya no está en el disco. El disco del servidor es efímero: regenera el respaldo o guarda el archivo antes de verificarlo.',
      );
    }

    const base = this.urlDeRestauracion();
    const desechable = `credisur_verif_${randomBytes(4).toString('hex')}`;
    const urlDesechable = new URL(base.href);
    urlDesechable.pathname = `/${desechable}`;

    // La contraseña no viaja en la línea de comandos: se pasa por PGPASSWORD.
    const clave = decodeURIComponent(urlDesechable.password);
    const urlSinClave = new URL(urlDesechable.href);
    urlSinClave.password = '';

    const startedMs = Date.now();
    const admin = new Client({ connectionString: base.href });
    let creada = false;
    const problemas: string[] = [];
    let tablasEsperadas: number | null = null;
    let tablasRestauradas: number | null = null;
    let usuarios: number | null = null;

    try {
      // Cuántas tablas DEBE traer el volcado, según su propio catálogo, antes
      // de crear nada.
      tablasEsperadas = await this.tablasQueDeclaraElVolcado(volcado);

      await admin.connect();
      await admin.query(`CREATE DATABASE "${desechable}"`);
      creada = true;

      await execFileAsync(
        this.getPgRestorePath(),
        [
          '--dbname',
          urlSinClave.href,
          '--no-owner',
          '--no-privileges',
          '--exit-on-error',
          volcado,
        ],
        {
          timeout: 30 * 60 * 1000,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, ...(clave ? { PGPASSWORD: clave } : {}) },
        },
      );

      // Conectar a la base restaurada y mirar dentro. Que `pg_restore` salga
      // con 0 no basta: hay volcados que restauran un esquema sin las tablas
      // del negocio (o vacío), y eso se lee como «restaurado» sin serlo.
      const ver = new Client({ connectionString: urlDesechable.href });
      await ver.connect();
      try {
        const conteoTablas = await ver.query<{ n: number }>(CONSULTA_TABLAS);
        tablasRestauradas = conteoTablas.rows[0]?.n ?? 0;
        if (tablasEsperadas !== null && tablasRestauradas < tablasEsperadas) {
          problemas.push(
            `La base restaurada tiene ${tablasRestauradas} tablas y el volcado declara ${tablasEsperadas}: la restauración quedó incompleta.`,
          );
        } else {
          const conteo = await ver.query<{ n: number }>(CONSULTA_USUARIOS);
          usuarios = conteo.rows[0]?.n ?? null;
          if (!usuarios) {
            problemas.push(
              'La base restaurada no tiene ni un usuario: el volcado se restauró sin datos.',
            );
          }
        }
      } finally {
        await ver.end().catch(() => undefined);
      }
    } catch (err) {
      problemas.push(mensajeDeError(err, 'No se pudo restaurar el volcado'));
    } finally {
      if (creada) {
        // Cortar las conexiones que dejó el restaurador antes de poder borrar.
        await admin
          .query(
            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
            [desechable],
          )
          .catch(() => undefined);
        await admin.query(`DROP DATABASE IF EXISTS "${desechable}"`).catch((e) =>
          this.logger.warn(
            `[backup] no se pudo borrar la base de verificación «${desechable}»: ${mensajeDeError(e)}`,
          ),
        );
      }
      await admin.end().catch(() => undefined);
    }

    const restauracion = {
      verificada: problemas.length === 0,
      revisadoEn: new Date().toISOString(),
      baseDesechable: desechable,
      elapsedMs: Date.now() - startedMs,
      tablasEsperadas,
      tablasRestauradas,
      usuarios,
      problemas,
    };

    const run = await this.prisma.backupRun.findUnique({ where: { id } });
    await this.prisma.backupRun.update({
      where: { id },
      data: {
        metadata: { ...objetoDeJson(run?.metadata), restauracion },
      },
    });

    return restauracion;
  }
}
