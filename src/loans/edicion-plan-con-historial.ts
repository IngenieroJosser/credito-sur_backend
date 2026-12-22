import { BadRequestException } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo, FrecuenciaPago } from '@prisma/client';
import { getBogotaDayKey } from '../utils/date-utils';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';
import type { TransaccionPrisma } from '../prisma/prisma.service';

interface CuotaRegistrada {
  id: string;
  numeroCuota: number;
  fechaVencimiento: Date;
  fechaVencimientoProrroga: Date | null;
  extensionId: string | null;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoPagado: number;
  montoInteresMora: number;
  estado: EstadoCuota;
  fechaPago: Date | null;
  detalles: number;
}

const efectivo = (c: CuotaRegistrada) =>
  c.fechaVencimientoProrroga ?? c.fechaVencimiento;
const centavos = (n: number) => Math.round(n * 100);

export function estadoDePlanEditado(
  estado: EstadoPrestamo,
  conservadas: readonly CuotaRegistrada[],
  hoy: string,
): EstadoPrestamo {
  if (estado !== EstadoPrestamo.ACTIVO && estado !== EstadoPrestamo.EN_MORA)
    return estado;
  return conservadas.some(
    (c) =>
      c.estado !== EstadoCuota.PAGADA &&
      centavos(c.monto) > centavos(c.montoPagado) &&
      getBogotaDayKey(efectivo(c)) < hoy,
  )
    ? EstadoPrestamo.EN_MORA
    : EstadoPrestamo.ACTIVO;
}

export function leerFechaDeEdicion(dia?: string) {
  if (dia === undefined) return undefined;
  const fecha = new Date(dia + 'T00:00:00-05:00');
  if (getBogotaDayKey(fecha) !== dia)
    throw new BadRequestException('La fecha indicada no es válida.');
  return fecha;
}

type PropuestaCalculoPlan = {
  capital: number;
  interes: number;
  cantidad: number;
  frecuencia: FrecuenciaPago;
  cambiaFrecuencia: boolean;
  primeraFutura?: Date;
};

/** Vencimiento de la cuota futura `i` según la propuesta (explícita, cambio de frecuencia o continuidad). */
function fechaVencimientoFutura(
  i: number,
  propuesta: PropuestaCalculoPlan,
  ancla: Date,
  ultima: CuotaRegistrada | undefined,
  ultimaOriginal: CuotaRegistrada | undefined,
  anteriores: readonly CuotaRegistrada[],
): Date {
  if (propuesta.primeraFutura) {
    return i === 0
      ? propuesta.primeraFutura
      : calcularFechaVencimiento(ancla, i + 1, propuesta.frecuencia);
  }
  if (propuesta.cambiaFrecuencia) {
    return calcularFechaVencimiento(
      ancla,
      i + (ultima ? 2 : 1),
      propuesta.frecuencia,
    );
  }
  return (
    anteriores[i]?.fechaVencimiento ??
    calcularFechaVencimiento(
      ultimaOriginal?.fechaVencimiento ?? ancla,
      i - anteriores.length + 2,
      propuesta.frecuencia,
    )
  );
}

