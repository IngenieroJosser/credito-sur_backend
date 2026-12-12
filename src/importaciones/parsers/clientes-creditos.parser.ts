import * as ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import {
  claveClienteParaImportar,
  esMarcadorDeCedula,
  esReferenciaClienteRegistrado,
  esReferenciaHistoricaCliente,
} from '../cedula-provisional';
import {
  ResultadoValidacion,
  ErrorValidacion,
  AdvertenciaValidacion,
  ResumenHoja,
  ClienteImportado,
  CreditoImportado,
} from '../dto/validacion-resultado.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { FrecuenciaPago } from '@prisma/client';
import { loadWorkbookFromBuffer } from './xlsx-workbook.loader';
import {
  esCodigoArticuloHistorico,
  leerModoHistorico,
} from './control-historico-xlsx';
import {
  leerFecha,
  leerNumero,
  leerTexto,
  leerTextoMayus,
  leerTextoNormalizado,
  leerValorCelda,
  type ValorDeCelda,
} from './cell-value.util';
import {
  avisarFilasFueraDeRango,
  limiteOficial,
  celda,
  construirMapaColumnas,
  filaVaciaEnColumnas,
  FILA_INICIO_DATOS,
} from './header-map.util';
import {
  claveNombre,
  limpiarCorreo,
  limpiarNombre,
  limpiarTelefono,
  limpiarTexto,
} from '../normalizacion';
import {
  calcularInteresTotal,
  construirTablaCuotas,
  derivarCantidadCuotas,
  derivarPlazoMeses,
  mapTipoAmortizacionExcel,
  plazoMesesPersistido,
  TIPO_AMORTIZACION_POR_DEFECTO,
} from '../interes-credito';
import { pesos } from '../../common/dinero.util';
import { normalizarCodigoRuta } from '../../routes/codigo-ruta';
import { indexarReferenciasArticulo } from '../referencia-articulo';

const SHEETS = {
  clientes: ['Clientes'],
  // Formato actual: una hoja por tipo, porque los campos no son los mismos.
  creditosDinero: ['Créditos de dinero', 'Creditos de dinero'],
  creditosArticulo: ['Créditos de artículo', 'Creditos de articulo'],
  // Formato anterior: una sola hoja con ambos tipos mezclados.
  creditos: ['Créditos', 'Creditos'],
};

const SHEET_DISPLAY = {
  clientes: 'Clientes',
  creditos: 'Créditos',
};

function getWorksheetByAliases(
  workbook: ExcelJS.Workbook,
  aliases: string[],
): ExcelJS.Worksheet | undefined {
  return aliases.map((name) => workbook.getWorksheet(name)).find(Boolean);
}

const NIVELES_RIESGO_NORMALIZADOS = [
  'MINIMO',
  'LEVE',
  'PRECAUCION',
  'MODERADO',
  'CRITICO',
];

/**
 * Todo el sistema maneja pesos enteros (`truncCop` en el backend,
 * `Math.trunc` en el frontend). Si llegan centavos se avisa y se truncan, en vez
 * de guardarlos y perderlos en silencio más adelante.
 */
function tieneCentavos(valor: number | null): boolean {
  return valor !== null && Number.isFinite(valor) && !Number.isInteger(valor);
}

const aPesos = (valor: number | null): number | null =>
  valor === null || !Number.isFinite(valor) ? valor : Math.trunc(valor);

function codigoImportacionCliente(
  cc: string,
  historico: boolean,
  huellaAmarre: string,
) {
  if (historico && esReferenciaHistoricaCliente(cc)) {
    return (
      'H-' +
      createHash('sha256')
        .update(cc.toUpperCase())
        .digest('hex')
        .slice(0, 18)
    );
  }
  if (historico && esMarcadorDeCedula(cc)) return `H-${huellaAmarre}-${cc}`;
  return `CLI-${cc}`;
}

export class ClientesCreditosParser {
  constructor(
    private readonly prisma: Pick<
      PrismaService,
      'ruta' | 'cliente' | 'producto' | 'prestamo' | 'pago' | 'caja'
    >,
  ) {}

  async parseAndValidate(
    buffer: Buffer,
    fileName: string,
  ): Promise<ResultadoValidacion> {
    return this.validarLibro(
      await loadWorkbookFromBuffer(buffer),
      buffer,
      fileName,
    );
  }

