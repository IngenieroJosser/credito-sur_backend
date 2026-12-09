/**
 * La proyeccion de la jornada del cobrador.
 *
 * Esto vivia dentro de `routes.service.ts`: `proyectarVisitas` con 1.165 lineas
 * y siete ayudantes, 1.576 en total, casi una cuarta parte de un archivo de
 * 6.745. Lo que lo hace separable esta medido y no es el tamano: **no toca la
 * base de datos ni abre transaccion**. Es una funcion de `(rutaId, fechaKey,
 * datos)` a la jornada, y los datos los carga `cargarVisitas` antes.
 *
 * Por eso sale como funciones y no como un servicio: no tiene dependencias que
 * inyectar. El servicio conserva `proyectarVisitas` como metodo privado que
 * delega aqui, asi que ni sus llamadores ni las pruebas que lo espian notan el
 * cambio.
 *
 * De los siete ayudantes solo se exportan TRES --`resolveEstadoGestionCierrePendiente`,
 * `computePendienteOperativoPrestamo` y `buildObligacionesOperativas`--, que son
 * los que el servicio sigue usando fuera de la proyeccion. Los otros cuatro se
 * contaron primero como compartidos y luego se midio que todos sus usos estaban
 * DENTRO del bloque movido, asi que se quedan privados del modulo.
 *
 * La salida esta caracterizada en `la-proyeccion-de-la-jornada-sale-igual.spec.ts`,
 * con las once cifras que mueven dinero en claro y una huella del resto.
 */

import { Prisma } from '@prisma/client';