export function proyectarCuotasRestantes(
  cuotas: readonly CuotaRegistrada[],
  base: { capital: number; interes: number; saldo: number; condonado: number },
  propuesta: {
    capital: number;
    interes: number;
    cantidad: number;
    frecuencia: FrecuenciaPago;
    cambiaFrecuencia: boolean;
    primeraFutura?: Date;
  },
  hoy: string,
  opciones?: {
    idsProtegidos?: ReadonlySet<string>;
    permitirLiquidar?: boolean;
    articuloCalendario?: boolean;
    articuloDeuda?: { restante: number; capital: number; interes: number };
    /*
     * Corrección quirúrgica de obligaciones (solo `correccionesCuotas`,
     * sin tocar monto, plazo, frecuencia ni fechas del plan): en artículos
     * la deuda la mandan precio e inicial, así que ninguna cuota debe
     * liberarse ni regenerarse — la corrección aplica en el lugar y el
     * excedente se reparte solo según el tratamiento elegido. Sin esto,
     * la regla `historiaAsumida` borraba las cuotas posteriores a la
     * última con rastro real y el abonado se re-cascaba en desorden.
     */
    conservarPlanCompleto?: boolean;
    /*
     * Créditos importados con carga histórica: su calendario es ficticio y
     * puede quedar en el pasado. Las cuotas futuras solo deben ser
     * crecientes y posteriores a la última cuota protegida; no se exige
     * que vencen después de hoy.
     */
    historiaAsumida?: boolean;
  },
) {
  let ultimaProtegida = -1;
  let capitalAnterior = 0;
  let interesAnterior = 0;
  cuotas.forEach((c, i) => {
    const ordinario = centavos(c.montoCapital) + centavos(c.montoInteres);
    if (
      c.numeroCuota !== i + 1 ||
      /*
       * En artículos con calendario histórico la importación puede haber
       * cargado el monto total sin desglosarlo en capital/interés, dejando
       * `monto ≠ montoCapital + montoInteres`. Solo se valida la conciliación
       * en créditos EFECTIVO donde el desglose es obligatorio para el cobro.
       */
      (!opciones?.articuloCalendario &&
        ![ordinario, ordinario + centavos(c.montoInteresMora)].includes(
          centavos(c.monto),
        ))
    ) {
      throw new BadRequestException(
        'El valor de las cuotas no concilia con su capital e interés registrados.',
      );
    }
    capitalAnterior += centavos(c.montoCapital);
    interesAnterior += centavos(c.montoInteres);
    /*
     * Protección por fecha: una cuota pasada sin ningún pago real
     * (sin detalles, sin abonado, sin mora, sin prórroga, sin extensión)
     * no tiene dinero que proteger. Las demás condiciones del bloque
     * `if` de abajo ya cubren las cuotas con valor registrado.
     *
     * Antes solo se relajaba para `articuloCalendario`. Ahora aplica
     * igual para EFECTIVO: si el vencimiento quedó mal importado y no
     * hubo cobros reales, el admin debe poder mover o reemplazar la cuota.
     */
    const protegidaPorFechaVencida =
      c.detalles === 0 &&
      c.montoPagado <= 0 &&
      c.montoInteresMora <= 0 &&
      !c.extensionId &&
      !c.fechaVencimientoProrroga &&
      getBogotaDayKey(efectivo(c)) <= hoy;
    if (opciones?.conservarPlanCompleto) {
      ultimaProtegida = i;
      return;
    }
    if (opciones?.historiaAsumida) {
      /*
       * En créditos importados el abonado supuesto no protege la cuota:
       * solo blinda lo que tiene rastro real (detalle de pago, prórroga,
       * extensión, mora o una cuota vacía ya vencida). El abonado que
       * quede en las cuotas liberadas se reparte en cascada sobre las
       * cuotas futuras, igual que un prepago.
       */
      const rastroReal =
        c.detalles > 0 ||
        c.montoInteresMora > 0 ||
        !!c.extensionId ||
        !!c.fechaVencimientoProrroga ||
        !!opciones?.idsProtegidos?.has(c.id) ||
        protegidaPorFechaVencida;
      if (rastroReal) ultimaProtegida = i;
    } else if (
      c.detalles ||
      c.fechaPago ||
      c.montoPagado > 0 ||
      c.montoInteresMora > 0 ||
      c.extensionId ||
      c.fechaVencimientoProrroga ||
      c.estado !== EstadoCuota.PENDIENTE ||
      opciones?.idsProtegidos?.has(c.id) ||
      protegidaPorFechaVencida
    )
      ultimaProtegida = i;
  });
  const condonado = centavos(base.condonado);
  /*
   * En artículos el capital/interés del calendario puede divergir de los
   * totales del crédito (la deuda la mandan precio e inicial): la suma de
   * las cuotas no tiene por qué conciliar con `base.capital`/`base.interes`.
   */
  if (
    !opciones?.articuloCalendario &&
    (capitalAnterior !== centavos(base.capital) ||
      interesAnterior + condonado !== centavos(base.interes))
  ) {
    throw new BadRequestException(
      'El plan no concilia con el capital o interés registrado. Revise los soportes antes de ajustar.',
    );
  }
  const conservadas = cuotas.slice(0, ultimaProtegida + 1);
  /*
   * Con el plan completo protegido no se proyecta ninguna cuota nueva:
   * `propuesta.cantidad` puede divergir del número real de filas (planes
   * históricos materializados a medias) y generar cuotas fantasma.
   */
  const cantidad = opciones?.conservarPlanCompleto
    ? 0
    : propuesta.cantidad - conservadas.length;
  if (cantidad < 0) {
    throw new BadRequestException(
      'El nuevo plan debe conservar las cuotas protegidas y no puede tener menos cuotas que ellas.',
    );
  }

  let capital: number;
  let interes: number;
  let saldo: number;
  if (opciones?.articuloCalendario && opciones.articuloDeuda) {
    /*
     * Las cuotas futuras de un artículo cobran la deuda que queda por
     * pagar — no el remanente del calendario, que puede divergir del
     * crédito. `pendienteCons` es lo que ya cubren las cuotas protegidas;
     * el resto se reparte entre las nuevas proporcional a la deuda.
     */
    const pendienteCons = conservadas.reduce(
      (s, c) => s + Math.max(0, centavos(c.monto) - centavos(c.montoPagado)),
      0,
    );
    const aDistribuir = Math.max(
      0,
      centavos(opciones.articuloDeuda.restante) - pendienteCons,
    );
    const capRest = centavos(opciones.articuloDeuda.capital);
    const intRest = centavos(opciones.articuloDeuda.interes);
    const totalRest = capRest + intRest;
    capital =
      totalRest > 0
        ? Math.round((aDistribuir * capRest) / totalRest)
        : aDistribuir;
    interes = aDistribuir - capital;
    saldo = centavos(base.saldo);
  } else {
    capital =
      centavos(propuesta.capital) -
      conservadas.reduce((s, c) => s + centavos(c.montoCapital), 0);
    interes =
      centavos(propuesta.interes) -
      condonado -
      conservadas.reduce((s, c) => s + centavos(c.montoInteres), 0);
    saldo =
      centavos(base.saldo) +
      centavos(propuesta.capital) -
      capitalAnterior +
      centavos(propuesta.interes) -
      condonado -
      interesAnterior;
  }
  // Al bajar la tasa o el plazo, el interés ya cobrado en cuotas protegidas
  // puede superar el nuevo interés total aunque el total por cobrar siga
  // siendo válido (`capital + interes >= 0`). Se absorbe en capital futuro
  // para no generar cuotas con interés negativo ni rechazar el plan.
  if (!opciones?.articuloDeuda && capital + interes >= 0) {
    if (interes < 0) {
      capital += interes;
      interes = 0;
    } else if (capital < 0) {
      interes += capital;
      capital = 0;
    }
  }
  /*
   * En créditos de artículo la deuda restante ya se calculó contra el
   * crédito, así que las mismas protecciones aplican: ni capital/interés
   * negativos ni deuda sin cuotas que la cobre — salvo cuando se están
   * corrigiendo explícitamente las obligaciones del calendario de un
   * artículo (permitirLiquidar + articuloCalendario), donde las cuotas
   * son solo calendario y no alteran la deuda pactada del bien.
   */
  const planImposible =
    capital < 0 ||
    interes < 0 ||
    (cantidad === 0 &&
      (capital !== 0 || interes !== 0) &&
      !(opciones?.articuloCalendario && opciones?.permitirLiquidar));
  if (
    ![capital, interes, saldo].every(Number.isSafeInteger) ||
    planImposible ||
    (saldo <= 0 && !opciones?.permitirLiquidar)
  ) {
    throw new BadRequestException(
      'La propuesta reduce el importe por debajo de lo protegido o requiere liquidar el crédito.',
    );
  }
  // Las cuotas del sistema se cobran en pesos; el residuo exacto queda en la última.
  const capitalBase =
    cantidad > 0 ? Math.floor(capital / cantidad / 100) * 100 : 0;
  const interesBase =
    cantidad > 0 ? Math.floor(interes / cantidad / 100) * 100 : 0;
  const ultima = conservadas.at(-1);
  const anteriores = cuotas.slice(conservadas.length);
  const fechaPiso = conservadas.reduce((piso, c) => {
    const dia = getBogotaDayKey(efectivo(c));
    return dia > piso ? dia : piso;
  }, opciones?.historiaAsumida ? '' : hoy);
  const ultimaOriginal = anteriores.at(-1);
  let ancla = propuesta.primeraFutura;
  if (!ancla && propuesta.cambiaFrecuencia && ultima) ancla = efectivo(ultima);
  ancla ??= anteriores[0]?.fechaVencimiento ?? (ultima && efectivo(ultima));
  if (cantidad > 0 && !ancla)
    throw new BadRequestException(
      'Informe el vencimiento de la primera cuota futura.',
    );
  const cuotaFutura = (_: unknown, i: number) => {
    const fechaVencimiento = fechaVencimientoFutura(
      i,
      propuesta,
      ancla,
      ultima,
      ultimaOriginal,
      anteriores,
    );
    const montoCapital =
      (i === cantidad - 1 ? capital - capitalBase * i : capitalBase) / 100;
    const montoInteres =
      (i === cantidad - 1 ? interes - interesBase * i : interesBase) / 100;
    const monto = montoCapital + montoInteres;
    if (monto <= 0 || monto >= 100_000_000) {
      throw new BadRequestException(
        'Los importes no permiten repartir el saldo en esa cantidad de cuotas.',
      );
    }
    return {
      numeroCuota: conservadas.length + i + 1,
      fechaVencimiento,
      monto,
      montoCapital,
      montoInteres,
      montoPagado: 0,
      estado: EstadoCuota.PENDIENTE as EstadoCuota,
    };
  };
  const futuras =
    cantidad === 0 ? [] : Array.from({ length: cantidad }, cuotaFutura);
  /*
   * El abonado supuesto de las cuotas liberadas (historia asumida) se
   * reparte en cascada sobre las cuotas futuras, igual que un prepago:
   * primero cubre la cuota más próxima y el excedente sigue a la
   * siguiente. Si no cabe en el plan nuevo se rechaza para no perder
   * dinero en silencio.
   */
  if (opciones?.historiaAsumida) {
    let restantePagado = anteriores.reduce(
      (s, c) => s + Math.max(0, centavos(c.montoPagado)),
      0,
    );
    for (const futura of futuras) {
      const aplicado = Math.min(restantePagado, centavos(futura.monto));
      if (aplicado <= 0) break;
      futura.montoPagado = aplicado / 100;
      futura.estado =
        aplicado >= centavos(futura.monto)
          ? EstadoCuota.PAGADA
          : EstadoCuota.PARCIAL;
      restantePagado -= aplicado;
    }
    if (restantePagado > 0) {
      throw new BadRequestException(
        'El abonado de las cuotas que salen del plan excede la deuda del nuevo plan: ajuste el número de cuotas o el abonado.',
      );
    }
  }
  let diaAnterior = fechaPiso;
  for (const cuota of futuras) {
    const dia = getBogotaDayKey(cuota.fechaVencimiento);
    if (!dia || dia <= diaAnterior) {
      throw new BadRequestException(
        'Cada vencimiento futuro debe ser posterior a hoy y a las cuotas protegidas o anteriores.',
      );
    }
    diaAnterior = dia;
  }
  return { conservadas, futuras, saldo: saldo / 100 };
}