  async validarLibro(
    workbook: ExcelJS.Workbook,
    buffer: Buffer,
    fileName: string,
    inventarioDelLibro?: ResultadoValidacion,
  ): Promise<ResultadoValidacion> {
    const capacidad = limiteOficial(workbook);
    const modoHistorico = leerModoHistorico(workbook);

    const errores: ErrorValidacion[] = [];
    const advertencias: AdvertenciaValidacion[] = [];
    // `ClienteImportado` y `CreditoImportado` ya existen en el DTO y son lo que estos dos
    // arreglos terminan siendo. Con `any[]` aqui, el tipo declarado en
    // `ResultadoValidacion` no comprobaba nada de lo que se mete en ellos.
    const clientesValidar: ClienteImportado[] = [];
    const creditosValidar: CreditoImportado[] = [];
    const porHoja: Record<string, ResumenHoja> = {};

    let totalFilas = 0;
    let filasConError = 0;

    const hojaClientes = getWorksheetByAliases(workbook, SHEETS.clientes);
    // Cada hoja nueva fija el tipo de crédito; la hoja antigua lo lee de su columna.
    const hojasCredito: Array<{
      hoja: ExcelJS.Worksheet;
      nombre: string;
      tipoFijo: 'EFECTIVO' | 'ARTICULO' | null;
    }> = [];

    const hojaDinero = getWorksheetByAliases(workbook, SHEETS.creditosDinero);
    if (hojaDinero) {
      hojasCredito.push({
        hoja: hojaDinero,
        nombre: 'Créditos de dinero',
        tipoFijo: 'EFECTIVO',
      });
    }

    const hojaArticulo = getWorksheetByAliases(
      workbook,
      SHEETS.creditosArticulo,
    );
    if (hojaArticulo) {
      hojasCredito.push({
        hoja: hojaArticulo,
        nombre: 'Créditos de artículo',
        tipoFijo: 'ARTICULO',
      });
    }

    const hojaCreditosLegado = getWorksheetByAliases(workbook, SHEETS.creditos);
    if (hojasCredito.length === 0 && hojaCreditosLegado) {
      hojasCredito.push({
        hoja: hojaCreditosLegado,
        nombre: SHEET_DISPLAY.creditos,
        tipoFijo: null,
      });
    }

    const salidaVacia = (mensaje: string): ResultadoValidacion => {
      errores.push({
        hoja: 'GLOBAL',
        fila: 0,
        campo: 'Hojas',
        mensaje,
        valor: '',
      });
      return {
        tipo: 'clientes-creditos',
        archivo: fileName,
        resumen: {
          totalFilas: 0,
          filasValidas: 0,
          filasConError: 1,
          advertencias: 0,
          porHoja: {},
        },
        errores,
        advertencias,
      };
    };

    if (!hojaClientes || hojasCredito.length === 0) {
      return salidaVacia(
        'Faltan hojas requeridas. Se requiere la hoja "Clientes" y al menos una de crédito ("Créditos de dinero" o "Créditos de artículo"). Descargue nuevamente la plantilla oficial.',
      );
    }

    // ── Datos de referencia en base de datos ───────────────────────────────
    // Las 5 consultas van en paralelo. La de pagos reemplaza lo que antes era
    // un `_count: { select: { pagos: true } }` dentro del findMany de préstamos:
    // un COUNT correlacionado que Postgres ejecuta por CADA préstamo de la base.
    // Con una cartera real (miles de créditos) eso es lo que dejaba la
    // validación "pensando" mucho tiempo; en local, con pocos datos de prueba,
    // no se notaba. Aquí se resuelve con una consulta aparte, indexada por
    // prestamoId, que no depende de cuántos préstamos haya.
    const [rutasBd, clientesBd, productosBd, prestamosBd, pagosPrestamoIds] =
      await Promise.all([
        this.prisma.ruta.findMany({
          select: { codigo: true },
          where: { activa: true },
        }),
        this.prisma.cliente.findMany({
          select: {
            dni: true,
            codigo: true,
            idempotencyKey: true,
            nombres: true,
            apellidos: true,
            // Para exigir que todo credito quede en una ruta: si el cliente ya
            // existe pero no tiene ruta activa, su credito tampoco la tendria.
            asignacionesRuta: {
              where: { activa: true },
              select: { rutaId: true },
              take: 1,
            },
          },
          where: { eliminadoEn: null },
        }),
        this.prisma.producto.findMany({
          select: {
            codigo: true,
            nombre: true,
            stock: true,
            activo: true,
            // Precios por plazo: en los créditos de artículo el monto sale de aquí.
            precios: {
              where: inventarioDelLibro ? undefined : { activo: true },
              select: { meses: true, precio: true, activo: true },
            },
          },
          where: { eliminadoEn: null },
        }),
        this.prisma.prestamo.findMany({
          select: {
            id: true,
            numeroPrestamo: true,
            idempotencyKey: true,
          },
          where: { eliminadoEn: null },
        }),
        this.prisma.pago.findMany({
          select: { prestamoId: true },
          distinct: ['prestamoId'],
        }),
      ]);

    // Un crédito con pagos registrados no se puede reescribir por Excel.
    const prestamoIdsConPagos = new Set(
      pagosPrestamoIds.map((p) => p.prestamoId),
    );

    // Los códigos se comparan normalizados (RT-NOMBRE), así que en el Excel
    // sirve escribir "Centro", "ruta centro" o "RT-CENTRO": las tres encuentran
    // la misma ruta.
    const rutasEnBd = new Set(
      rutasBd.map((r) => normalizarCodigoRuta(r.codigo)),
    );
    const productosEnBd = new Map(
      productosBd.map((p) => [String(p.codigo).trim().toUpperCase(), p.nombre]),
    );

    // En estos libros integrales el catálogo se valida por separado en el mismo expediente.
    const catalogoDelLibro = new Set<string>();
    const hojaInventario = modoHistorico && workbook.getWorksheet('Artículos');
    if (hojaInventario) {
      const columnaCodigo =
        construirMapaColumnas(hojaInventario).indice('Código');
      hojaInventario.eachRow((r, n) => {
        const codigo = leerTextoMayus(celda(r, columnaCodigo));
        if (n >= FILA_INICIO_DATOS && codigo) catalogoDelLibro.add(codigo);
      });
    }

    // Precio de cada artículo por plazo, para deducir el monto del crédito.
    const preciosPorPlazo = new Map<string, number>();
    const plazosExistentes = new Set<string>();
    const stockPorCodigo = new Map<string, number>();
    productosBd.forEach((p) => {
      const codigo = String(p.codigo).trim().toUpperCase();
      if (inventarioDelLibro)
        stockPorCodigo.set(codigo, p.activo ? p.stock : 0);
      (p.precios ?? []).forEach((precio) => {
        const llave = `${codigo}|${Number(precio.meses)}`;
        plazosExistentes.add(llave);
        if (precio.activo !== false)
          preciosPorPlazo.set(llave, Number(precio.precio) || 0);
      });
    });
    const actualizables = new Set<string>();
    for (const articulo of inventarioDelLibro?.articulos ?? []) {
      if (!articulo.yaExiste || articulo.esActualizacion) {
        productosEnBd.set(articulo.codigo, articulo.nombre);
        stockPorCodigo.set(
          articulo.codigo,
          articulo.activo === 'NO' ? 0 : articulo.stock,
        );
      }
      if (articulo.esActualizacion) actualizables.add(articulo.codigo);
    }
    for (const precio of inventarioDelLibro?.precios ?? []) {
      if (precio.meses === null || precio.precio === null) continue;
      const llave = `${precio.codigoProducto}|${precio.meses}`;
      if (
        actualizables.has(precio.codigoProducto) ||
        !plazosExistentes.has(llave)
      ) {
        if (precio.activo === 'NO') preciosPorPlazo.delete(llave);
        else preciosPorPlazo.set(llave, precio.precio);
      }
    }
    const resolverArticulo = indexarReferenciasArticulo([
      ...productosEnBd.keys(),
      ...catalogoDelLibro,
    ]);

    // Cédulas ya registradas: importar de nuevo una cédula existente crearía un
    // cliente duplicado (o, peor, quedaría silenciosamente omitido al confirmar).
    const clientesPorCcBd = new Map(
      clientesBd.map((c) => [
        claveClienteParaImportar(c),
        `${c.nombres} ${c.apellidos}`.trim(),
      ]),
    );
    // Clientes que ya existen en la base pero sin ruta activa. Un credito
    // suyo quedaria sin ruta, y sin ruta nadie sale a cobrarlo.
    const ccsSinRutaBd = new Set(
      clientesBd
        .filter((c) => (c.asignacionesRuta ?? []).length === 0)
        .map(claveClienteParaImportar),
    );

    // Nombres ya registrados: dos personas con el mismo nombre y cédulas
    // distintas suelen ser un error de digitación de la cédula.
    const nombresBd = new Map<string, string[]>();
    clientesBd.forEach((c) => {
      const clave = claveNombre(c.nombres, c.apellidos);
      if (!clave) return;
      const cedulas = nombresBd.get(clave) ?? [];
      cedulas.push(claveClienteParaImportar(c));
      nombresBd.set(clave, cedulas);
    });

    const codigosClienteBd = new Set(
      clientesBd.flatMap((c) =>
        [c.codigo, c.idempotencyKey]
          .filter(Boolean)
          .map((v) => String(v).trim()),
      ),
    );
    const numerosPrestamoBd = new Set(
      prestamosBd.map((p) => String(p.numeroPrestamo).trim()),
    );
    const prestamosConPagos = new Set(
      prestamosBd
        .filter((p) => prestamoIdsConPagos.has(p.id))
        .map((p) => String(p.numeroPrestamo).trim()),
    );
    const codigosCreditoBd = new Set(
      prestamosBd
        .map((p) => p.idempotencyKey)
        .filter(Boolean)
        .map((v) => String(v).trim()),
    );

    // ── Hoja Clientes ──────────────────────────────────────────────────────
    const colsCli = construirMapaColumnas(hojaClientes);
    const cliCodigo = colsCli.indice('Código importación');
    const cliAccion = colsCli.indice('Acción');
    const cliCc = colsCli.indice('CC cliente', 'CC');
    const cliNombres = colsCli.indice('Nombres');
    const cliApellidos = colsCli.indice('Apellidos');
    const cliTelefono = colsCli.indice('Teléfono');
    const cliCorreo = colsCli.indice('Correo');
    const cliDireccion = colsCli.indice('Dirección');
    const cliReferencia = colsCli.indice('Punto de referencia', 'Referencia');
    const cliRef1Nombre = colsCli.indice('Ref1 Nombre');
    const cliRef1Telefono = colsCli.indice('Ref1 Teléfono');
    const cliRef2Nombre = colsCli.indice('Ref2 Nombre');
    const cliRef2Telefono = colsCli.indice('Ref2 Teléfono');
    const cliNivelRiesgo = colsCli.indice('Nivel riesgo');
    const cliRutaCodigo = colsCli.indice('Ruta código');
    const cliObservaciones = colsCli.indice('Observaciones');
    const cliTipoCliente = colsCli.indice('Tipo de cliente');
    const cliRefImportacion = colsCli.indice('Referencia de importación');

    if (!cliCc || !cliNombres || !cliApellidos) {
      return salidaVacia(
        'No se encontraron los encabezados obligatorios (CC cliente, Nombres, Apellidos) en la fila 6 de la hoja "Clientes". Descargue nuevamente la plantilla oficial.',
      );
    }

    const columnasEntradaClientes = [
      cliAccion,
      cliCodigo,
      cliCc,
      cliNombres,
      cliApellidos,
      cliTelefono,
      cliCorreo,
      cliDireccion,
      cliReferencia,
      cliRef1Nombre,
      cliRef1Telefono,
      cliRef2Nombre,
      cliRef2Telefono,
      cliNivelRiesgo,
      cliRutaCodigo,
      cliObservaciones,
      cliTipoCliente,
      cliRefImportacion,
    ].filter(Boolean);

    let totalClientes = 0;
    let clientesConError = 0;
    const filasClientes: number[] = [];
    const codigosClientes = new Set<string>();
    const ccsClientes = new Set<string>();
    const clientesHistoricos = new Set<string>();
    const codigoClientePorAmarre = new Map<string, string>();
    const historicosSinRuta = new Set<string>();
    const amarresOcupados = new Set<string>();
    if (cliTipoCliente) {
      hojaClientes.eachRow((row, fila) => {
        if (fila < FILA_INICIO_DATOS) return;
        const cc = leerTexto(celda(row, cliCc));
        if (esMarcadorDeCedula(cc)) amarresOcupados.add(cc);
      });
    }
    let siguienteAmarre = 1;
    const huellaAmarre = createHash('sha256')
      .update(buffer)
      .digest('hex')
      .slice(0, 10);

    hojaClientes.eachRow((row, rowNumber) => {
      if (rowNumber < FILA_INICIO_DATOS) return;
      if (filaVaciaEnColumnas(row, columnasEntradaClientes)) return;

      totalFilas++;
      totalClientes++;
      filasClientes.push(rowNumber);
      if (capacidad !== null && rowNumber > capacidad) {
        filasConError++;
        clientesConError++;
        return;
      }
      let tieneError = false;

      // Acción vacía equivale a CREAR.
      const accion = leerTextoMayus(celda(row, cliAccion)) || 'CREAR';
      const esActualizacion = accion === 'ACTUALIZAR';

      let codigoImp = leerTexto(celda(row, cliCodigo));
      let cc = leerTexto(celda(row, cliCc));
      const tipoCliente = leerTextoNormalizado(celda(row, cliTipoCliente));
      const historico = tipoCliente === 'HISTORICO';
      const referenciaImportacion = leerTextoMayus(
        celda(row, cliRefImportacion),
      );
      const referenciaTecnica = esReferenciaHistoricaCliente(
        referenciaImportacion,
      );
      if (historico && !cc && referenciaTecnica) cc = referenciaImportacion;
      const esAmarre =
        esMarcadorDeCedula(cc) || esReferenciaHistoricaCliente(cc);
      if (historico && !cc && !esActualizacion && !referenciaImportacion) {
        while (amarresOcupados.has(String(siguienteAmarre))) siguienteAmarre++;
        if (siguienteAmarre <= 99999) {
          cc = String(siguienteAmarre++);
          amarresOcupados.add(cc);
          advertencias.push({
            hoja: SHEET_DISPLAY.clientes,
            fila: rowNumber,
            campo: 'cc',
            mensaje:
              'Se asignó un amarre técnico para este cliente histórico; no corresponde a una cédula.',
            valor: cc,
          });
        }
      }
      const nivelRiesgo = leerTextoNormalizado(celda(row, cliNivelRiesgo));
      const rutaCodigo = normalizarCodigoRuta(celda(row, cliRutaCodigo));

      // Los textos se limpian antes de guardarse: la cartera se ensucia para
      // siempre con lo que entra en la migración.
      const nombres = limpiarNombre(leerTexto(celda(row, cliNombres)));
      const apellidos = limpiarNombre(leerTexto(celda(row, cliApellidos)));
      const telefono = limpiarTelefono(leerTexto(celda(row, cliTelefono)));
      const correo = limpiarCorreo(leerTexto(celda(row, cliCorreo)));
      const direccion = limpiarTexto(leerTexto(celda(row, cliDireccion)));
      const referencia = limpiarTexto(leerTexto(celda(row, cliReferencia)));
      const referencia1Nombre = limpiarNombre(
        leerTexto(celda(row, cliRef1Nombre)),
      );
      const referencia1Telefono = limpiarTelefono(
        leerTexto(celda(row, cliRef1Telefono)),
      );
      const referencia2Nombre = limpiarNombre(
        leerTexto(celda(row, cliRef2Nombre)),
      );
      const referencia2Telefono = limpiarTelefono(
        leerTexto(celda(row, cliRef2Telefono)),
      );
      const observaciones = limpiarTexto(
        leerTexto(celda(row, cliObservaciones)),
      );

      const addError = (
        campo: string,
        mensaje: string,
        valor: ValorDeCelda,
      ) => {
        errores.push({
          hoja: SHEET_DISPLAY.clientes,
          fila: rowNumber,
          campo,
          mensaje,
          valor,
        });
        tieneError = true;
      };

      if (accion !== 'CREAR' && accion !== 'ACTUALIZAR') {
        addError(
          'accion',
          'Debe ser CREAR o ACTUALIZAR (o dejarse vacía, que equivale a CREAR)',
          accion,
        );
      }

      if (
        tipoCliente &&
        tipoCliente !== 'HISTORICO' &&
        tipoCliente !== 'OPERATIVO'
      ) {
        addError(
          'tipo_cliente',
          'Debe ser HISTORICO u OPERATIVO.',
          tipoCliente,
        );
      }
      if (historico && esActualizacion) {
        addError(
          'tipo_cliente',
          'La captura histórica incompleta solo aplica a clientes nuevos; actualice los existentes desde su ficha.',
          tipoCliente,
        );
      }

      if (referenciaImportacion && (!historico || !referenciaTecnica)) {
        addError(
          'referencia_importacion',
          'Use una referencia histórica válida y única (por ejemplo HIST-LIBRO-001), solo para clientes históricos.',
          referenciaImportacion,
        );
      }
      if (!codigoImp && cc) {
        codigoImp = codigoImportacionCliente(cc, historico, huellaAmarre);
      }

      if (!codigoImp) {
        addError(
          'codigo_importacion_cliente',
          'No se pudo generar automáticamente porque falta la cédula',
          codigoImp,
        );
      } else if (codigoImp.length > 20) {
        addError(
          'codigo_importacion_cliente',
          'Debe tener máximo 20 caracteres',
          codigoImp,
        );
      } else if (codigosClientes.has(codigoImp)) {
        addError(
          'codigo_importacion_cliente',
          'Duplicado en el archivo',
          codigoImp,
        );
      } else {
        codigosClientes.add(codigoImp);
        if (!esActualizacion && codigosClienteBd.has(codigoImp)) {
          addError(
            'codigo_importacion_cliente',
            'Ya existe un cliente en el sistema con este código de importación. Use un código diferente.',
            codigoImp,
          );
        }
      }

      if (!cc) {
        // La cédula NO se puede omitir, y no es una decisión de esta validación: la columna
        // `dni` de `Cliente` es `String @unique` NOT NULL en el esquema (schema.prisma:178),
        // así que un cliente sin ella no se puede insertar. Aceptarla vacía aquí solo movería
        // el fallo al momento de guardar, y con el archivo a medio importar.
        //
        // Pasa de verdad y no es un descuido del que llena la plantilla: de los clientes que
        // solo tuvieron crédito de DINERO, la empresa no tiene la cédula. Para esos, meter una
        // inventada es peor que no meterlos, porque `dni` es la llave con la que el sistema
        // reconoce a una persona: dos filas sin cédula real acabarían siendo dos clientes
        // distintos para la misma persona, o peor, chocando con la cédula de otro.
        //
        // Resolverlo de verdad pide declarar `dni` opcional en el esquema. Eso sigue siendo
        // una decisión de producto, pero el costo técnico está MEDIDO y es menor de lo que
        // decía antes aquí ("196 lecturas", que contaba menciones, no lecturas que rompan):
        //
        //  - En Postgres una columna `@unique` nulable admite tantos NULL como haga falta,
        //    así que la migración es `DROP NOT NULL`: no reescribe datos y se revierte.
        //  - De las 135 lecturas de `dni` entre los dos repos, solo 19 (todas del backend)
        //    no se defienden, y las 19 son interpolaciones en mensajes de log/error y una
        //    celda de Excel: imprimirían "null", no se caen.
        //  - Los `where: { dni }` (3 sitios) no cambian: buscar por un valor sigue igual.
        //  - El frontend ya lo declara opcional en sus tipos, incluido `types/domain.Cliente`
        //    (`dni?: string | null`).
        //
        // Lo que falta decidir, y por eso no se hace aquí: si un cliente sin cédula puede
        // crearse solo por importación (dejando `CreateClientDto.dni` obligatorio para el
        // formulario) o también a mano, y cómo se reconoce luego a esa persona. El
        // importador ya tiene una segunda llave de identidad para eso: busca por `dni`,
        // `codigo` e `idempotencyKey`, y los dos últimos salen del código de importación del
        // archivo (importaciones.service.ts:1667-1675).
        //
        // Mientras eso no se decida, el mensaje al menos dice qué hacer en vez de repetir la
        // orden que el usuario no puede cumplir.
        addError(
          'cc',
          'Falta la cédula. Si no la tiene, deje la fila fuera del archivo por ahora y ' +
            'repórtelo: un cliente sin cédula no se puede registrar, porque es el dato con ' +
            'el que el sistema distingue a una persona de otra.',
          cc,
        );
      } else if (esAmarre || esMarcadorDeCedula(cc)) {
        // Un número corto (1, 2, 3…) NO es una cédula: es el número con el que la plantilla
        // amarra las filas de un mismo cliente. Se acepta y el sistema le pondrá una cédula
        // provisional al importar. Va como ADVERTENCIA y no como error porque la fila se
        // puede cargar, pero quien importa tiene que saber que ese cliente queda con un
        // número inventado y hay que corregirlo.
        if (ccsClientes.has(cc)) {
          // Dos clientes con el mismo numero de amarre dejarian sus creditos sin saber de
          // quien son: el numero tiene que ser unico en el archivo, igual que una cedula.
          addError(
            'cc',
            `El número de amarre "${cc}" ya aparece en otra fila. Use uno distinto por cliente (1, 2, 3…): es lo que une a cada cliente con sus créditos.`,
            cc,
          );
        } else if (!historico && esReferenciaHistoricaCliente(cc)) {
          addError(
            'cc',
            'Una referencia técnica solo identifica clientes históricos.',
            cc,
          );
        } else if (esActualizacion) {
          // Con ACTUALIZAR hay que encontrar al cliente que ya existe, y a un cliente con
          // cedula provisional no se lo puede encontrar por el numero del archivo: su
          // cedula guardada es otra. Sin este corte se crearia un cliente duplicado.
          addError(
            'cc',
            `Para ACTUALIZAR hace falta la cédula real del cliente. "${cc}" es un número de amarre y no identifica a nadie en el sistema.`,
            cc,
          );
        } else {
          advertencias.push({
            hoja: SHEET_DISPLAY.clientes,
            fila: rowNumber,
            campo: 'cc',
            mensaje: `"${cc}" es una referencia de importación, no una cédula. El cliente quedará sin documento hasta que se registre el real desde su ficha.`,
            valor: cc,
          });
        }
        ccsClientes.add(cc);
      } else if (!/^\d{6,10}$/.test(cc)) {
        addError(
          'cc',
          'La cédula debe tener solo números, entre 6 y 10 dígitos',
          cc,
        );
      } else if (ccsClientes.has(cc)) {
        addError(
          'cc',
          'Esta cédula ya aparece en otra fila de este mismo archivo',
          cc,
        );
      } else {
        ccsClientes.add(cc);

        const yaRegistrada = clientesPorCcBd.has(cc);

        if (esActualizacion && !yaRegistrada) {
          addError(
            'cc',
            'No hay ningún cliente con esta cédula para actualizar. Use CREAR si es un cliente nuevo.',
            cc,
          );
        }

        if (!esActualizacion && yaRegistrada) {
          addError(
            'cc',
            `Esta cédula ya está registrada en el sistema (${clientesPorCcBd.get(cc)}). Escriba ACTUALIZAR en la columna Acción para corregir sus datos, o elimine esta fila y registre solo el crédito en la hoja "Créditos".`,
            cc,
          );
        }
      }

      if (!nombres)
        addError('nombres', 'Escriba los nombres del cliente', nombres);
      if (!historico && !apellidos)
        addError('apellidos', 'Escriba los apellidos del cliente', apellidos);
      if (!historico && !telefono)
        addError(
          'telefono',
          'Escriba el teléfono de contacto del cliente',
          telefono,
        );

      if (nivelRiesgo && !NIVELES_RIESGO_NORMALIZADOS.includes(nivelRiesgo)) {
        addError(
          'nivel_riesgo',
          'Debe ser Mínimo, Leve, Precaución, Moderado o Crítico',
          leerValorCelda(celda(row, cliNivelRiesgo)),
        );
      }

      /*
       * La ruta es obligatoria: un cliente sin ruta no entra en ninguna
       * jornada de cobro, y sus creditos quedan sin ruta tambien.
       *
       * El mensaje distingue el sistema SIN NINGUNA RUTA del codigo mal
       * escrito, y no es un adorno: es el primer paso de quien estrena el
       * sistema. Baja la plantilla cuando todavia no ha creado rutas —asi que
       * el desplegable de esa columna viene vacio, porque
       * `plantilla-clientes-creditos` solo lo pone si hay alguna—, llena
       * quinientas filas y recibe quinientos «es requerida» sin que nada le
       * diga que lo que falta no esta en el archivo.
       */
      if (!rutaCodigo && historico) {
        advertencias.push({
          hoja: SHEET_DISPLAY.clientes,
          fila: rowNumber,
          campo: 'ruta_codigo',
          mensaje:
            'Cliente histórico sin ruta; no se confirmarán créditos asociados hasta asignarle una ruta válida.',
          valor: null,
        });
      } else if (!rutaCodigo) {
        addError(
          'ruta_codigo',
          rutasEnBd.size === 0
            ? 'Todavia no hay ninguna ruta creada en el sistema: crealas primero en Rutas y vuelve a descargar la plantilla, que trae el desplegable con sus codigos'
            : 'Es requerida: el cliente debe quedar asignado a una ruta para poder cobrarle',
          leerValorCelda(celda(row, cliRutaCodigo)),
        );
      } else if (!rutasEnBd.has(rutaCodigo)) {
        addError(
          'ruta_codigo',
          rutasEnBd.size === 0
            ? 'Todavia no hay ninguna ruta creada en el sistema: crealas primero en Rutas'
            : 'La ruta no existe en la base de datos',
          rutaCodigo,
        );
      }

      if (tieneError) {
        filasConError++;
        clientesConError++;
      } else {
        if (esAmarre || esMarcadorDeCedula(cc))
          codigoClientePorAmarre.set(cc, codigoImp);
        if (historico) {
          clientesHistoricos.add(cc);
          if (!rutaCodigo) historicosSinRuta.add(cc);
        }
        clientesValidar.push({
          accion,
          esActualizacion,
          codigoImp,
          cc,
          nombres,
          apellidos,
          telefono,
          correo,
          direccion,
          referencia,
          referencia1Nombre,
          referencia1Telefono,
          referencia2Nombre,
          referencia2Telefono,
          nivelRiesgo,
          rutaCodigo,
          observaciones,
          fila: rowNumber,
        });
      }
    });

    // ── Posibles duplicados por nombre ─────────────────────────────────────
    const nombresDelArchivo = new Map<
      string,
      Array<{ cc: string; fila: number }>
    >();
    clientesValidar.forEach((cli) => {
      const clave = claveNombre(cli.nombres, cli.apellidos);
      if (!clave) return;
      const lista = nombresDelArchivo.get(clave) ?? [];
      lista.push({ cc: cli.cc, fila: cli.fila });
      nombresDelArchivo.set(clave, lista);
    });

    nombresDelArchivo.forEach((filas, clave) => {
      const cedulas = new Set(filas.map((f) => f.cc));

      if (filas.length > 1 && cedulas.size > 1) {
        filas.forEach((f) => {
          advertencias.push({
            hoja: SHEET_DISPLAY.clientes,
            fila: f.fila,
            campo: 'nombres',
            mensaje: `Hay ${filas.length} filas con este mismo nombre y cédulas distintas (${[...cedulas].join(', ')}). Verifique que no sea un error al escribir la cédula.`,
            valor: clave,
          });
        });
        return;
      }

      const enBd = nombresBd.get(clave) ?? [];
      filas.forEach((f) => {
        const otras = enBd.filter((dni) => dni !== f.cc);
        if (otras.length === 0) return;
        advertencias.push({
          hoja: SHEET_DISPLAY.clientes,
          fila: f.fila,
          campo: 'nombres',
          mensaje: `Ya hay un cliente registrado con este mismo nombre y otra cédula (${otras.join(', ')}). Verifique que no sea la misma persona.`,
          valor: clave,
        });
      });
    });

    const avisoClientes = avisarFilasFueraDeRango(
      filasClientes,
      SHEET_DISPLAY.clientes,
      workbook,
    );
    if (avisoClientes) {
      (capacidad !== null ? errores : advertencias).push({
        hoja: SHEET_DISPLAY.clientes,
        ...avisoClientes,
      });
    }

    porHoja[SHEET_DISPLAY.clientes] = {
      totalFilas: totalClientes,
      filasValidas: totalClientes - clientesConError,
      filasConError: clientesConError,
    };

    // Los códigos y números deben ser únicos en todo el archivo, no por hoja.
    const codigosCreditos = new Set<string>();
    const numerosPrestamo = new Set<string>();
    /** Consecutivo por cliente, para generar números de crédito únicos. */
    const creditosPorCliente = new Map<string, number>();
    let totalCreditosHistoricos = 0;

    for (const { hoja, nombre, tipoFijo } of hojasCredito) {
      // ── Hoja de créditos (una por tipo) ─────────────────────────────────
      const colsCre = construirMapaColumnas(hoja);
      const creAccion = colsCre.indice('Acción');
      const creCodigo = colsCre.indice('Código importación');
      const creNumeroManual = colsCre.indice('Número de crédito manual');
      const creNumeroPrestamo =
        creNumeroManual ||
        colsCre.indice('Número de crédito', 'Número préstamo');
      const creCc = colsCre.indice('Cliente / Referencia', 'CC cliente');
      const creTipoPrestamo = colsCre.indice(
        'Tipo de crédito',
        'Tipo préstamo',
      );
      const creProductoCodigo = colsCre.indice(
        'Código del artículo',
        'Producto código',
      );
      const creMontoFinanciado = colsCre.indice('Total financiado');
      const creMonto = creMontoFinanciado || colsCre.indice('Monto');
      const crePrecioVentaExplicito = colsCre.indice(
        'Precio total de venta pactado',
      );
      const crePrecioPactado =
        crePrecioVentaExplicito || colsCre.indice('Precio total pactado');
      const creSaldoInformado = colsCre.indice('Saldo informado por cartera');
      const creCuotaInicial = colsCre.indice('Cuota inicial');
      const creTasaInteres = colsCre.indice('Tasa interés');
      const creTasaMora = colsCre.indice('Tasa interés mora');
      const creFrecuencia = colsCre.indice('Frecuencia pago');
      const creCantidadCuotas = colsCre.indice(
        'Cuotas pactadas',
        'Cantidad cuotas',
      );
      const creValorCuotaPactado = colsCre.indice('Valor de cuota pactado');
      const crePlazoMeses = colsCre.indice('Plazo meses');
      const creTipoAmortizacion = colsCre.indice(
        'Tipo de interés',
        'Tipo amortización',
      );
      const creFechaCredito = colsCre.indice('Fecha crédito');
      const creFechaPrimerCobro = colsCre.indice('Fecha primer cobro');
      const creTipoCarga = colsCre.indice('Tipo carga');
      const creDescontarCaja = colsCre.indice('Descontar dinero de caja');
      const creGarantia = colsCre.indice('Garantía');
      const creNotas = colsCre.indice('Notas');
      // Estado de avance del crédito (migración de cartera ya en curso).
      // Una sola columna con lo que el cliente lleva pagado. Antes eran dos,
      // "Cuotas pagadas" y "Abono adicional", que se sumaban entre sí: quien
      // ponía una cuota y un abono creía haber declarado el abono solo, y el
      // saldo le salía más bajo de lo que esperaba. Las viejas se siguen
      // leyendo para no romper un archivo ya descargado.
      const creTotalAbonado = colsCre.indice(
        'Abonos posteriores a la inicial',
        'Total abonado',
      );
      const creCuotasPagadas = colsCre.indice('Cuotas pagadas');
      const creAbonoAdicional = colsCre.indice('Abono adicional');
      const creFechaUltimoPago = colsCre.indice('Fecha último pago');

      // Cada hoja tiene sus propios encabezados mínimos: la de dinero necesita
      // el monto, la de artículo el código del producto, y la antigua ambos más
      // la columna de tipo.
      const faltaEncabezado =
        !creCc ||
        (tipoFijo === 'EFECTIVO' && !creMonto) ||
        (tipoFijo === 'ARTICULO' && !creProductoCodigo) ||
        (tipoFijo === null && (!creMonto || !creTipoPrestamo));

      if (faltaEncabezado) {
        return salidaVacia(
          `No se encontraron los encabezados obligatorios en la fila 6 de la hoja "${nombre}". Descargue nuevamente la plantilla oficial.`,
        );
      }

      const columnasEntradaCreditos = [
        creAccion,
        creCodigo,
        creNumeroPrestamo,
        creCc,
        creTipoPrestamo,
        creProductoCodigo,
        creMonto,
        crePrecioPactado,
        creSaldoInformado,
        creCuotaInicial,
        creTasaInteres,
        creTasaMora,
        creFrecuencia,
        creCantidadCuotas,
        creValorCuotaPactado,
        crePlazoMeses,
        creTipoAmortizacion,
        creFechaCredito,
        creFechaPrimerCobro,
        creTipoCarga,
        creDescontarCaja,
        creGarantia,
        creNotas,
        creTotalAbonado,
        creCuotasPagadas,
        creAbonoAdicional,
        creFechaUltimoPago,
      ].filter(Boolean);

      let totalCreditos = 0;
      let creditosConError = 0;
      const filasCreditos: number[] = [];

      hoja.eachRow((row, rowNumber) => {
        if (rowNumber < FILA_INICIO_DATOS) return;
        if (filaVaciaEnColumnas(row, columnasEntradaCreditos)) return;

        totalFilas++;
        totalCreditos++;
        filasCreditos.push(rowNumber);
        if (capacidad !== null && rowNumber > capacidad) {
          filasConError++;
          creditosConError++;
          return;
        }
        let tieneError = false;

        const accion = leerTextoMayus(celda(row, creAccion)) || 'CREAR';
        const esActualizacion = accion === 'ACTUALIZAR';
        const documentoOReferencia = leerTexto(celda(row, creCc));
        const ccCliente = esReferenciaHistoricaCliente(documentoOReferencia)
          ? documentoOReferencia.toUpperCase()
          : documentoOReferencia;
        const tipoPrestamo =
          tipoFijo ?? leerTextoMayus(celda(row, creTipoPrestamo));
        const esArticulo = tipoPrestamo === 'ARTICULO';
        const codigoArticuloOriginal = leerTextoMayus(
          celda(row, creProductoCodigo),
        );
        const montoCelda = leerNumero(celda(row, creMonto));
        const cuotaInicialCelda = leerNumero(celda(row, creCuotaInicial));
        const precioPactado = leerNumero(celda(row, crePrecioPactado));
        const saldoInformado = leerNumero(celda(row, creSaldoInformado));
        const tasaInteres = leerNumero(celda(row, creTasaInteres));
        const tasaInteresMora = leerNumero(celda(row, creTasaMora));
        const frecuenciaPago = leerTextoMayus(celda(row, creFrecuencia));
        const cantidadCuotasCelda = leerNumero(celda(row, creCantidadCuotas));
        const valorCuotaPactado = leerNumero(celda(row, creValorCuotaPactado));
        const plazoMeses = leerNumero(celda(row, crePlazoMeses));
        const tipoAmortizacionRaw = leerValorCelda(
          celda(row, creTipoAmortizacion),
        );
        const fechaCredito = leerFecha(celda(row, creFechaCredito));
        const fechaPrimerCobro = leerFecha(celda(row, creFechaPrimerCobro));
        const tipoCarga = leerTextoMayus(celda(row, creTipoCarga));
        const esHistorica = tipoCarga === 'HISTORICA';
        const referenciaArticulo =
          esArticulo && esHistorica
            ? resolverArticulo(codigoArticuloOriginal)
            : { codigo: codigoArticuloOriginal, ambiguo: false };
        const productoCodigo = referenciaArticulo.codigo;
        if (esHistorica) totalCreditosHistoricos++;
        const descontarCajaCelda = leerTextoMayus(celda(row, creDescontarCaja));
        const garantia = leerTexto(celda(row, creGarantia));
        const notas = leerTexto(celda(row, creNotas));
        const totalAbonadoCelda = leerNumero(celda(row, creTotalAbonado));
        const cuotasPagadas = leerNumero(celda(row, creCuotasPagadas));
        const abonoAdicionalCelda = leerNumero(celda(row, creAbonoAdicional));
        const fechaUltimoPago = leerFecha(celda(row, creFechaUltimoPago));

        // Valores que el sistema puede deducir para que no haya que escribirlos:

        // Interés simple y Amortización aplican solo a créditos de dinero.
        // Los créditos de artículo ya traen su recargo dentro del precio del
        // plazo, así que no exigen ni asumen un tipo de amortización.
        const tipoAmortizacionInformado =
          !esArticulo && Boolean(leerTexto(tipoAmortizacionRaw));
        const tipoAmortizacion = esArticulo
          ? TIPO_AMORTIZACION_POR_DEFECTO
          : tipoAmortizacionInformado
            ? mapTipoAmortizacionExcel(tipoAmortizacionRaw)
            : TIPO_AMORTIZACION_POR_DEFECTO;

        // Un crédito histórico no mueve caja; uno operativo se desembolsa hoy.
        const descontarCaja =
          descontarCajaCelda || (tipoCarga === 'OPERATIVA' ? 'SI' : 'NO');

        // Número de préstamo: si no lo traen, se arma con la cédula y un
        // consecutivo dentro del archivo. Igual se valida contra los ya existentes.
        const celdaNumeroPrestamo = celda(row, creNumeroPrestamo);
        let numeroPrestamo = leerTexto(celdaNumeroPrestamo);
        const codigoAmarre = codigoClientePorAmarre.get(ccCliente);
        const numeroAutomatico =
          celdaNumeroPrestamo != null &&
          typeof celdaNumeroPrestamo === 'object' &&
          ('formula' in celdaNumeroPrestamo ||
            'sharedFormula' in celdaNumeroPrestamo);
        if (
          ccCliente &&
          (!numeroPrestamo || (codigoAmarre && numeroAutomatico))
        ) {
          const consecutivo = (creditosPorCliente.get(ccCliente) ?? 0) + 1;
          creditosPorCliente.set(ccCliente, consecutivo);
          numeroPrestamo = `IMP-${codigoAmarre ?? ccCliente}-${consecutivo}`;
        }

        // El código de importación identifica la fila; el número de préstamo sirve.
        let codigoImp = leerTexto(celda(row, creCodigo));
        if (!codigoImp) codigoImp = numeroPrestamo;

        const montoConCentavos = tieneCentavos(montoCelda);
        const cuotaInicialConCentavos = tieneCentavos(cuotaInicialCelda);
        const abonoConCentavos =
          tieneCentavos(abonoAdicionalCelda) ||
          tieneCentavos(totalAbonadoCelda);

        const monto = aPesos(montoCelda);
        const cuotaInicial = aPesos(cuotaInicialCelda);
        const abonoAdicional = aPesos(abonoAdicionalCelda);
        const totalAbonadoEscrito = aPesos(totalAbonadoCelda);

        const addError = (
          campo: string,
          mensaje: string,
          valor: ValorDeCelda,
        ) => {
          errores.push({
            hoja: nombre,
            fila: rowNumber,
            campo,
            mensaje,
            valor,
          });
          tieneError = true;
        };

        const addAdver = (
          campo: string,
          mensaje: string,
          valor: ValorDeCelda,
        ) => {
          advertencias.push({
            hoja: nombre,
            fila: rowNumber,
            campo,
            mensaje,
            valor,
          });
        };

        if (accion !== 'CREAR' && accion !== 'ACTUALIZAR') {
          addError(
            'accion',
            'Debe ser CREAR o ACTUALIZAR (o dejarse vacía, que equivale a CREAR)',
            accion,
          );
        }

        if (montoConCentavos) {
          addAdver(
            'monto',
            'El sistema maneja pesos enteros: los centavos se descartaron.',
            leerValorCelda(celda(row, creMonto)),
          );
        }
        if (cuotaInicialConCentavos) {
          addAdver(
            'cuota_inicial',
            'El sistema maneja pesos enteros: los centavos se descartaron.',
            leerValorCelda(celda(row, creCuotaInicial)),
          );
        }
        if (abonoConCentavos) {
          addAdver(
            'abono_adicional',
            'El sistema maneja pesos enteros: los centavos se descartaron.',
            leerValorCelda(celda(row, creAbonoAdicional)),
          );
        }

        if (!codigoImp) {
          addError(
            'codigo_importacion_credito',
            'No se pudo generar automáticamente porque falta la cédula del cliente',
            codigoImp,
          );
        } else if (codigoImp.length > 100) {
          addError(
            'codigo_importacion_credito',
            'Debe tener máximo 100 caracteres',
            codigoImp,
          );
        } else if (codigosCreditos.has(codigoImp)) {
          addError(
            'codigo_importacion_credito',
            'Duplicado en el archivo',
            codigoImp,
          );
        } else {
          codigosCreditos.add(codigoImp);
          if (!esActualizacion && codigosCreditoBd.has(codigoImp)) {
            addError(
              'codigo_importacion_credito',
              'Ya existe un crédito en el sistema con este código de importación. Use un código diferente.',
              codigoImp,
            );
          }
        }

        if (!numeroPrestamo) {
          addError(
            'numero_prestamo',
            'No se pudo generar automáticamente porque falta la cédula del cliente',
            numeroPrestamo,
          );
        } else if (numeroPrestamo.length > 50) {
          addError(
            'numero_prestamo',
            'Debe tener máximo 50 caracteres',
            numeroPrestamo,
          );
        } else if (numerosPrestamo.has(numeroPrestamo)) {
          addError(
            'numero_prestamo',
            'Duplicado en el archivo',
            numeroPrestamo,
          );
        } else {
          numerosPrestamo.add(numeroPrestamo);

          const yaExiste = numerosPrestamoBd.has(numeroPrestamo);

          if (esActualizacion && !yaExiste) {
            addError(
              'numero_prestamo',
              'No hay ningún crédito con este número para actualizar. Use CREAR si es un crédito nuevo.',
              numeroPrestamo,
            );
          }

          // Reescribir las cuotas de un crédito que ya recibió pagos rompería
          // los pagos registrados: eso se corrige desde la ficha del crédito.
          if (esActualizacion && prestamosConPagos.has(numeroPrestamo)) {
            addError(
              'numero_prestamo',
              'Este crédito ya tiene pagos registrados en el sistema. Corríjalo desde la ficha del crédito, no por importación.',
              numeroPrestamo,
            );
          }

          if (!esActualizacion && yaExiste) {
            addError(
              'numero_prestamo',
              'Ya existe un préstamo en el sistema con este número. Escriba ACTUALIZAR en la columna Acción para corregirlo, o use un número diferente.',
              numeroPrestamo,
            );
          }
        }

        if (!ccCliente) {
          addError(
            'cc_cliente',
            'Escriba la cédula del cliente dueño del crédito',
            ccCliente,
          );
        } else if (
          !/^\d{6,10}$/.test(ccCliente) &&
          !(
            esHistorica &&
            (esMarcadorDeCedula(ccCliente) ||
              esReferenciaHistoricaCliente(ccCliente)) &&
            ccsClientes.has(ccCliente)
          ) &&
          !(
            esHistorica &&
            esReferenciaClienteRegistrado(ccCliente) &&
            clientesPorCcBd.has(ccCliente)
          )
        ) {
          addError(
            'cc_cliente',
            'Debe ser solo dígitos, entre 6 y 10 caracteres',
            ccCliente,
          );
        } else if (
          !ccsClientes.has(ccCliente) &&
          !clientesPorCcBd.has(ccCliente)
        ) {
          addError(
            'cc_cliente',
            'El cliente no existe en la hoja Clientes ni en la base de datos',
            ccCliente,
          );
        } else if (
          tipoCarga === 'OPERATIVA' &&
          clientesHistoricos.has(ccCliente)
        ) {
          addError(
            'cc_cliente',
            'Verifique primero la ficha del cliente histórico antes de originar un crédito operativo.',
            ccCliente,
          );
        } else if (historicosSinRuta.has(ccCliente)) {
          addError(
            'cc_cliente',
            'Asigne una ruta al cliente histórico antes de confirmar este crédito.',
            ccCliente,
          );
        } else if (!ccsClientes.has(ccCliente) && ccsSinRutaBd.has(ccCliente)) {
          addError(
            'cc_cliente',
            'El cliente existe en la base pero no tiene ruta asignada. Agréguelo a la hoja Clientes con su Ruta código, o asígnele una ruta en el sistema antes de importar.',
            ccCliente,
          );
        }

        if (tipoPrestamo !== 'EFECTIVO' && tipoPrestamo !== 'ARTICULO') {
          addError(
            'tipo_credito',
            'Debe ser EFECTIVO o ARTICULO',
            tipoPrestamo,
          );
        }

        if (tipoPrestamo === 'ARTICULO') {
          if (referenciaArticulo.ambiguo) {
            addError(
              'producto_codigo',
              'El código sin ceros iniciales coincide con varios artículos. Use el código exacto.',
              codigoArticuloOriginal,
            );
          } else if (!productoCodigo) {
            // Mismo caso que la ruta: con el inventario vacio el desplegable de
            // esa columna no se pone, asi que decirle «es requerido» le señala
            // una celda cuando lo que falta es el paso anterior.
            addError(
              'producto_codigo',
              productosEnBd.size === 0
                ? 'Todavia no hay ningun articulo en el inventario: importe primero el inventario y vuelva a descargar la plantilla'
                : 'Es requerido para créditos de ARTICULO',
              productoCodigo,
            );
          } else if (
            !productosEnBd.has(productoCodigo) &&
            !(
              modoHistorico &&
              esHistorica &&
              (catalogoDelLibro.has(productoCodigo) ||
                esCodigoArticuloHistorico(productoCodigo))
            ) &&
            // En el libro integral (inventarioDelLibro) se admiten referencias ART-HIST-*
            // para créditos históricos cuyos artículos no tenían código comercial.
            // La autorización requiere todas las condiciones: libro integral, crédito
            // histórico sin afectación de caja y formato de referencia de historial.
            !(
              inventarioDelLibro &&
              esHistorica &&
              descontarCaja === 'NO' &&
              esCodigoArticuloHistorico(productoCodigo)
            )
          ) {
            addError(
              'producto_codigo',
              'El producto no existe en la base de datos (importe primero el inventario)',
              productoCodigo,
            );
          } else if (productoCodigo !== codigoArticuloOriginal) {
            addAdver(
              'producto_codigo',
              `Código original ${codigoArticuloOriginal} resuelto a ${productoCodigo} por ceros iniciales.`,
              codigoArticuloOriginal,
            );
          }
        }

        let montoEfectivo = monto;
        // Cuando la inicial cubre el precio ya se avisó con su propio mensaje;
        // repetir el genérico del monto solo confunde.
        let inicialCubreElPrecio = false;

        if (esHistorica && esArticulo) {
          if (crePrecioVentaExplicito && precioPactado === null) {
            addError(
              'precio_total_pactado',
              'Indique el Precio total de venta pactado, antes de descontar la inicial.',
              monto,
            );
          } else if (
            precioPactado !== null &&
            (!Number.isSafeInteger(precioPactado) || precioPactado <= 0)
          ) {
            addError(
              'precio_total_pactado',
              'Indique el precio pactado en pesos enteros, mayor a cero.',
              precioPactado,
            );
          } else if (
            precioPactado !== null &&
            cuotaInicial !== null &&
            cuotaInicial >= 0
          ) {
            const financiado = precioPactado - cuotaInicial;
            if (financiado <= 0) {
              inicialCubreElPrecio = true;
              addError(
                'cuota_inicial',
                'La inicial cubre o supera el precio pactado: no queda capital por financiar.',
                cuotaInicial,
              );
            } else if (
              creMontoFinanciado &&
              monto !== null &&
              monto !== financiado
            ) {
              addError(
                'monto',
                'El total financiado debe coincidir con el precio total pactado menos la cuota inicial.',
                monto,
              );
            } else if (
              !creMontoFinanciado &&
              monto !== null &&
              monto !== financiado &&
              monto !== precioPactado
            ) {
              addError(
                'monto',
                'El monto de la plantilla anterior no coincide con el precio pactado ni con el total financiado.',
                monto,
              );
            } else {
              montoEfectivo = financiado;
              if (!creMontoFinanciado || monto === null) {
                addAdver(
                  'monto',
                  'Total financiado deducido del precio pactado menos la inicial, sin usar el precio del catálogo.',
                  financiado,
                );
              }
            }
          } else if (monto === null) {
            addError(
              'precio_total_pactado',
              'Un crédito histórico necesita el total financiado o el precio pactado y la inicial. No se usa el precio actual del catálogo.',
              null,
            );
          } else if (cuotaInicial !== null && cuotaInicial > 0) {
            /*
             * ── El atajo que estaba aqui ────────────────────────────────────
             *
             * La condicion era `!creMontoFinanciado`, o sea: si la hoja traia
             * el encabezado «Total financiado» en vez del viejo «Monto», el
             * parser daba por hecho que la cifra ya venia con la inicial
             * descontada y la usaba tal cual.
             *
             * El encabezado no es evidencia. En
             * `Credisur datos originales plantilla unificada.xlsx`
             * (sha256 465f684d...a6666) la hoja Inicio, celda A13, dice
             * literalmente: «Creditos de articulo: se traslado el campo Monto
             * original sin reinterpretar su significado». La columna se
             * renombro; el numero de abajo no se toco.
             *
             * Y el catalogo del mismo libro apunta al contrario: de los 18
             * creditos comparables con un precio de catalogo del MISMO plazo y
             * codigo exacto, en 17 el monto historico esta mas cerca del precio
             * de venta que de la suma monto+inicial, y en 1 empata. Ninguno
             * favorece la suma. El caso de referencia, IMP-11811948-1: monto
             * 1.680.000 contra un precio de catalogo a 8 meses de 1.691.314,
             * mientras monto+inicial da 1.920.000, que no corresponde a ningun
             * precio del catalogo en ninguna version del inventario.
             *
             * Eso es evidencia auxiliar, no el contrato. Por eso aqui no se
             * elige la otra interpretacion: se deja de elegir. Con inicial
             * positiva y sin precio pactado, la fila no se puede importar sin
             * que alguien diga que significa esa cifra.
             *
             * El saldo coincidiendo no sirve para decidirlo: el error suma
             * +240.000 a la obligacion y el mismo +240.000 entra como abonado,
             * asi que 1.680.000-1.600.000 y 1.440.000-1.360.000 dan los dos
             * 80.000.
             */
            addError(
              'precio_total_pactado',
              'Indique el Precio total de venta pactado. Con una cuota inicial ' +
                'positiva, una sola cifra no dice si ya tiene la inicial descontada, ' +
                'y el encabezado de la columna no lo demuestra. No se usa el precio ' +
                'actual del catalogo.',
              monto,
            );
          }
        }

        if (esArticulo && !esHistorica && productoCodigo) {
          // Igual que createLoan: lo que se financia es el precio del plazo
          // menos la cuota inicial, no el precio completo.
          const precioPlazo = preciosPorPlazo.get(
            `${productoCodigo}|${plazoMeses ?? ''}`,
          );

          if (precioPlazo && precioPlazo > 0) {
            const inicial = Math.max(0, cuotaInicial ?? 0);

            // Si la inicial se come el precio no queda nada que financiar, y
            // un crédito sin monto no es un crédito. El error se nombra aquí
            // para que diga cuál es el problema: antes caía en la validación
            // genérica del monto y salía "Debe ser un número mayor a 0" sobre
            // una columna que el usuario ni siquiera había llenado.
            if (inicial >= precioPlazo) {
              inicialCubreElPrecio = true;
              addError(
                'cuota_inicial',
                inicial > precioPlazo
                  ? `La cuota inicial (${inicial}) es mayor que el precio del artículo a ${plazoMeses} meses (${precioPlazo}). Revise la inicial o el plazo.`
                  : `La cuota inicial (${inicial}) cubre todo el precio del artículo, así que no queda nada que financiar. Si el cliente pagó completo, es una venta de contado, no un crédito.`,
                leerValorCelda(celda(row, creCuotaInicial)),
              );
            } else {
              const financiado = precioPlazo - inicial;
              // La columna oculta «Total financiado» es de consulta: si trae
              // una cifra que no cuadra con precio del plazo menos inicial,
              // se rechaza en vez de dejar que pise el cálculo.
              if (
                monto !== null &&
                !Number.isNaN(monto) &&
                monto !== financiado
              ) {
                addError(
                  'monto',
                  `El total financiado informado (${monto}) no coincide con el precio del plazo (${precioPlazo}) menos la cuota inicial (${inicial}): ${financiado}. La columna es de solo consulta; revise la inicial, el plazo o el precio del artículo.`,
                  leerValorCelda(celda(row, creMonto)),
                );
              }
              montoEfectivo = financiado;
              addAdver(
                'monto',
                inicial > 0
                  ? `Se financia el precio del plazo (${precioPlazo}) menos la cuota inicial (${inicial}): ${financiado}.`
                  : `Se tomó el precio del plazo del artículo: ${precioPlazo}.`,
                financiado,
              );
            }
          } else if (
            productosEnBd.has(productoCodigo) &&
            (monto === null || Number.isNaN(monto) || monto <= 0)
          ) {
            addError(
              'monto',
              'El artículo no tiene precio para ese plazo. Escriba el monto a mano o agregue el precio en el inventario.',
              leerValorCelda(celda(row, creMonto)),
            );
          }
          // Sin precio de plazo y con monto escrito a mano se respeta la
          // cifra: es la válvula documentada para artículos sin tarifa.
        }

        if (
          !inicialCubreElPrecio &&
          !(esArticulo && esHistorica && montoEfectivo === null) &&
          (montoEfectivo === null ||
            Number.isNaN(montoEfectivo) ||
            montoEfectivo <= 0)
        ) {
          addError(
            'monto',
            'Escriba el monto del crédito: debe ser mayor a 0',
            leerValorCelda(celda(row, creMonto)),
          );
        }
        if (
          cuotaInicial !== null &&
          (Number.isNaN(cuotaInicial) || cuotaInicial < 0)
        ) {
          addError(
            'cuota_inicial',
            'Debe ser un número mayor o igual a 0',
            leerValorCelda(celda(row, creCuotaInicial)),
          );
        }
        if (esArticulo && cuotaInicial === null) {
          addError(
            'cuota_inicial',
            esHistorica
              ? 'La inicial histórica no está informada. Escriba 0 solo si se verificó que el crédito no tuvo inicial.'
              : 'Es obligatoria en un crédito de artículo: escriba cuánto entregó el cliente al llevarse el artículo, o 0 si no hubo inicial.',
            leerValorCelda(celda(row, creCuotaInicial)),
          );
        }
        if (esArticulo) {
          // El financiamiento ya está incluido en el precio del plazo del artículo,
          // así que no se cobra una tasa aparte.
          if (
            tasaInteres !== null &&
            !Number.isNaN(tasaInteres) &&
            tasaInteres > 0
          ) {
            addAdver(
              'tasa_interes',
              'Los créditos de artículo no llevan tasa: el interés ya está dentro del precio del plazo. Se ignorará.',
              tasaInteres,
            );
          }
        } else if (
          tasaInteres === null ||
          Number.isNaN(tasaInteres) ||
          tasaInteres < 0
        ) {
          addError(
            'tasa_interes',
            'Debe ser un número mayor o igual a 0',
            leerValorCelda(celda(row, creTasaInteres)),
          );
        }
        if (
          tasaInteresMora !== null &&
          (Number.isNaN(tasaInteresMora) || tasaInteresMora < 0)
        ) {
          addError(
            'tasa_interes_mora',
            'Debe ser un número mayor o igual a 0',
            leerValorCelda(celda(row, creTasaMora)),
          );
        }

        // `frecuenciaPago` es un `string` normalizado de la celda; `Object.values` de un
        // enum de Prisma da su union, que no acepta buscar un string suelto.
        if (
          !(Object.values(FrecuenciaPago) as string[]).includes(frecuenciaPago)
        ) {
          addError(
            'frecuencia_pago',
            'Debe ser DIARIO, SEMANAL, QUINCENAL o MENSUAL',
            frecuenciaPago,
          );
        }

        // El modal pide cantidad de cuotas y frecuencia, y de ahí deriva el plazo
        // en meses (que puede quedar fraccionario: 45 cuotas diarias = 1,5 meses).
        // La importación hace lo mismo, y acepta el camino inverso para créditos
        // antiguos que solo están documentados en meses.
        let cantidadCuotas = cantidadCuotasCelda;
        if (
          (cantidadCuotas === null || (esArticulo && !esHistorica)) &&
          plazoMeses !== null &&
          !Number.isNaN(plazoMeses)
        ) {
          const derivada = derivarCantidadCuotas(plazoMeses, frecuenciaPago);
          if (derivada > 0 && derivada !== cantidadCuotas) {
            cantidadCuotas = derivada;
            addAdver(
              'cantidad_cuotas',
              `Se calculó automáticamente en ${derivada} cuota(s) a partir del plazo y la frecuencia.`,
              derivada,
            );
          }
        }

        let plazoMesesEfectivo = plazoMeses;
        if (
          (plazoMesesEfectivo === null || Number.isNaN(plazoMesesEfectivo)) &&
          cantidadCuotas !== null &&
          !Number.isNaN(cantidadCuotas)
        ) {
          const derivado = derivarPlazoMeses(cantidadCuotas, frecuenciaPago);
          if (derivado > 0) {
            plazoMesesEfectivo = derivado;
            // Solo se avisa si la hoja tenía la columna y quedó vacía. Cuando la
            // hoja ni siquiera la trae, derivarlo es el comportamiento normal.
            if (crePlazoMeses) {
              addAdver(
                'plazo_meses',
                `Se calculó automáticamente en ${derivado} mes(es) a partir de las cuotas y la frecuencia, igual que el formulario de créditos.`,
                derivado,
              );
            }
          }
        }

        if (
          plazoMesesEfectivo === null ||
          Number.isNaN(plazoMesesEfectivo) ||
          plazoMesesEfectivo <= 0
        ) {
          addError(
            'plazo_meses',
            esArticulo
              ? 'Es requerido en créditos de artículo: es el plazo del plan que se le vendió al cliente'
              : 'No se pudo calcular: indique la cantidad de cuotas y la frecuencia, o escriba el plazo en meses',
            leerValorCelda(celda(row, crePlazoMeses)),
          );
        }

        if (
          cantidadCuotas === null ||
          Number.isNaN(cantidadCuotas) ||
          cantidadCuotas <= 0
        ) {
          addError(
            'cantidad_cuotas',
            'Debe ser un número mayor a 0',
            leerValorCelda(celda(row, creCantidadCuotas)),
          );
        } else if (!Number.isInteger(cantidadCuotas)) {
          addError(
            'cantidad_cuotas',
            'Debe ser un número entero',
            cantidadCuotas,
          );
        }

        if (!esArticulo) {
          if (!tipoAmortizacion) {
            addError(
              'tipo_amortizacion',
              'Debe ser "Interés simple" o "Amortización" (o dejarse vacío)',
              tipoAmortizacionRaw,
            );
          } else if (!tipoAmortizacionInformado) {
            addAdver(
              'tipo_amortizacion',
              'No se indicó el método, se asumió Interés simple (la tasa se aplica por cada mes de plazo).',
              '',
            );
          }
        }

        if (!fechaCredito) {
          addError(
            'fecha_credito',
            'Requerido y formato válido YYYY-MM-DD',
            leerValorCelda(celda(row, creFechaCredito)),
          );
        }

        // Una fecha mal escrita (p. ej. `02/09 2026`) ya no se interpreta a la
        // fuerza: `leerFecha` devuelve null. Si la celda TENÍA algo escrito, se
        // reporta la fila en vez de perder el dato en silencio.
        const avisarFechaInvalida = (
          campo: string,
          columna: number,
          fecha: Date | null,
        ) => {
          if (fecha) return;
          const escrito = leerTexto(celda(row, columna));
          if (!escrito) return;
          addError(
            campo,
            'Fecha no válida. Escríbela como AAAA-MM-DD (o DD/MM/AAAA)',
            leerValorCelda(celda(row, columna)),
          );
        };

        avisarFechaInvalida(
          'fecha_primer_cobro',
          creFechaPrimerCobro,
          fechaPrimerCobro,
        );
        avisarFechaInvalida(
          'fecha_ultimo_pago',
          creFechaUltimoPago,
          fechaUltimoPago,
        );

        if (
          fechaPrimerCobro &&
          fechaCredito &&
          fechaPrimerCobro < fechaCredito
        ) {
          addError(
            'fecha_primer_cobro',
            'No puede ser anterior a la fecha de crédito',
            leerValorCelda(celda(row, creFechaPrimerCobro)),
          );
        }

        if (tipoCarga !== 'HISTORICA' && tipoCarga !== 'OPERATIVA') {
          addError('tipo_carga', 'Debe ser HISTORICA u OPERATIVA', tipoCarga);
        }
        if (descontarCaja !== 'SI' && descontarCaja !== 'NO') {
          addError(
            'descontar_dinero_de_caja',
            'Debe ser SI o NO',
            descontarCaja,
          );
        }

        // ── Estado de avance: créditos que ya vienen abonados ────────────────
        const cuotasPagadasNum =
          cuotasPagadas === null || Number.isNaN(cuotasPagadas)
            ? 0
            : cuotasPagadas;
        const abonoAdicionalNum =
          abonoAdicional === null || Number.isNaN(abonoAdicional)
            ? 0
            : abonoAdicional;

        if (cuotasPagadas !== null && Number.isNaN(cuotasPagadas)) {
          addError(
            'cuotas_pagadas',
            'Debe ser un número entero mayor o igual a 0',
            leerValorCelda(celda(row, creCuotasPagadas)),
          );
        } else if (
          cuotasPagadasNum < 0 ||
          !Number.isInteger(cuotasPagadasNum)
        ) {
          addError(
            'cuotas_pagadas',
            'Debe ser un número entero mayor o igual a 0',
            leerValorCelda(celda(row, creCuotasPagadas)),
          );
        } else if (
          cantidadCuotas !== null &&
          !Number.isNaN(cantidadCuotas) &&
          cuotasPagadasNum > cantidadCuotas
        ) {
          addError(
            'cuotas_pagadas',
            `No puede superar la cantidad de cuotas del crédito (${cantidadCuotas})`,
            cuotasPagadasNum,
          );
        }

        if (
          abonoAdicional !== null &&
          (Number.isNaN(abonoAdicional) || abonoAdicionalNum < 0)
        ) {
          addError(
            'abono_adicional',
            'Debe ser un número mayor o igual a 0',
            leerValorCelda(celda(row, creAbonoAdicional)),
          );
        }

        if (
          totalAbonadoEscrito !== null &&
          (Number.isNaN(totalAbonadoEscrito) || totalAbonadoEscrito < 0)
        ) {
          addError(
            'total_abonado',
            'Escriba cuánto lleva pagado el cliente: un número mayor o igual a 0',
            leerValorCelda(celda(row, creTotalAbonado)),
          );
        }

        // Lo que el cliente lleva pagado, en una sola cifra.
        //
        // Si el archivo trae la columna nueva manda esa. Si es uno viejo, se
        // arma con las dos anteriores: las cuotas completas más el abono
        // suelto, que es como se venían sumando.
        const declaroTotalAbonado =
          creTotalAbonado > 0 &&
          totalAbonadoEscrito !== null &&
          !Number.isNaN(totalAbonadoEscrito);
        const abonadoDeclarado = declaroTotalAbonado
          ? Number(totalAbonadoEscrito)
          : null;

        const tieneAvance = declaroTotalAbonado
          ? Number(totalAbonadoEscrito) > 0
          : cuotasPagadasNum > 0 || abonoAdicionalNum > 0;

        if (tieneAvance && tipoCarga === 'OPERATIVA') {
          addError(
            'total_abonado',
            'Un crédito OPERATIVA se registra como nuevo: no puede traer nada abonado. Use tipo de carga HISTORICA.',
            abonadoDeclarado ?? cuotasPagadasNum,
          );
        }

        if (
          abonoAdicionalNum > 0 &&
          cantidadCuotas !== null &&
          cuotasPagadasNum >= cantidadCuotas
        ) {
          addError(
            'abono_adicional',
            'El crédito ya quedaría totalmente pagado con las cuotas indicadas: no puede haber abono adicional.',
            abonoAdicionalNum,
          );
        }

        if (fechaUltimoPago && fechaCredito && fechaUltimoPago < fechaCredito) {
          addError(
            'fecha_ultimo_pago',
            'No puede ser anterior a la fecha de crédito',
            leerValorCelda(celda(row, creFechaUltimoPago)),
          );
        }
        if (fechaUltimoPago && !tieneAvance) {
          addAdver(
            'fecha_ultimo_pago',
            'Se informó una fecha de último pago pero el crédito no tiene cuotas pagadas ni abonos: el dato se ignorará.',
            leerValorCelda(celda(row, creFechaUltimoPago)),
          );
        }

        if (esHistorica && descontarCaja === 'SI') {
          addError(
            'descontar_dinero_de_caja',
            'Un crédito histórico no puede generar un desembolso nuevo. Use NO.',
            descontarCaja,
          );
        }

        const tieneAvanceLegado =
          (cuotasPagadas !== null && Number.isFinite(cuotasPagadas)) ||
          (abonoAdicional !== null && Number.isFinite(abonoAdicional));
        if (esHistorica && !declaroTotalAbonado && !tieneAvanceLegado) {
          addError(
            'total_abonado',
            'El avance histórico es desconocido. Escriba el total abonado; use 0 solo si se verificó que no hubo abonos.',
            null,
          );
        }

        if (
          saldoInformado !== null &&
          (!Number.isSafeInteger(saldoInformado) || saldoInformado < 0)
        ) {
          addError(
            'saldo_informado',
            'Indique el saldo registrado por cartera en pesos enteros, mayor o igual a 0.',
            leerValorCelda(celda(row, creSaldoInformado)),
          );
        }
        if (!esHistorica && saldoInformado !== null) {
          addError(
            'saldo_informado',
            'El saldo informado por cartera solo aplica a créditos históricos.',
            saldoInformado,
          );
        }
        // Aqui iba una advertencia por credito diciendo que moveria caja. Se
        // quito: la vista de impacto que se muestra antes de confirmar ya lo
        // dice mejor y de una sola vez (cuanto sale, de que caja y con que saldo
        // queda). Repetirlo por fila solo llenaba de ruido la lista de
        // advertencias, y encima nombraba una columna que ya no esta en la
        // plantilla.
        if (tipoCarga === 'OPERATIVA' && tipoPrestamo === 'ARTICULO') {
          addAdver(
            'tipo_carga',
            'Al confirmar se descontará una unidad del inventario y se registrará la venta del artículo.',
            tipoCarga,
          );
        }

        if (tieneError) {
          filasConError++;
          creditosConError++;
          return;
        }

        // Esta guarda no se cumple nunca: unas lineas arriba, `if (!tipoAmortizacion)`
        // llama a `addError`, que activa `tieneError`, y el `return` de arriba ya salio.
        // Esta aqui porque TypeScript no puede seguir ese efecto y de otro modo hay que
        // castear el `| null` en las dos llamadas de abajo.
        if (!tipoAmortizacion) return;

        const tasaInteresEfectiva = esArticulo ? 0 : (tasaInteres ?? 0);
        const interesTotal = esArticulo
          ? 0
          : calcularInteresTotal(
              tipoAmortizacion,
              montoEfectivo as number,
              tasaInteresEfectiva,
              plazoMesesEfectivo as number,
            );
        const totalCredito = pesos((montoEfectivo as number) + interesTotal);

        // El reparto sale de `construirTablaCuotas`, que es la misma que arma
        // las cuotas al confirmar. Antes aquí se dividía el total entre el
        // número de cuotas y se redondeaba, y eso no es lo que hace el
        // sistema: trunca capital e interés por separado y deja el residuo en
        // la última cuota. La vista previa mostraba un saldo que después no
        // coincidía con el guardado, por unos pesos.
        const tablaCuotas = construirTablaCuotas(
          tipoAmortizacion,
          montoEfectivo as number,
          interesTotal,
          cantidadCuotas as number,
        );
        const valorCuota = tablaCuotas[0]?.monto ?? 0;
        if (
          valorCuotaPactado !== null &&
          (!esArticulo ||
            !esHistorica ||
            !Number.isSafeInteger(valorCuotaPactado) ||
            valorCuotaPactado <= 0 ||
            valorCuotaPactado !== valorCuota)
        ) {
          addError(
            'valor_cuota_pactado',
            `El valor pactado debe corresponder a la primera cuota de un crédito de artículo histórico. Valor calculado: ${valorCuota}. Revise antes de confirmar.`,
            valorCuotaPactado,
          );
          filasConError++;
          creditosConError++;
          return;
        }

        // Con la columna nueva, lo abonado es lo que se escribió y punto. Con
        // un archivo viejo hay que reconstruirlo: las cuotas completas valen lo
        // que dice la tabla, más el abono suelto.
        const cuotasCubiertas = Math.max(
          0,
          Math.min(Math.trunc(cuotasPagadasNum), tablaCuotas.length),
        );
        const totalAbonado =
          abonadoDeclarado ??
          tablaCuotas
            .slice(0, cuotasCubiertas)
            .reduce((suma, cuota) => suma + cuota.monto, 0) + abonoAdicionalNum;

        if (totalAbonado > totalCredito) {
          errores.push({
            hoja: nombre,
            fila: rowNumber,
            campo: 'total_abonado',
            mensaje: `Lo abonado (${totalAbonado}) supera el total del crédito (${totalCredito}). Concilie la obligación original y sus abonos antes de confirmar.`,
            valor: totalAbonado,
          });
          filasConError++;
          creditosConError++;
          return;
        }

        const saldoPendiente = pesos(totalCredito - totalAbonado);
        if (
          esHistorica &&
          saldoInformado !== null &&
          saldoInformado !== saldoPendiente
        ) {
          addError(
            'saldo_informado',
            `El saldo informado (${saldoInformado}) no coincide con el calculado (${saldoPendiente}). Diferencia: ${saldoPendiente - saldoInformado}. Concilie antes de confirmar.`,
            saldoInformado,
          );
          filasConError++;
          creditosConError++;
          return;
        }

        creditosValidar.push({
          accion,
          esActualizacion,
          codigoImp,
          numeroPrestamo,
          ccCliente,
          tipoPrestamo,
          productoCodigo,
          monto: montoEfectivo,
          precioVentaPactado:
            esArticulo && esHistorica
              ? (precioPactado ?? undefined)
              : undefined,
          cuotaInicial: cuotaInicial ?? undefined,
          tasaInteres: tasaInteresEfectiva,
          tasaInteresMora: tasaInteresMora ?? undefined,
          frecuenciaPago,
          cantidadCuotas,
          // Fraccionario para el cálculo de interés; entero al guardar en la base.
          plazoMeses: plazoMesesEfectivo,
          plazoMesesPersistir: plazoMesesPersistido(
            plazoMesesEfectivo as number,
          ),
          tipoAmortizacion,
          fechaCredito,
          fechaPrimerCobro,
          tipoCarga,
          descontarCaja,
          garantia,
          notas,
          cuotasPagadas: cuotasPagadasNum,
          abonoAdicional: abonoAdicionalNum,
          fechaUltimoPago,
          interesTotal,
          totalCredito,
          valorCuota,
          totalAbonado,
          saldoPendiente,
          saldoInformado: saldoInformado ?? undefined,
          fila: rowNumber,
          // De qué hoja salió: en las dos hojas de crédito la primera fila es
          // la 7, así que decir "fila 7" a secas no distingue una de la otra.
          hoja: nombre,
        });
      });

      const avisoCreditos = avisarFilasFueraDeRango(
        filasCreditos,
        nombre,
        workbook,
      );
      if (avisoCreditos) {
        (capacidad !== null ? errores : advertencias).push({
          hoja: nombre,
          ...avisoCreditos,
        });
      }

      porHoja[nombre] = {
        totalFilas: totalCreditos,
        filasValidas: totalCreditos - creditosConError,
        filasConError: creditosConError,
      };
    }

    // Vista previa del impacto en caja: lo que va a pasar al confirmar, con la
    // cifra y el motivo. Se calcula aquí, con el saldo real del momento, para
    // que el usuario lo vea antes de decidir.
    const impactoCaja = await this.calcularImpactoCaja(
      creditosValidar,
      totalCreditosHistoricos,
    );
    if (inventarioDelLibro) {
      for (const credito of creditosValidar) {
        if (
          credito.tipoPrestamo !== 'ARTICULO' ||
          credito.tipoCarga !== 'OPERATIVA' ||
          credito.esActualizacion
        )
          continue;
        const disponible = stockPorCodigo.get(credito.productoCodigo) ?? 0;
        if (disponible > 0) {
          stockPorCodigo.set(credito.productoCodigo, disponible - 1);
        } else {
          errores.push({
            hoja: credito.hoja,
            fila: credito.fila,
            campo: 'stock',
            mensaje:
              'No hay existencias suficientes para entregar este artículo.',
            valor: credito.productoCodigo,
          });
        }
      }
    }

    return {
      tipo: 'clientes-creditos',
      archivo: fileName,
      modoHistorico,
      impactoCaja,
      resumen: {
        totalFilas,
        filasValidas: totalFilas - filasConError,
        filasConError,
        advertencias: advertencias.length,
        porHoja,
      },
      clientes: clientesValidar,
      creditos: creditosValidar,
      errores,
      advertencias,
    };
  }