import {
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';
import {
  getCuotaFechaEfectivaKeyRuta,
  getEstadoRevisionOperacion,
  isPrestamoOperativoRuta,
  resolveCuotaObjetivoOperativa,
  isObligacionOperativaRuta,
  normalizeUpper,
  debeQuitarseVisitaSaldadaSinGestion,
  type CuotaOperativa,
  type PrestamoOperativo,
} from './ruta-operational-rules';
import { type DatosVisitas } from './datos-visitas';
import { objetoDeJson, textoDeJson } from '../common/json.util';
import { computeEficienciaRecaudo } from '../reports/meta-recaudo';
import { ORIGEN_OFICINA } from '../payments/origen-de-gestion';

/**
 * Un credito dentro de una visita del dia.
 *
 * No es el credito de Prisma: los tres bloques que arman las visitas parten del
 * credito y le agregan dos campos calculados (`estadoGestion` y
 * `montoMetaOperativaPendiente`) mas la cuota objetivo ya resuelta. Se declaran
 * solo los campos que alguien lee —contados: once—, no el credito entero, porque
 * el resto llega por el spread y nadie lo consulta aqui.
 */
export interface PrestamoDeVisita {
  id: string;
  numeroPrestamo: string;
  estado: string;
  monto: Prisma.Decimal | number;
  saldoPendiente: Prisma.Decimal | number;
  cantidadCuotas: number;
  frecuenciaPago: string;
  cuotas?: Array<{ monto: Prisma.Decimal | number }>;
  estadoGestion?: string | null;
  montoMetaOperativaPendiente?: number;
  cuotaObjetivo?: CuotaOperativa | null;
  // Lo que agregan las pasadas posteriores y lee `buildObligacionesOperativas`:
  // el estado de aprobacion y de efecto provisional, la etiqueta de revision, y
  // la gestion y el recaudo por credito.
  estadoAprobacion?: string | null;
  estadoEfectoProvisional?: string | null;
  esProvisional?: boolean;
  esRevertido?: boolean;
  etiquetaRevision?: string | null;
  estadoVisita?: string | null;
  notasVisita?: string | null;
  recaudadoDelDia?: number;
  recaudadoHoy?: number;
  proximaCuota?: CuotaOperativa | null;
}

/**
 * Una visita del dia, tal como la arma `getDailyVisits`.
 *
 * Antes esto era `any[]` y no habia en ningun sitio una descripcion de lo que la
 * ruta devuelve, aunque lo arman tres `push` distintos y luego dos pasadas lo
 * mutan. Las ocho primeras claves las ponen los tres; las cinco marcadas como
 * opcionales solo las ponen los dos bloques sinteticos (el de reprogramaciones y
 * el de cierre pendiente) y la pasada que reparte lo recaudado.
 *
 * La cuota objetivo va como `CuotaOperativa` y no con una forma propia: es el tipo
 * que las reglas de ruta ya declararon para estas cuotas, que llegan con formas
 * distintas segun la pantalla.
 */
export interface VisitaDelDia {
  asignacionId: string | null;
  ordenVisita: number;
  cliente: {
    id: string;
    codigo: string | null;
    dni: string | null;
    nombres: string;
    apellidos: string;
    telefono: string | null;
    direccion: string | null;
    nivelRiesgo: string;
    prestamosActivos: number;
  };
  prestamos: PrestamoDeVisita[];
  cuotaObjetivo: CuotaOperativa | null;
  prestamoObjetivoId: string | null;
  cuotaObjetivoId: string | null;
  /** Deprecado: se mantiene por compatibilidad temporal. */
  cuotaObjetivoPrestamoId: string | null;
  registroSintetico?: boolean;
  origenGestion?: string;
  recaudadoDelDia?: number;
  estadoVisita?: string | null;
  notasVisita?: string | null;
  /**
   * NADIE escribe este campo en la visita: `estadoGestion` se pone en los
   * CREDITOS de dentro, y `getDailyVisits` devuelve las visitas tal cual. El
   * estado de la visita esta en `estadoVisita`, que si se rellena.
   *
   * Se conserva declarado porque queda una lectura, en
   * `resolveEstadoGestionPrestamo`, escrita como
   * `visita?.estadoVisita || visita?.estadoGestion`: el respaldo no entra nunca,
   * pero el orden ya era el correcto.
   *
   * `notificaciones.gateway` leia solo este campo para contar ausentes y
   * faltantes, y por eso los ausentes salian siempre en 0. Ya lee `estadoVisita`.
   */
  estadoGestion?: string | null;
  /**
   * Nadie lo escribe. Los consumidores lo leen como respaldo de `cliente.id`
   * (`v.cliente?.id || v.clienteId`), y ese respaldo no entra nunca. Se declara
   * para que el tipo lo diga en vez de esconderlo.
   */
  clienteId?: string;
}

export function proyectarVisitas(
  rutaId: string,
  fechaKey: string,
  datos: DatosVisitas,
) {
  const {
    jornada,
    pagosDeHoy,
    resumenPagosPorPrestamo,
    asignaciones,
    registrosVisitas,
    reprogramacionesJornada,
    gastosFinal,
  } = datos;
  const { startDate: fInicio, endDate: fFin } =
    getBogotaStartEndOfDayFromKey(fechaKey);

  // Mapear pagos por cliente para asignar a visitas
  const pagosPorCliente: Record<string, number> = {};
  pagosDeHoy.forEach((p) => {
    pagosPorCliente[p.clienteId] =
      (pagosPorCliente[p.clienteId] || 0) + Number(p.montoTotal || 0);
  });

  /**
   * Lo mismo pero por CRÉDITO, que es como lo necesita la pantalla.
   *
   * El agrupado de arriba es por cliente, y la pantalla del cobrador trabaja
   * por obligación: un cliente puede tener dos créditos en la misma ruta y
   * haber pagado solo uno.
   *
   * Por eso el frontend se descargaba el historial COMPLETO de pagos y
   * rehacía esta cuenta en el navegador. Medido al entrar como cobrador con
   * 64.088 pagos en la base: 5.918 KB en 52 peticiones, de las cuales 26 eran
   * `/payments?page=N&limit=200` —`obtenerPagos({ limit: 5000 })` pide al
   * servidor de 200 en 200—. En el teléfono del cobrador, con datos móviles,
   * eso es el historial entero de la financiera cada vez que abre la app.
   *
   * Los pagos de hoy de esta ruta ya estaban cargados aquí (`pagosDeHoy`,
   * con los filtros correctos, incluido el caso del cierre pendiente): esto
   * solo los agrupa de otra forma. No añade ninguna consulta.
   */
  const recaudadoHoyPorPrestamo: Record<string, number> = {};
  pagosDeHoy.forEach((p) => {
    if (!p.prestamoId) return;
    recaudadoHoyPorPrestamo[p.prestamoId] =
      (recaudadoHoyPorPrestamo[p.prestamoId] || 0) + Number(p.montoTotal || 0);
  });

  /**
   * Quien cobro hoy cada credito.
   *
   * Se queda con el ULTIMO pago del dia: si hubo varios, el que cierra la
   * visita es el que se cuenta en pantalla.
   */
  const cobradoPorPorPrestamo: Record<
    string,
    { id: string; nombre: string; rol: string }
  > = {};
  pagosDeHoy.forEach((p) => {
    if (!p.prestamoId) return;

    /*
     * El pago que recibio la oficina.
     *
     * Su `cobradorId` es el cobrador de la RUTA —se fuerza asi para que el
     * recaudo y la meta lo cuenten, que el cliente pago su cuota— de modo
     * que por ese campo no se distingue de un cobro en la calle, y la
     * tarjeta se quedaba muda: el cobrador veia al cliente pagado sin saber
     * que el dinero esta en CAJA-OFICINA y no lo tiene que pedir.
     *
     * `OFICINA` no es el id de ningun usuario: es un centinela para que
     * `cobradoPorOtro` —que compara contra `visita.cobradorId`— se active.
     * El id real de quien registro queda en la `Transaccion`
     * (`creadoPorId`), que es donde se audita.
     */
    if (String(p.origenGestion || '').toUpperCase() === ORIGEN_OFICINA) {
      cobradoPorPorPrestamo[p.prestamoId] = {
        id: ORIGEN_OFICINA,
        nombre: 'la oficina',
        rol: ORIGEN_OFICINA,
      };
      return;
    }

    if (!p.cobrador) return;
    const nombre =
      `${p.cobrador.nombres || ''} ${p.cobrador.apellidos || ''}`.trim();
    if (!nombre) return;
    cobradoPorPorPrestamo[p.prestamoId] = {
      id: p.cobrador.id,
      nombre,
      rol: String(p.cobrador.rol || ''),
    };
  });

  const fechaUltimoPagoPorPrestamo: Record<string, number> = {};
  const totalPagadoPorPrestamo: Record<string, number> = {};
  for (const fila of resumenPagosPorPrestamo) {
    const t = new Date(fila.ultimoPago).getTime();
    if (!Number.isNaN(t)) fechaUltimoPagoPorPrestamo[fila.prestamoId] = t;
    totalPagadoPorPrestamo[fila.prestamoId] = Number(fila.totalPagado || 0);
  }

  const visitasDelDia: VisitaDelDia[] = [];

  const clientesProcesados = new Set<string>();

  for (const asignacion of asignaciones) {
    const cliente = asignacion.cliente;

    // Si el cliente ya fue agregado a la lista de hoy (evitar duplicados por múltiples asignaciones)
    if (clientesProcesados.has(cliente.id)) continue;

    // Step 0: Check if this client has any payment today
    const tienePagoHoy = Number(pagosPorCliente[cliente.id] || 0) > 0;

    // Step 1: Get prestamos that are operationally valid OR are paid but have a payment today
    let prestamosConPrestamoOperativo = (cliente.prestamos || []).filter(
      (prestamo) => isPrestamoOperativoRuta(prestamo),
    );

    // Si el cliente pagó hoy, incluir también sus préstamos ya pagados
    if (tienePagoHoy) {
      const prestamosPagados = (cliente.prestamos || []).filter(
        (prestamo) =>
          normalizeUpper(prestamo?.estado) === 'PAGADO' &&
          !prestamosConPrestamoOperativo.some((p) => p.id === prestamo.id),
      );
      prestamosConPrestamoOperativo = [
        ...prestamosConPrestamoOperativo,
        ...prestamosPagados,
      ];
    }

    // Step 2: For each prestamo, resolve cuota objetivo and validate obligacion operativa
    const prestamosOperativos = prestamosConPrestamoOperativo
      .map((prestamo) => {
        // Se declara el tipo para que las dos ramas del `||` no formen una
        // union: la de la izquierda ya es `CuotaOperativa` y la de la derecha es
        // la cuota tal como la trae Prisma. Sin esto, leer abajo los campos que
        // estas reglas manejan (`montoCuota`, `montoNominal`,
        // `saldoExigibleEnFechaOperativa`) no compilaba, y era lo que tapaba el
        // `as any` de mas abajo.
        const cuotaObjetivoBase: CuotaOperativa | null | undefined =
          resolveCuotaObjetivoOperativa(prestamo, fechaKey) ||
          (prestamo.cuotas.length > 0
            ? [...prestamo.cuotas]
                .sort((a, b) =>
                  getCuotaFechaEfectivaKeyRuta(a).localeCompare(
                    getCuotaFechaEfectivaKeyRuta(b),
                  ),
                )
                .find(
                  (c) =>
                    getCuotaFechaEfectivaKeyRuta(c) <= fechaKey &&
                    !['ANULADO', 'ANULADA'].includes(
                      // `estadoActual` no existe en la cuota de Prisma, asi
                      // que el `|| c.estadoActual` que habia aqui nunca entraba.
                      normalizeUpper(c.estado),
                    ),
                )
            : null);

        if (!cuotaObjetivoBase) return null;

        const isValid =
          isObligacionOperativaRuta(
            { prestamo, cuota: cuotaObjetivoBase },
            fechaKey,
          ) ||
          (tienePagoHoy && normalizeUpper(prestamo?.estado) === 'PAGADO');

        if (!isValid) return null;

        return {
          prestamo,
          cuotaObjetivoBase,
        };
      })
      .filter((entrada): entrada is NonNullable<typeof entrada> =>
        Boolean(entrada),
      );

    // Step 3: If no operational prestamos AND no payment today, don't add to visitas
    if (prestamosOperativos.length === 0 && !tienePagoHoy) continue;

    {
      // Calcular la cuotaObjetivo de cada prestamo
      const prestamosConCuotaObjetivo = prestamosOperativos.map(
        ({ prestamo, cuotaObjetivoBase }) => {
          const estadoRevision = getEstadoRevisionOperacion(prestamo);
          /*
           * El total de la deuda del crédito.
           *
           * Cuando las cuotas vienen acotadas por fecha -el camino del
           * LISTADO, ver `cuotasHastaLaFecha`-, sumar el arreglo daría MENOS
           * de lo que el cliente debe, porque faltan las cuotas futuras. En
           * ese caso la cifra sale del `SUM` de la base, que es exacta. En el
           * camino del cobrador, que trae todas las cuotas, no hay mapa y se
           * suma el arreglo como siempre.
           */
          const montoTotalCuotas =
            datos.totalCuotasPorPrestamo?.get(prestamo.id) ??
            prestamo.cuotas.reduce((sum, c) => sum + Number(c.monto), 0);
          const cuotaObjetivo = {
            ...cuotaObjetivoBase,
            montoCuota: Number(
              cuotaObjetivoBase.montoCuota ?? cuotaObjetivoBase.monto ?? 0,
            ),
            montoNominal: Number(
              cuotaObjetivoBase.montoNominal ??
                cuotaObjetivoBase.montoCuota ??
                cuotaObjetivoBase.monto ??
                0,
            ),
            montoPagado: Number(cuotaObjetivoBase.montoPagado ?? 0),
            saldoExigibleEnFechaOperativa: Math.max(
              0,
              Number(
                cuotaObjetivoBase.saldoExigibleEnFechaOperativa ??
                  Number(
                    cuotaObjetivoBase.montoCuota ??
                      cuotaObjetivoBase.monto ??
                      0,
                  ) - Number(cuotaObjetivoBase.montoPagado ?? 0),
              ),
            ),
            fechaEfectiva: getCuotaFechaEfectivaKeyRuta(cuotaObjetivoBase),
          };
          return {
            id: prestamo.id,
            numeroPrestamo: prestamo.numeroPrestamo,
            monto: Number(prestamo.monto),
            saldoPendiente: Number(prestamo.saldoPendiente),
            frecuenciaPago: prestamo.frecuenciaPago,
            cantidadCuotas: prestamo.cantidadCuotas,
            estado: prestamo.estado,
            // Lo cobrado hoy a ESTE crédito y la fecha de su último
            // pago. Son los dos únicos datos por los que la pantalla del
            // cobrador se descargaba el historial completo de pagos: el
            // primero para el recaudo del día y el segundo para ordenar
            // las visitas.
            recaudadoHoy: recaudadoHoyPorPrestamo[prestamo.id] || 0,
            // Quien lo cobro, para que la pantalla pueda decirlo cuando no
            // es el cobrador de la ruta.
            cobradoPor: cobradoPorPorPrestamo[prestamo.id] || null,
            fechaUltimoPago: fechaUltimoPagoPorPrestamo[prestamo.id] || 0,
            recaudadoTotal: totalPagadoPorPrestamo[prestamo.id] || 0,
            estadoAprobacion: estadoRevision.estadoAprobacion,
            estadoEfectoProvisional: estadoRevision.estadoEfectoProvisional,
            esProvisional: estadoRevision.esProvisional,
            esRevertido: estadoRevision.esRevertido,
            etiquetaRevision: estadoRevision.etiquetaRevision,
            montoMetaOperativaPendiente:
              cuotaObjetivo.saldoExigibleEnFechaOperativa ??
              computePendienteOperativoPrestamo(prestamo, fechaKey),
            proximaCuota: {
              id: cuotaObjetivo.id,
              numeroCuota: cuotaObjetivo.numeroCuota,
              monto: cuotaObjetivo.montoCuota,
              montoTotalDeuda: montoTotalCuotas,
              montoNominal: cuotaObjetivo.montoNominal,
              montoPagado: cuotaObjetivo.montoPagado,
              saldoExigibleEnFechaOperativa:
                cuotaObjetivo.saldoExigibleEnFechaOperativa,
              estado: cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado,
              fechaVencimiento: cuotaObjetivo.fechaVencimiento,
              fechaVencimientoProrroga: cuotaObjetivo.fechaVencimientoProrroga,
              fechaEfectiva: cuotaObjetivo.fechaEfectiva,
              enProrroga:
                String(
                  cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado,
                ).toUpperCase() === 'PRORROGADA',
            },
            cuotaObjetivo,
          };
        },
      );
      // Una primera elección: el primer préstamo con cuotaObjetivo.
      //
      // Aquí no se prioriza por pagable/reprogramable, y no hace falta: la
      // priorización SÍ ocurre, más abajo. La pasada que reasigna el objetivo
      // busca `montoMetaOperativaPendiente > 0`, que se rellena desde
      // `cuotaObjetivo.saldoExigibleEnFechaOperativa`, y eso es exactamente
      // `puedePagar || puedeReprogramar`: las dos banderas exigen ese mismo
      // saldo mayor que cero. Si lo encuentra, sobrescribe `prestamoObjetivoId`.
      //
      // Antes había aquí un `find` que buscaba `puedePagar || puedeReprogramar`
      // en este objeto, que no lleva esas dos claves, así que no acertaba nunca
      // y el resultado salía siempre del segundo `find`. Era redundante además
      // de muerto. Lo fija la prueba "se elige el credito que todavia debe".
      const prestamoObjetivo =
        prestamosConCuotaObjetivo.find((p) => p.cuotaObjetivo) || null;

      const clienteCuotaObjetivo = prestamoObjetivo?.cuotaObjetivo || null;
      const prestamoObjetivoId = prestamoObjetivo?.id || null;
      const cuotaObjetivoId = clienteCuotaObjetivo?.id || null;

      visitasDelDia.push({
        asignacionId: asignacion.id,
        ordenVisita: asignacion.ordenVisita,
        cliente: {
          id: cliente.id,
          codigo: cliente.codigo,
          dni: cliente.dni,
          nombres: cliente.nombres,
          apellidos: cliente.apellidos,
          telefono: cliente.telefono,
          direccion: cliente.direccion,
          nivelRiesgo: cliente.nivelRiesgo,
          prestamosActivos: prestamosOperativos.length,
        },
        prestamos: prestamosConCuotaObjetivo,
        cuotaObjetivo: clienteCuotaObjetivo,
        prestamoObjetivoId,
        cuotaObjetivoId,
        // Deprecado: mantener para compatibilidad temporal
        cuotaObjetivoPrestamoId: cuotaObjetivoId,
      });

      clientesProcesados.add(cliente.id);
    }
  }

  const visitasMap = new Map(registrosVisitas.map((r) => [r.clienteId, r]));
  // El tipo del valor se DERIVA de la consulta que lo llena, igual que `visitasMap`
  // de la linea de arriba, que ya lo inferia por construirse con datos.
  const visitasMapPorPrestamo = new Map<
    string,
    (typeof registrosVisitas)[number]
  >();
  registrosVisitas.forEach((registro) => {
    const clienteId = String(registro?.clienteId || '');
    const prestamoId = String(registro?.prestamoId || '');
    if (clienteId && prestamoId) {
      visitasMapPorPrestamo.set(`${clienteId}:${prestamoId}`, registro);
    }
  });
  const clientesRutaIds = [
    ...new Set(
      asignaciones.map((a) => a?.cliente?.id || a?.clienteId).filter(Boolean),
    ),
  ];
  const resolvePrestamoIdFromReprogramacion = (
    aprobacion: {
      datosSolicitud?: Prisma.JsonValue;
      referenciaId?: string | null;
    } | null,
  ): string | null => {
    const datos = objetoDeJson(aprobacion?.datosSolicitud);

    const prestamoIdDirecto = (textoDeJson(datos.prestamoId) ?? '').trim();
    if (prestamoIdDirecto) return prestamoIdDirecto;

    const cuotaId = (
      textoDeJson(datos.cuotaId) ||
      aprobacion?.referenciaId ||
      ''
    ).trim();
    if (!cuotaId) return null;

    for (const asignacion of asignaciones) {
      const prestamos = asignacion?.cliente?.prestamos || [];

      for (const prestamo of prestamos) {
        const cuotas = prestamo?.cuotas || [];

        const pertenece = cuotas.some(
          (cuota) => String(cuota?.id || '') === cuotaId,
        );

        if (pertenece) {
          return String(prestamo.id);
        }
      }
    }

    return null;
  };

  // El tipo del valor se DERIVA de la consulta que lo llena, con
  // `(typeof reprogramacionesJornada)[number]`. Era `Map<string, any>`, y de ahi salia
  // el `any` de las dos variables del objetivo mas abajo.
  type ReprogramacionDeJornada = (typeof reprogramacionesJornada)[number];
  const reprogramacionPorPrestamo = new Map<string, ReprogramacionDeJornada>();

  reprogramacionesJornada.forEach((aprobacion) => {
    const datos = objetoDeJson(aprobacion?.datosSolicitud);
    const clienteId = textoDeJson(datos.clienteId) ?? '';
    const fechaGestion =
      textoDeJson(datos.fechaOperativaRuta) ??
      textoDeJson(datos.fechaGestionOriginal) ??
      '';

    if (
      !clienteId ||
      !clientesRutaIds.includes(clienteId) ||
      fechaGestion !== fechaKey
    ) {
      return;
    }

    const prestamoId = resolvePrestamoIdFromReprogramacion(aprobacion);

    if (prestamoId && !reprogramacionPorPrestamo.has(prestamoId)) {
      reprogramacionPorPrestamo.set(prestamoId, aprobacion);
    }
  });

  const clientesEnVisitasIniciales = new Set(
    visitasDelDia.map((v) => v?.cliente?.id || v?.clienteId),
  );
  for (const [
    prestamoId,
    reprogramacion,
  ] of reprogramacionPorPrestamo.entries()) {
    const cuotaReprogramada = buildCuotaObjetivoDesdeReprogramacion(
      reprogramacion,
      prestamoId,
    );
    if (!cuotaReprogramada) continue;

    const datosReprogramacion = objetoDeJson(reprogramacion?.datosSolicitud);
    const clienteId = textoDeJson(datosReprogramacion.clienteId) ?? '';
    if (!clienteId || !prestamoId) continue;

    const visitaInicial = visitasDelDia.find((v) => {
      if (String(v?.cliente?.id || v?.clienteId || '') !== clienteId)
        return false;
      return (v?.prestamos || []).some(
        (p) => String(p?.id || '') === prestamoId,
      );
    });

    if (visitaInicial) continue;

    const asignacion = asignaciones.find(
      (a) => String(a?.cliente?.id || a?.clienteId || '') === clienteId,
    );
    const cliente = asignacion?.cliente;
    if (!cliente) continue;

    const clienteTienePagoHoy = Number(pagosPorCliente[cliente.id] || 0) > 0;
    const prestamosOperativosReprogramacion = (cliente.prestamos || []).filter(
      (prestamo) =>
        isPrestamoOperativoRuta(prestamo) ||
        (clienteTienePagoHoy && normalizeUpper(prestamo?.estado) === 'PAGADO'),
    );
    const prestamosConCuotaObjetivoReprogramacion =
      prestamosOperativosReprogramacion.map((p) => {
        const estadoRevision = getEstadoRevisionOperacion(p);
        const isObjetivo = String(p?.id || '') === prestamoId;
        return {
          id: p.id,
          numeroPrestamo: p.numeroPrestamo,
          monto: Number(p.monto || 0),
          saldoPendiente: Number(p.saldoPendiente || 0),
          frecuenciaPago: p.frecuenciaPago,
          cantidadCuotas: p.cantidadCuotas,
          estado: p.estado,
          estadoAprobacion: estadoRevision.estadoAprobacion,
          estadoEfectivoProvisional: estadoRevision.estadoEfectoProvisional,
          esProvisional: estadoRevision.esProvisional,
          esRevertido: estadoRevision.esRevertido,
          etiquetaRevision: estadoRevision.etiquetaRevision,
          montoMetaOperativaPendiente: isObjetivo ? 0 : undefined,
          proximaCuota: isObjetivo
            ? {
                id: cuotaReprogramada.id,
                numeroCuota: cuotaReprogramada.numeroCuota,
                fechaVencimiento: cuotaReprogramada.fechaVencimiento,
                monto: cuotaReprogramada.montoCuota,
                montoTotalDeuda: cuotaReprogramada.montoCuota,
                montoNominal: 0,
                estado: 'REPROGRAMADA',
              }
            : null,
          cuotaObjetivo: isObjetivo ? cuotaReprogramada : null,
        };
      });

    visitasDelDia.push({
      asignacionId: asignacion.id,
      ordenVisita: asignacion.ordenVisita,
      cliente: {
        id: cliente.id,
        codigo: cliente.codigo,
        dni: cliente.dni,
        nombres: cliente.nombres,
        apellidos: cliente.apellidos,
        telefono: cliente.telefono,
        direccion: cliente.direccion,
        nivelRiesgo: cliente.nivelRiesgo,
        prestamosActivos: prestamosOperativosReprogramacion.length,
      },
      prestamos: prestamosConCuotaObjetivoReprogramacion,
      cuotaObjetivo: cuotaReprogramada,
      prestamoObjetivoId: prestamoId || null,
      cuotaObjetivoId: cuotaReprogramada.id,
      cuotaObjetivoPrestamoId: cuotaReprogramada.id,
      registroSintetico: true,
      origenGestion: 'REPROGRAMACION',
      recaudadoDelDia: pagosPorCliente[cliente.id] || 0,
      estadoVisita: 'reprogramado',
      notasVisita: `Reprogramación aprobada: ${
        textoDeJson(objetoDeJson(reprogramacion?.datosSolicitud).motivo) ||
        'Sin motivo'
      }`,
    });
    clientesEnVisitasIniciales.add(clienteId);
  }

  // Separar recaudo: contable (pagos reales del día) vs regularizado (pagos de jornadas viejas)
  //
  // El tipo se deriva del arreglo que los alimenta en vez de escribirse a mano:
  // si la consulta deja de traer un campo, el compilador lo dice aqui.
  type PagoDeLaJornada = (typeof pagosDeHoy)[number];

  const isFechaPagoEnRango = (p: PagoDeLaJornada) => {
    const fechaPago = new Date(p.fechaPago);
    return fechaPago >= fInicio && fechaPago <= fFin;
  };

  const isRegularizadoParaJornada = (p: PagoDeLaJornada) => {
    return (
      p.fechaOperativaRuta === fechaKey &&
      p.origenGestion === 'CIERRE_PENDIENTE'
    );
  };

  const recaudoContable = pagosDeHoy
    .filter(isFechaPagoEnRango)
    .reduce((sum, p) => sum + Number(p.montoTotal || 0), 0);

  const recaudoRegularizado = pagosDeHoy
    .filter((p) => isRegularizadoParaJornada(p) && !isFechaPagoEnRango(p))
    .reduce((sum, p) => sum + Number(p.montoTotal || 0), 0);

  const recaudoOperativo = pagosDeHoy
    .filter((p) => isFechaPagoEnRango(p) || isRegularizadoParaJornada(p))
    .reduce((sum, p) => sum + Number(p.montoTotal || 0), 0);

  const sumPagosByMetodo = (
    pagos: PagoDeLaJornada[],
    metodo: 'EFECTIVO' | 'TRANSFERENCIA',
  ) => {
    return pagos.reduce((sum, p) => {
      const metodoPago = String(p.metodoPago || 'EFECTIVO').toUpperCase();
      if (metodoPago !== metodo) return sum;
      return sum + Number(p.montoTotal || 0);
    }, 0);
  };

  const pagosOperativos = pagosDeHoy.filter(
    (p) => isFechaPagoEnRango(p) || isRegularizadoParaJornada(p),
  );
  const pagosContables = pagosDeHoy.filter(isFechaPagoEnRango);
  const pagosRegularizados = pagosDeHoy.filter(
    (p) => isRegularizadoParaJornada(p) && !isFechaPagoEnRango(p),
  );

  const buildCuotaObjetivoDesdePago = (pago: PagoDeLaJornada) => {
    const detalle = Array.isArray(pago?.detalles)
      ? [...pago.detalles]
          .filter((d) => d?.cuota)
          .sort(
            (a, b) =>
              Number(a?.cuota?.numeroCuota || 0) -
              Number(b?.cuota?.numeroCuota || 0),
          )[0]
      : null;
    const cuota = detalle?.cuota;
    if (!cuota) return null;

    const fechaEfectivaKey = getCuotaFechaEfectivaKeyRuta(cuota);
    const montoCuota = Number(cuota.monto || 0);
    const estado = String(cuota.estado || '').toUpperCase();
    const pagada = ['PAGADA', 'PAGADO'].includes(estado);
    const anulada = ['ANULADA', 'ANULADO'].includes(estado);
    const estadoTerminal = pagada || anulada;
    const montoPagado = Math.max(
      Number(cuota.montoPagado || 0),
      Number(detalle?.monto || 0),
    );
    const saldoCuota = estadoTerminal
      ? 0
      : Math.max(0, montoCuota - montoPagado);
    const esCuotaFuturaEnFechaOperativa = fechaEfectivaKey > fechaKey;
    const saldoExigibleEnFechaOperativa =
      estadoTerminal || esCuotaFuturaEnFechaOperativa ? 0 : saldoCuota;
    const cubiertaPorPagoJornada = saldoExigibleEnFechaOperativa <= 0;
    const puedePagar = saldoExigibleEnFechaOperativa > 0;
    const puedeReprogramar =
      !estadoTerminal &&
      !esCuotaFuturaEnFechaOperativa &&
      saldoExigibleEnFechaOperativa > 0;

    const motivoBloqueoPago =
      pagada || cubiertaPorPagoJornada
        ? 'La cuota objetivo ya está pagada.'
        : anulada
          ? 'La cuota objetivo está anulada.'
          : esCuotaFuturaEnFechaOperativa
            ? 'La cuota encontrada es futura para esta jornada.'
            : null;

    const motivoBloqueoReprogramacion =
      pagada || cubiertaPorPagoJornada
        ? 'La cuota objetivo ya está pagada.'
        : anulada
          ? 'La cuota objetivo está anulada.'
          : esCuotaFuturaEnFechaOperativa
            ? 'No se recomienda reprogramar una cuota futura desde una jornada pasada.'
            : null;

    return {
      id: cuota.id,
      numeroCuota: cuota.numeroCuota,
      estadoActual: cuota.estado,
      fechaVencimiento: cuota.fechaVencimiento,
      fechaVencimientoProrroga: cuota.fechaVencimientoProrroga || null,
      fechaEfectiva: fechaEfectivaKey,
      montoCuota,
      montoPagado,
      saldoCuota,
      saldoExigibleEnFechaOperativa,
      enMoraEnFechaOperativa: fechaEfectivaKey < fechaKey && !estadoTerminal,
      puedePagar,
      puedeReprogramar,
      esCuotaFuturaEnFechaOperativa,
      esCuotaPagadaHistorica: pagada && fechaEfectivaKey <= fechaKey,
      cubiertaPorPagoJornada,
      motivoBloqueoPago,
      motivoBloqueoReprogramacion,
    };
  };

  // Los dos guardan lo que devuelve `buildCuotaObjetivoDesdePago`: el tipo se saca de
  // ahi con `NonNullable<ReturnType<...>>`, no se vuelve a escribir.
  type CuotaObjetivoDePago = NonNullable<
    ReturnType<typeof buildCuotaObjetivoDesdePago>
  >;
  const cuotaPagadaPorPrestamo = new Map<string, CuotaObjetivoDePago>();
  const cuotaPagadaPorCliente = new Map<string, CuotaObjetivoDePago>();
  pagosOperativos.forEach((p) => {
    const cuotaObjetivoPago = buildCuotaObjetivoDesdePago(p);
    if (!cuotaObjetivoPago) return;

    const prestamoId = String(p?.prestamoId || '');
    const clienteId = String(p?.clienteId || '');
    if (prestamoId) {
      cuotaPagadaPorPrestamo.set(prestamoId, cuotaObjetivoPago);
    }
    if (clienteId) {
      cuotaPagadaPorCliente.set(clienteId, cuotaObjetivoPago);
    }
  });

  const recaudoEfectivo = sumPagosByMetodo(pagosOperativos, 'EFECTIVO');
  const recaudoTransferencia = sumPagosByMetodo(
    pagosOperativos,
    'TRANSFERENCIA',
  );
  const recaudoContableEfectivo = sumPagosByMetodo(pagosContables, 'EFECTIVO');
  const recaudoContableTransferencia = sumPagosByMetodo(
    pagosContables,
    'TRANSFERENCIA',
  );
  const recaudoRegularizadoEfectivo = sumPagosByMetodo(
    pagosRegularizados,
    'EFECTIVO',
  );
  const recaudoRegularizadoTransferencia = sumPagosByMetodo(
    pagosRegularizados,
    'TRANSFERENCIA',
  );

  visitasDelDia.forEach((v) => {
    // Van en un objeto y no como dos `let`, por dos razones.
    //
    // Una: `let x = null` sin anotacion es un `any` EVOLUTIVO para TypeScript y
    // `noImplicitAny` no lo marca, asi que quitar el `: any` a secas lo habria
    // escondido en vez de arreglarlo.
    //
    // Dos: con `let x: T | null = null` el compilador los estrecha a `null` en el sitio
    // donde se leen, porque la asignacion ocurre dentro de un callback que no puede
    // seguir. Una propiedad de objeto conserva su tipo declarado. Es el mismo dato, sin
    // un solo cast.
    const objetivo: {
      reprogramacion: ReprogramacionDeJornada | null;
      cuota: ReturnType<typeof buildCuotaObjetivoDesdeReprogramacion>;
    } = { reprogramacion: null, cuota: null };

    if (Array.isArray(v.prestamos)) {
      v.prestamos = v.prestamos.map((prestamo) => {
        const prestamoId = String(prestamo?.id || '');
        // `?? null` porque `Map.get` devuelve `undefined` cuando no esta, y luego se
        // compara contra `null`. Con `any` las dos cosas eran iguales; declarado, no.
        const reprogramacion = prestamoId
          ? (reprogramacionPorPrestamo.get(prestamoId) ?? null)
          : null;
        const cuotaReprogramada = buildCuotaObjetivoDesdeReprogramacion(
          reprogramacion,
          prestamoId,
        );
        if (!cuotaReprogramada) {
          return {
            ...prestamo,
            estadoGestion: prestamo.estadoGestion || 'PENDIENTE',
          };
        }

        if (prestamoId === String(v?.prestamoObjetivoId || '')) {
          objetivo.reprogramacion = reprogramacion;
          objetivo.cuota = cuotaReprogramada;
        }

        return {
          ...prestamo,
          estadoGestion: 'REPROGRAMADO',
          estadoVisita: 'reprogramado',
          notasVisita: `Reprogramación aprobada: ${
            textoDeJson(objetoDeJson(reprogramacion?.datosSolicitud).motivo) ||
            'Sin motivo'
          }`,
          montoMetaOperativaPendiente: 0,
          cuotaObjetivo: cuotaReprogramada,
          proximaCuota: {
            id: cuotaReprogramada.id,
            numeroCuota: cuotaReprogramada.numeroCuota,
            fechaVencimiento: cuotaReprogramada.fechaVencimiento,
            monto: cuotaReprogramada.montoCuota,
            montoTotalDeuda: cuotaReprogramada.montoCuota,
            montoNominal: 0,
            estado: 'REPROGRAMADA',
          },
        };
      });
    }

    const prestamoOperativo = Array.isArray(v.prestamos)
      ? v.prestamos.find((prestamo) => {
          if (reprogramacionPorPrestamo.has(String(prestamo?.id || ''))) {
            return false;
          }
          const objetivo = prestamo?.cuotaObjetivo;
          const meta = Number(prestamo?.montoMetaOperativaPendiente || 0);
          return (
            meta > 0 && (objetivo?.puedePagar || objetivo?.puedeReprogramar)
          );
        }) ||
        v.prestamos.find((prestamo) => {
          if (reprogramacionPorPrestamo.has(String(prestamo?.id || ''))) {
            return false;
          }
          return Number(prestamo?.montoMetaOperativaPendiente || 0) > 0;
        })
      : null;

    if (prestamoOperativo?.cuotaObjetivo) {
      v.estadoVisita = null;
      v.notasVisita = null;
      v.cuotaObjetivo = prestamoOperativo.cuotaObjetivo;
      v.cuotaObjetivoId = prestamoOperativo.cuotaObjetivo.id || null;
      v.cuotaObjetivoPrestamoId = prestamoOperativo.cuotaObjetivo.id || null;
      v.prestamoObjetivoId = prestamoOperativo.id || null;
      return;
    }

    if (objetivo.cuota) {
      v.estadoVisita = 'reprogramado';
      v.notasVisita = `Reprogramación aprobada: ${
        textoDeJson(
          objetoDeJson(objetivo.reprogramacion?.datosSolicitud).motivo,
        ) || 'Sin motivo'
      }`;
      v.cuotaObjetivo = objetivo.cuota;
      v.cuotaObjetivoId = objetivo.cuota.id;
      v.cuotaObjetivoPrestamoId = objetivo.cuota.id;
      v.prestamoObjetivoId =
        objetivo.cuota.prestamoId || v.prestamoObjetivoId || null;
    }
  });

  // Enriquecer visitas con su recaudo individual del día y su estado de visita (ausente)
  visitasDelDia.forEach((v) => {
    const cid = v.cliente?.id || v.clienteId || '';
    v.recaudadoDelDia = pagosPorCliente[cid] || 0;

    if (Number(v.recaudadoDelDia || 0) > 0) {
      const prestamoId = String(v.prestamoObjetivoId || '');
      const cuotaPagada =
        (prestamoId ? cuotaPagadaPorPrestamo.get(prestamoId) : null) ||
        cuotaPagadaPorCliente.get(String(cid || ''));

      if (cuotaPagada) {
        v.cuotaObjetivo = cuotaPagada;
        v.cuotaObjetivoId = cuotaPagada.id;
        v.cuotaObjetivoPrestamoId = cuotaPagada.id;

        if (Array.isArray(v.prestamos)) {
          v.prestamos = v.prestamos.map((prestamo) => {
            if (
              prestamo?.id === prestamoId ||
              cuotaPagadaPorPrestamo.get(String(prestamo?.id || ''))?.id ===
                cuotaPagada.id
            ) {
              return { ...prestamo, cuotaObjetivo: cuotaPagada };
            }
            return prestamo;
          });
        }
      }
    }

    const registro = visitasMap.get(cid);
    if (registro) {
      const prestamoId = String(v.prestamoObjetivoId || '');
      const registroPorPrestamo = prestamoId
        ? visitasMapPorPrestamo.get(`${String(cid || '')}:${prestamoId}`)
        : null;
      const estadoCliente = String(registro.estadoVisita || '').toLowerCase();
      const registroAplicable =
        registroPorPrestamo || (estadoCliente === 'ausente' ? registro : null);
      if (!registroAplicable) return;

      v.estadoVisita = registroAplicable.estadoVisita;
      v.notasVisita = registroAplicable.notas;

      if (
        String(registroAplicable.estadoVisita || '').toLowerCase() ===
        'reprogramado'
      ) {
        // `?? null` porque `Map.get` devuelve `undefined` cuando no esta, y luego se
        // compara contra `null`. Con `any` las dos cosas eran iguales; declarado, no.
        const reprogramacion = prestamoId
          ? (reprogramacionPorPrestamo.get(prestamoId) ?? null)
          : null;
        const cuotaReprogramada = buildCuotaObjetivoDesdeReprogramacion(
          reprogramacion,
          prestamoId,
        );
        if (cuotaReprogramada) {
          v.cuotaObjetivo = cuotaReprogramada;
          v.cuotaObjetivoId = cuotaReprogramada.id;
          v.cuotaObjetivoPrestamoId = cuotaReprogramada.id;
          v.prestamoObjetivoId =
            cuotaReprogramada.prestamoId || v.prestamoObjetivoId || null;

          if (Array.isArray(v.prestamos)) {
            v.prestamos = v.prestamos.map((prestamo) => {
              if (prestamo?.id === cuotaReprogramada.prestamoId) {
                return { ...prestamo, cuotaObjetivo: cuotaReprogramada };
              }
              return prestamo;
            });
          }
        }
      }
    }
  });

  // Agregar visitas sintéticas para pagos regularizados cuyo cliente no aparece en visitasDelDia
  const clientesEnVisitas = new Set(
    visitasDelDia.map((v) => v.cliente?.id || v.clienteId),
  );

  const clientesIdsPagoSintetico = [
    ...new Set(
      pagosDeHoy
        .filter(
          (p) =>
            p.clienteId &&
            !clientesEnVisitas.has(p.clienteId) &&
            p.fechaOperativaRuta === fechaKey &&
            p.origenGestion === 'CIERRE_PENDIENTE',
        )
        .map((p) => p.clienteId)
        .filter(Boolean),
    ),
  ];

  if (clientesIdsPagoSintetico.length > 0) {
    for (const clienteId of clientesIdsPagoSintetico) {
      const cliente = datos.clienteRegularizado(clienteId);
      if (!cliente) continue;
      const prestamosConPrestamoOperativo = cliente.prestamos.filter((p) =>
        isPrestamoOperativoRuta(p),
      );
      const prestamosOperativos = prestamosConPrestamoOperativo
        .map((p) => {
          const cuotaObjetivoBase = resolveCuotaObjetivoOperativa(p, fechaKey);
          if (!cuotaObjetivoBase) return null;
          if (
            !isObligacionOperativaRuta(
              { prestamo: p, cuota: cuotaObjetivoBase },
              fechaKey,
            )
          )
            return null;
          return { prestamo: p, cuotaObjetivoBase };
        })
        .filter((entrada): entrada is NonNullable<typeof entrada> =>
          Boolean(entrada),
        );

      if (prestamosOperativos.length === 0) continue;

      const prestamosConCuotaObjetivo = prestamosOperativos.map(
        ({ prestamo, cuotaObjetivoBase }) => {
          const estadoRevision = getEstadoRevisionOperacion(prestamo);
          const cuotaObjetivo = {
            ...cuotaObjetivoBase,
            montoCuota: Number(
              cuotaObjetivoBase.montoCuota ?? cuotaObjetivoBase.monto ?? 0,
            ),
            montoNominal: Number(
              cuotaObjetivoBase.montoNominal ??
                cuotaObjetivoBase.montoCuota ??
                cuotaObjetivoBase.monto ??
                0,
            ),
            montoPagado: Number(cuotaObjetivoBase.montoPagado ?? 0),
            saldoExigibleEnFechaOperativa: Math.max(
              0,
              Number(
                cuotaObjetivoBase.saldoExigibleEnFechaOperativa ??
                  Number(
                    cuotaObjetivoBase.montoCuota ??
                      cuotaObjetivoBase.monto ??
                      0,
                  ) - Number(cuotaObjetivoBase.montoPagado ?? 0),
              ),
            ),
            fechaEfectiva: getCuotaFechaEfectivaKeyRuta(cuotaObjetivoBase),
          };
          return {
            id: prestamo.id,
            numeroPrestamo: prestamo.numeroPrestamo,
            monto: Number(prestamo.monto),
            saldoPendiente: Number(prestamo.saldoPendiente),
            frecuenciaPago: prestamo.frecuenciaPago,
            cantidadCuotas: prestamo.cantidadCuotas,
            estado: prestamo.estado,
            // Lo cobrado hoy a ESTE crédito y la fecha de su último
            // pago. Son los dos únicos datos por los que la pantalla del
            // cobrador se descargaba el historial completo de pagos: el
            // primero para el recaudo del día y el segundo para ordenar
            // las visitas.
            recaudadoHoy: recaudadoHoyPorPrestamo[prestamo.id] || 0,
            // Quien lo cobro, para que la pantalla pueda decirlo cuando no
            // es el cobrador de la ruta.
            cobradoPor: cobradoPorPorPrestamo[prestamo.id] || null,
            fechaUltimoPago: fechaUltimoPagoPorPrestamo[prestamo.id] || 0,
            recaudadoTotal: totalPagadoPorPrestamo[prestamo.id] || 0,
            estadoAprobacion: estadoRevision.estadoAprobacion,
            estadoEfectoProvisional: estadoRevision.estadoEfectoProvisional,
            esProvisional: estadoRevision.esProvisional,
            esRevertido: estadoRevision.esRevertido,
            etiquetaRevision: estadoRevision.etiquetaRevision,
            montoMetaOperativaPendiente:
              cuotaObjetivo.saldoExigibleEnFechaOperativa,
            proximaCuota: {
              id: cuotaObjetivo.id,
              numeroCuota: cuotaObjetivo.numeroCuota,
              monto: cuotaObjetivo.montoCuota,
              montoTotalDeuda: prestamo.cuotas.reduce(
                (sum, c) => sum + Number(c.monto),
                0,
              ),
              montoNominal: cuotaObjetivo.montoNominal,
              montoPagado: cuotaObjetivo.montoPagado,
              saldoExigibleEnFechaOperativa:
                cuotaObjetivo.saldoExigibleEnFechaOperativa,
              estado: cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado,
              fechaVencimiento: cuotaObjetivo.fechaVencimiento,
              fechaVencimientoProrroga: cuotaObjetivo.fechaVencimientoProrroga,
              fechaEfectiva: cuotaObjetivo.fechaEfectiva,
              enProrroga:
                String(
                  cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado,
                ).toUpperCase() === 'PRORROGADA',
            },
            registroSintetico: true,
            origenGestion: 'CIERRE_PENDIENTE',
            cuotaObjetivo,
          };
        },
      );

      // Igual que en el bloque gemelo de más arriba: esta es una primera
      // elección, y la priorización por saldo exigible ocurre después, en la
      // pasada que busca `montoMetaOperativaPendiente > 0`. Aquí había un `find`
      // por `puedePagar || puedeReprogramar` que no acertaba nunca, porque este
      // objeto no lleva esas dos claves.
      const prestamoObjetivo =
        prestamosConCuotaObjetivo.find((p) => p.cuotaObjetivo) || null;

      const clienteCuotaObjetivo = prestamoObjetivo?.cuotaObjetivo || null;
      const prestamoObjetivoId = prestamoObjetivo?.id || null;
      const cuotaObjetivoId = clienteCuotaObjetivo?.id || null;

      visitasDelDia.push({
        asignacionId: null,
        ordenVisita: 9999,
        cliente: {
          id: cliente.id,
          codigo: cliente.codigo,
          dni: cliente.dni,
          nombres: cliente.nombres,
          apellidos: cliente.apellidos,
          telefono: cliente.telefono,
          direccion: cliente.direccion,
          nivelRiesgo: cliente.nivelRiesgo,
          prestamosActivos: prestamosOperativos.length,
        },
        prestamos: prestamosConCuotaObjetivo,
        cuotaObjetivo: clienteCuotaObjetivo,
        prestamoObjetivoId,
        cuotaObjetivoId,
        // Deprecado: mantener para compatibilidad temporal
        cuotaObjetivoPrestamoId: cuotaObjetivoId,
        registroSintetico: true,
        origenGestion: 'CIERRE_PENDIENTE',
        recaudadoDelDia: pagosPorCliente[cliente.id] || 0,
        estadoVisita: null,
        notasVisita: null,
      });
    }
  }

  // Quitar los saldados sin gestion real: si se quedaran, sumarian a la meta
  // de la ruta un cobro que no existe. La regla esta en
  // `ruta-operational-rules`, donde se puede probar sola; aqui solo se le
  // pasa el estado de gestion, que lo resuelve el servicio con los registros
  // de visita y las reprogramaciones de la jornada.
  const visitasDelDiaFinales = visitasDelDia.filter(
    (v) =>
      !debeQuitarseVisitaSaldadaSinGestion(
        v,
        resolveEstadoGestionCierrePendiente(v),
      ),
  );

  const recaudoFinal = recaudoOperativo;

  const netoEfectivoRuta = Math.max(0, recaudoEfectivo - gastosFinal);

  const obligacionesOperativas =
    buildObligacionesOperativas(visitasDelDiaFinales);

  const totalEsperadoFinal = obligacionesOperativas.reduce(
    (sum: number, item) => sum + Number(item.metaPendiente || 0),
    0,
  );

  // Regla canonica (`src/reports/meta-recaudo.ts`): sin meta no es 100 %.
  // El redondeo a un decimal se conserva, que es otra cosa que el techo.
  const efectividadSinRecortar = computeEficienciaRecaudo(
    recaudoFinal,
    totalEsperadoFinal,
  );
  const efectividad =
    efectividadSinRecortar === null
      ? 0
      : Number(efectividadSinRecortar.toFixed(1));

  const gestionados = obligacionesOperativas.filter((item) => {
    return item.estadoGestion !== 'PENDIENTE';
  }).length;

  const totalObligaciones = obligacionesOperativas.length;

  return {
    fecha: fechaKey, // Clave de fecha Bogotá YYYY-MM-DD
    rutaId,
    totalVisitas: totalObligaciones,
    resumen: {
      recaudo: recaudoOperativo,
      recaudoOperativo,
      recaudoContable,
      recaudoRegularizado,
      recaudoEfectivo,
      recaudoTransferencia,
      recaudoContableEfectivo,
      recaudoContableTransferencia,
      recaudoRegularizadoEfectivo,
      recaudoRegularizadoTransferencia,
      jornadaId: jornada?.id || null,
      jornadaEstado: jornada?.estado || null,
      jornadaCerradaEn: jornada?.cerradaEn || null,
      jornadaRegularizadaEn: jornada?.regularizadaEn || null,
      meta: totalEsperadoFinal,
      gastos: gastosFinal,
      netoEfectivoRuta,
      efectividad,
      visitados: gestionados,
      total: totalObligaciones,
      clientesOperativosHoy: new Set(
        obligacionesOperativas
          .map((item) => item.visita?.cliente?.id || item.visita?.clienteId)
          .filter(Boolean),
      ).size,
    },
    visitas: visitasDelDiaFinales,
    obligaciones: obligacionesOperativas.map((item) => ({
      asignacionId: item.visita.asignacionId,
      ordenVisita: item.visita.ordenVisita,
      cliente: item.visita.cliente,
      prestamo: item.prestamo,
      prestamoId: item.prestamo?.id || null,
      cuotaObjetivo: item.prestamo?.cuotaObjetivo || null,
      montoMoraAcumulada:
        item.prestamo?.cuotaObjetivo?.montoMoraAcumulada ??
        item.prestamo?.cuotaObjetivo?.saldoVencidoAcumulado ??
        0,
      saldoVencidoAcumulado:
        item.prestamo?.cuotaObjetivo?.saldoVencidoAcumulado ??
        item.prestamo?.cuotaObjetivo?.montoMoraAcumulada ??
        0,
      cuotasVencidas: item.prestamo?.cuotaObjetivo?.cuotasVencidas ?? 0,
      estadoGestion: item.estadoGestion,
      estadoVisita:
        item.prestamo?.estadoVisita || item.visita?.estadoVisita || null,
      notasVisita:
        item.prestamo?.notasVisita || item.visita?.notasVisita || null,
      recaudadoDelDia: item.recaudado,
      montoMetaOperativaPendiente: item.metaPendiente,
      estadoAprobacion: item.prestamo?.estadoAprobacion || null,
      estadoEfectoProvisional: item.prestamo?.estadoEfectoProvisional || null,
      esProvisional: Boolean(item.prestamo?.esProvisional),
      esRevertido: Boolean(item.prestamo?.esRevertido),
      etiquetaRevision: item.prestamo?.etiquetaRevision || null,
    })),
  };
}

function buildCuotaObjetivoDesdeReprogramacion(
  aprobacion: {
    id?: string;
    estado?: string | null;
    datosSolicitud?: Prisma.JsonValue;
    referenciaId?: string | null;
  } | null,
  prestamoIdFallback?: string | null,
) {
  // `objetoDeJson` y no `|| {}`: con la columna declarada `Prisma.JsonValue`, el `||`
  // dejaba pasar un texto o un numero como si fuera el objeto.
  const datos = objetoDeJson(aprobacion?.datosSolicitud);
  const cuotaId = String(
    textoDeJson(datos.cuotaId) || aprobacion?.referenciaId || '',
  );
  if (!cuotaId) return null;

  // Las tres fechas pasan por `textoDeJson`: vienen de una columna `Json` y solo sirven
  // si son texto. Antes eran `any`, y un objeto ahi hacia `new Date({})` = Invalid Date,
  // que se guardaba como fecha de la cuota sin una queja.
  const fechaOriginal =
    textoDeJson(datos.fechaVencimientoOriginal) ??
    textoDeJson(datos.fechaVencimiento) ??
    null;
  const fechaOriginalKey = fechaOriginal
    ? getBogotaDayKey(new Date(fechaOriginal))
    : null;
  const nuevaFecha = textoDeJson(datos.nuevaFecha) ?? null;

  return {
    id: cuotaId,
    prestamoId:
      String(
        textoDeJson(datos.prestamoId) || prestamoIdFallback || '',
      ).trim() || null,
    numeroCuota: Number(datos.numeroCuota || 0) || null,
    estadoActual: 'REPROGRAMADA',
    fechaVencimiento: fechaOriginal,
    fechaVencimientoProrroga: nuevaFecha,
    fechaEfectiva: fechaOriginalKey,
    nuevaFechaReprogramada: nuevaFecha,
    montoCuota: Number(datos.montoCuota || 0),
    montoPagado: 0,
    saldoCuota: Number(datos.montoCuota || 0),
    saldoExigibleEnFechaOperativa: 0,
    enMoraEnFechaOperativa: false,
    puedePagar: false,
    puedeReprogramar: false,
    esCuotaFuturaEnFechaOperativa: false,
    esCuotaPagadaHistorica: false,
    esCuotaReprogramadaJornada: true,
    aprobacionReprogramacionId: aprobacion?.id || null,
    estadoReprogramacion: aprobacion?.estado || null,
    motivoBloqueoPago:
      'La cuota fue reprogramada desde esta jornada pendiente.',
    motivoBloqueoReprogramacion:
      'La cuota ya tiene una reprogramación registrada para esta jornada.',
  };
}

export function resolveEstadoGestionCierrePendiente(
  v: {
    estadoVisita?: string | null;
    recaudadoDelDia?: Prisma.Decimal | number | null;
  } | null,
): 'PAGO_REGISTRADO' | 'AUSENTE' | 'REPROGRAMADO' | 'PENDIENTE' {
  const estadoVisita = String(v?.estadoVisita || '').toLowerCase();
  const recaudado = Number(v?.recaudadoDelDia || 0);

  const esPagadoPorVisita = [
    'pagado',
    'pago',
    'pago_registrado',
    'gestionado',
  ].includes(estadoVisita);

  if (recaudado > 0 || esPagadoPorVisita) {
    return 'PAGO_REGISTRADO';
  }

  if (estadoVisita === 'ausente') {
    return 'AUSENTE';
  }

  if (
    estadoVisita === 'reprogramado' ||
    estadoVisita === 'reprogramada' ||
    estadoVisita === 'reprogramacion' ||
    estadoVisita === 'reprogramación'
  ) {
    return 'REPROGRAMADO';
  }

  return 'PENDIENTE';
}

export function computePendienteOperativoPrestamo(
  prestamo: PrestamoOperativo,
  fechaKey: string,
): number {
  if (!isPrestamoOperativoRuta(prestamo)) return 0;

  const cuotaObjetivo = computeCuotaObjetivo(prestamo, fechaKey);
  if (!cuotaObjetivo) return 0;
  return Math.max(0, Number(cuotaObjetivo.saldoExigibleEnFechaOperativa || 0));
}

export function buildObligacionesOperativas(visitas: VisitaDelDia[]) {
  return visitas.flatMap((visita) => {
    return (visita.prestamos || [])
      .filter((prestamo) => isPrestamoOperativoRuta(prestamo))
      .map((prestamo) => {
        const estadoGestion = resolveEstadoGestionPrestamo(visita, prestamo);

        const metaPendienteRaw = Number(
          prestamo?.montoMetaOperativaPendiente ??
            prestamo?.cuotaObjetivo?.saldoExigibleEnFechaOperativa ??
            prestamo?.proximaCuota?.montoNominal ??
            prestamo?.proximaCuota?.monto ??
            0,
        );

        const prestamosVisita = Array.isArray(visita?.prestamos)
          ? visita.prestamos
          : [];
        const esPrestamoObjetivo =
          String(prestamo?.id || '') ===
            String(visita?.prestamoObjetivoId || '') ||
          prestamosVisita.length === 1;
        const recaudado = Number(
          prestamo?.recaudadoDelDia ||
            prestamo?.recaudadoHoy ||
            (esPrestamoObjetivo ? visita?.recaudadoDelDia : 0) ||
            0,
        );

        // La meta del día es lo que había que cobrar ANTES de cobrar: el saldo
        // que queda más lo ya recaudado hoy. Antes se tomaba solo el saldo, así
        // que cada abono parcial le encogía la meta al cobrador y le inflaba la
        // efectividad (que es recaudo ÷ meta). Con el pago completo no pasaba,
        // porque un caso especial la reponía: la cifra significaba una cosa
        // distinta según cuánto hubiera pagado el cliente.
        const metaBase = metaPendienteRaw + recaudado;

        const metaPendiente =
          estadoGestion === 'PENDIENTE' || recaudado > 0 ? metaBase : 0;

        return {
          visita,
          prestamo,
          estadoGestion,
          metaPendiente,
          recaudado,
        };
      })
      .filter((item) => {
        return (
          item.metaPendiente > 0 ||
          item.recaudado > 0 ||
          item.estadoGestion !== 'PENDIENTE'
        );
      });
  });
}

function resolveEstadoGestionPrestamo(
  visita: {
    estadoVisita?: string | null;
    estadoGestion?: string | null;
    prestamos?: unknown[] | null;
    prestamoObjetivoId?: string | null;
    cuotaObjetivoPrestamoId?: string | null;
    recaudadoDelDia?: Prisma.Decimal | number | null;
  } | null,
  prestamo: {
    id?: string;
    estadoGestion?: string | null;
    estadoVisita?: string | null;
    proximaCuota?: CuotaOperativa | null;
    recaudadoDelDia?: Prisma.Decimal | number | null;
    recaudadoHoy?: Prisma.Decimal | number | null;
  } | null,
): 'PAGO_REGISTRADO' | 'AUSENTE' | 'REPROGRAMADO' | 'PENDIENTE' {
  const estadoPrestamo = normalizeGestionValue(
    prestamo?.estadoGestion ||
      prestamo?.estadoVisita ||
      prestamo?.proximaCuota?.estado ||
      '',
  );

  const estadoVisita = normalizeGestionValue(
    visita?.estadoVisita || visita?.estadoGestion || '',
  );

  const prestamosVisita = Array.isArray(visita?.prestamos)
    ? visita.prestamos
    : [];

  const esPrestamoObjetivo =
    String(prestamo?.id || '') === String(visita?.prestamoObjetivoId || '') ||
    String(prestamo?.id || '') ===
      String(visita?.cuotaObjetivoPrestamoId || '') ||
    prestamosVisita.length === 1;

  const recaudadoPrestamo = Number(
    prestamo?.recaudadoDelDia ??
      prestamo?.recaudadoHoy ??
      (esPrestamoObjetivo ? visita?.recaudadoDelDia : 0) ??
      0,
  );

  const estadosPago = [
    'pagado',
    'pago',
    'pago_registrado',
    'pago registrado',
    'cobrado',
    'cobranza',
    'gestionado',
  ];

  if (
    recaudadoPrestamo > 0 ||
    estadosPago.includes(estadoPrestamo) ||
    estadosPago.includes(estadoVisita)
  ) {
    return 'PAGO_REGISTRADO';
  }

  if (estadoVisita === 'ausente' || estadoPrestamo === 'ausente') {
    return 'AUSENTE';
  }

  const estadosReprogramado = [
    'reprogramado',
    'reprogramada',
    'reprogramacion',
    'reprogramacion de pago',
  ];

  if (
    estadosReprogramado.includes(estadoPrestamo) ||
    estadosReprogramado.includes(estadoVisita)
  ) {
    return 'REPROGRAMADO';
  }

  return 'PENDIENTE';
}

function normalizeGestionValue(value: string | null | undefined) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Elige la cuota que representa al prestamo en una jornada y dice que se puede
 * hacer con ella.
 *
 * Prioridad para elegir:
 *  1. La cuota impaga mas antigua que ya vencio a esa fecha: es la que se cobra.
 *  2. Si todas las vencidas estan pagadas, la ultima de ellas ("cuota pagada
 *     historica"): la jornada tiene que poder mostrar que ese dia se pago.
 *  3. Si no hay ninguna vencida, la proxima futura, solo para mostrarla.
 *
 * `saldoExigibleEnFechaOperativa` es 0 para una cuota futura aunque tenga saldo:
 * todavia no se le puede exigir. Eso es lo que evita que una jornada pasada
 * aparezca cobrando cuotas que en ese momento no habian vencido.
 *
 * `montoMoraAcumulada` suma TODAS las cuotas vencidas impagas, no solo la
 * objetivo: es la cartera atrasada que se muestra aparte de la cuota normal.
 *
 * Los `motivoBloqueo*` existen para que la pantalla explique por que el boton de
 * pagar o reprogramar esta deshabilitado, en vez de solo apagarlo.
 */
function computeCuotaObjetivo(prestamo: PrestamoOperativo, fechaKey: string) {
  if (!isPrestamoOperativoRuta(prestamo)) return null;

  if (!prestamo.cuotas || prestamo.cuotas.length === 0) return null;

  const sortedCuotas = [...prestamo.cuotas].sort((a, b) => {
    const ak = getCuotaFechaEfectivaKeyRuta(a);
    const bk = getCuotaFechaEfectivaKeyRuta(b);
    return ak.localeCompare(bk);
  });

  const cuotasHastaFecha = sortedCuotas.filter((cuota) => {
    return getCuotaFechaEfectivaKeyRuta(cuota) <= fechaKey;
  });

  const cuotaNoPagadaVencida = cuotasHastaFecha.find((cuota) => {
    return !['PAGADA', 'PAGADO', 'ANULADA', 'ANULADO'].includes(
      String(cuota.estado || '').toUpperCase(),
    );
  });

  const cuotaPagadaHistorica =
    cuotasHastaFecha.length > 0
      ? cuotasHastaFecha[cuotasHastaFecha.length - 1]
      : null;

  const cuotaFutura = sortedCuotas.find((cuota) => {
    return getCuotaFechaEfectivaKeyRuta(cuota) > fechaKey;
  });

  const cuotaObjetivo =
    cuotaNoPagadaVencida || cuotaPagadaHistorica || cuotaFutura || null;

  if (!cuotaObjetivo) return null;

  const estado = String(cuotaObjetivo.estado || '').toUpperCase();
  const estadoTerminal = ['PAGADA', 'PAGADO', 'ANULADA', 'ANULADO'].includes(
    estado,
  );
  const pagada = ['PAGADA', 'PAGADO'].includes(estado);
  const anulada = ['ANULADA', 'ANULADO'].includes(estado);

  const fechaEfectivaKey = getCuotaFechaEfectivaKeyRuta(cuotaObjetivo);
  const esCuotaFuturaEnFechaOperativa = fechaEfectivaKey > fechaKey;
  const esCuotaPagadaHistorica = pagada && fechaEfectivaKey <= fechaKey;

  const montoCuota = Number(cuotaObjetivo.monto || 0);
  const montoPagado = Number(cuotaObjetivo.montoPagado || 0);
  const cuotasVencidasPendientes = sortedCuotas.filter((cuota) => {
    const estadoCuota = String(cuota?.estado || '').toUpperCase();
    if (['PAGADA', 'PAGADO', 'ANULADA', 'ANULADO'].includes(estadoCuota)) {
      return false;
    }

    return getCuotaFechaEfectivaKeyRuta(cuota) <= fechaKey;
  });
  const montoMoraAcumulada = cuotasVencidasPendientes.reduce(
    (sum: number, cuota) =>
      sum +
      Math.max(0, Number(cuota?.monto || 0) - Number(cuota?.montoPagado || 0)),
    0,
  );

  const saldoCuota = estadoTerminal ? 0 : Math.max(0, montoCuota - montoPagado);

  const saldoExigibleEnFechaOperativa =
    estadoTerminal || esCuotaFuturaEnFechaOperativa ? 0 : saldoCuota;

  const puedePagar = saldoExigibleEnFechaOperativa > 0;
  const puedeReprogramar = !estadoTerminal && !esCuotaFuturaEnFechaOperativa;

  const motivoBloqueoPago = pagada
    ? 'La cuota objetivo ya está pagada.'
    : anulada
      ? 'La cuota objetivo está anulada.'
      : esCuotaFuturaEnFechaOperativa
        ? 'La cuota encontrada es futura para esta jornada.'
        : saldoCuota <= 0
          ? 'La cuota no tiene saldo pendiente.'
          : null;

  const motivoBloqueoReprogramacion = pagada
    ? 'La cuota objetivo ya está pagada.'
    : anulada
      ? 'La cuota objetivo está anulada.'
      : esCuotaFuturaEnFechaOperativa
        ? 'No se recomienda reprogramar una cuota futura desde una jornada pasada.'
        : null;

  return {
    id: cuotaObjetivo.id,
    numeroCuota: cuotaObjetivo.numeroCuota,
    estadoActual: cuotaObjetivo.estado,
    fechaVencimiento: cuotaObjetivo.fechaVencimiento,
    fechaVencimientoProrroga: cuotaObjetivo.fechaVencimientoProrroga || null,
    fechaEfectiva: fechaEfectivaKey,
    montoCuota,
    montoPagado,
    saldoCuota,
    montoMoraAcumulada,
    saldoVencidoAcumulado: montoMoraAcumulada,
    cuotasVencidas: cuotasVencidasPendientes.length,
    saldoExigibleEnFechaOperativa,
    enMoraEnFechaOperativa: fechaEfectivaKey < fechaKey && !estadoTerminal,
    puedePagar,
    puedeReprogramar,
    esCuotaFuturaEnFechaOperativa,
    esCuotaPagadaHistorica,
    motivoBloqueoPago,
    motivoBloqueoReprogramacion,
  };
}