export async function guardarCuotasFuturas(
  tx: TransaccionPrisma,
  prestamoId: string,
  actuales: readonly { id: string }[],
  futuras: ReadonlyArray<{
    numeroCuota: number;
    fechaVencimiento: Date;
    monto: number;
    montoCapital: number;
    montoInteres: number;
    montoPagado: number;
    montoInteresMora?: number;
    estado?: EstadoCuota;
  }>,
) {
  for (const [i, futura] of futuras.entries()) {
    const actual = actuales[i];
    const data = {
      monto: futura.monto,
      montoCapital: futura.montoCapital,
      montoInteres: futura.montoInteres,
      fechaVencimiento: futura.fechaVencimiento,
      // El tratamiento de excedentes puede dejar una cuota futura con abono
      // o condonación ya aplicados: hay que persistir ese resultado.
      ...(futura.montoPagado !== undefined
        ? { montoPagado: futura.montoPagado }
        : {}),
      ...(futura.montoInteresMora !== undefined
        ? { montoInteresMora: futura.montoInteresMora }
        : {}),
      ...(futura.estado !== undefined ? { estado: futura.estado } : {}),
    };
    if (actual) {
      await tx.cuota.update({ where: { id: actual.id, prestamoId }, data }); // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
    }
  }
  if (actuales.length > futuras.length) {
    await tx.cuota.deleteMany({
      where: {
        prestamoId,
        id: { in: actuales.slice(futuras.length).map((c) => c.id) },
      },
    });
  } else if (futuras.length > actuales.length) {
    await tx.cuota.createMany({
      data: futuras.slice(actuales.length).map((c) => ({
        prestamoId,
        numeroCuota: c.numeroCuota,
        fechaVencimiento: c.fechaVencimiento,
        monto: c.monto,
        montoCapital: c.montoCapital,
        montoInteres: c.montoInteres,
        montoPagado: c.montoPagado,
        montoInteresMora: c.montoInteresMora ?? 0,
        estado: c.estado ?? EstadoCuota.PENDIENTE,
      })),
    });
  }
}