  /**
   * Resume qué movimientos hará la confirmación y si la caja alcanza.
   *
   * Solo los créditos OPERATIVA mueven algo: los históricos se registran sin
   * tocar caja porque ese dinero se entregó antes de usar el sistema. El saldo
   * se consulta al validar y no se guarda en la plantilla: cambia a cada rato,
   * y una cifra vieja dentro del archivo engañaría más de lo que ayuda.
   */
  // `CreditoImportado` es lo que este metodo recibe de verdad: son los mismos creditos
  // que se metieron en `creditosValidar`. Se reutiliza el tipo del DTO.
  private async calcularImpactoCaja(
    creditos: CreditoImportado[],
    totalHistoricosLeidos = 0,
  ) {
    const operativos = creditos.filter((c) => c.tipoCarga === 'OPERATIVA');

    const movimientos = operativos.map((credito) => {
      const esArticulo = credito.tipoPrestamo === 'ARTICULO';
      const inicial = Number(credito.cuotaInicial || 0);
      return esArticulo
        ? {
            fila: credito.fila,
            hoja: credito.hoja,
            numeroPrestamo: credito.numeroPrestamo,
            ccCliente: credito.ccCliente,
            tipo: 'ARTICULO' as const,
            concepto: 'Sale 1 unidad del inventario',
            porque: 'El artículo se entrega al cliente al confirmar',
            salidaEfectivo: 0,
            entradaEfectivo: inicial,
            unidadesInventario: 1,
          }
        : {
            fila: credito.fila,
            hoja: credito.hoja,
            numeroPrestamo: credito.numeroPrestamo,
            ccCliente: credito.ccCliente,
            tipo: 'EFECTIVO' as const,
            concepto: 'Sale efectivo de la Caja de Oficina',
            porque: 'El crédito se desembolsa al cliente al confirmar',
            salidaEfectivo: Number(credito.monto || 0),
            entradaEfectivo: 0,
            unidadesInventario: 0,
          };
    });

    const totalSalida = movimientos.reduce((a, m) => a + m.salidaEfectivo, 0);
    const totalEntrada = movimientos.reduce((a, m) => a + m.entradaEfectivo, 0);

    const cajaOficina = await this.prisma.caja.findFirst({
      where: { codigo: 'CAJA-OFICINA' },
      select: { nombre: true, saldoActual: true },
    });
    const saldoCajaOficina = Number(cajaOficina?.saldoActual || 0);

    return {
      hayMovimientos: movimientos.length > 0,
      creditosHistoricos: Math.max(
        creditos.length - operativos.length,
        totalHistoricosLeidos,
      ),
      creditosOperativos: operativos.length,
      totalSalida,
      totalEntrada,
      unidadesInventario: movimientos.reduce(
        (a, m) => a + m.unidadesInventario,
        0,
      ),
      cajaOficinaEncontrada: Boolean(cajaOficina),
      nombreCaja: cajaOficina?.nombre ?? 'Caja de Oficina',
      saldoCajaOficina,
      alcanzaElSaldo: totalSalida <= saldoCajaOficina,
      faltante: Math.max(0, totalSalida - saldoCajaOficina),
      movimientos,
    };
  }
}
