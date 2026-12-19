import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { RolUsuario } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UsuarioAutenticado } from '../common/types';
import { corregirArticuloHistorico } from './correccion-articulo-historico';

/*
 * Corrección única al arranque: créditos históricos de artículo importados
 * con el parser viejo, que guardó `precioVentaArticulo = monto + cuotaInicial`
 * cuando el Excel no traía «Precio total pactado» y «Total financiado» en
 * realidad era el precio de venta (la inicial quedaba sumada al artículo).
 *
 * La lista está auditada contra el Excel de producción y el catálogo
 * (scripts/correccion-inicial-lista.json): solo entran créditos con la firma
 * del bug que la simulación marcó corregibles. Se excluyeron los que ya
 * estaban bien (precio = financiado + inicial sin exceso) y los que el
 * catálogo contradice.
 *
 * Idempotente: solo corrige si `precioVentaArticulo` sigue siendo exactamente
 * el valor inflado auditado (`precioBug`); después de corregir ya no coincide
 * y además queda la auditoría CORREGIR_ARTICULO_HISTORICO. Si el crédito
 * cambió por otra vía, se omite.
 */
const CREDITOS_A_CORREGIR: ReadonlyArray<{ numeroPrestamo: string; precioBug: number }> = [
  { numeroPrestamo: 'HIST-004dbe7db27d3661fcd8eb7c4680bd203f9087ad', precioBug: 3000000 },
  { numeroPrestamo: 'HIST-0065ca1054024d62ee5c8379049dcead73b28183', precioBug: 1340000 },
  { numeroPrestamo: 'HIST-08b42542e82c91a98bf3d7109efa675d3c44f5a7', precioBug: 700000 },
  { numeroPrestamo: 'HIST-098e474a8c38c616e06371f72c7e498547a17eca', precioBug: 3460000 },
  { numeroPrestamo: 'HIST-0dc9c942bec93c9abe6b36893230e5fe1975a9f5', precioBug: 4845000 },
  { numeroPrestamo: 'HIST-10ddddc16762009196e4e133b6aae90e15cff214', precioBug: 2200000 },
  { numeroPrestamo: 'HIST-111affb47130cc38ad94e0523afa20c2cc296ee7', precioBug: 2680000 },
  { numeroPrestamo: 'HIST-163be4e2fdc5e5a6d1d6bca0673b7d02880610dd', precioBug: 1040000 },
  { numeroPrestamo: 'HIST-1df5008ba97ceb7033ccb649344252e16e396caa', precioBug: 1920000 },
  { numeroPrestamo: 'HIST-21c50a3af68ed16b7089c95ae3d9a9cb7c553a3e', precioBug: 2350000 },
  { numeroPrestamo: 'HIST-21ec659fb9998af233bda7d9a7cc1f697f93b118', precioBug: 3380000 },
  { numeroPrestamo: 'HIST-236680a454d6b6d8233e2c284ba93edbd141787c', precioBug: 428000 },
  { numeroPrestamo: 'HIST-247f9737587a69aab9f61330fb1a5eb49c8f1c94', precioBug: 1044000 },
  { numeroPrestamo: 'HIST-2588e35b9fb972591354ecc609bb34ce717318e2', precioBug: 4320000 },
  { numeroPrestamo: 'HIST-27067870cce06f90cd4726ef59e146c80f14147f', precioBug: 1826000 },
  { numeroPrestamo: 'HIST-27c48de782d6e2b228ca188b5ef2adeaebb51e30', precioBug: 2740000 },
  { numeroPrestamo: 'HIST-2b3302f246ea6d9b7e2234b87c16e9061bba7087', precioBug: 4200000 },
  { numeroPrestamo: 'HIST-2c92b23a464fa77d12806546095f9a9c828ae363', precioBug: 2950000 },
  { numeroPrestamo: 'HIST-3031b6a0607ab0172276036ae7a76dd301831d09', precioBug: 1670000 },
  { numeroPrestamo: 'HIST-312226327491e5d2e45829a06b4ca34abe1dee91', precioBug: 3700000 },
  { numeroPrestamo: 'HIST-32007c30973f8ac430d309adc7850151c5a6124b', precioBug: 1870000 },
  { numeroPrestamo: 'HIST-32dd700003c4f8f7cdaef1977eb148ad932ce4e7', precioBug: 1670000 },
  { numeroPrestamo: 'HIST-3659eeba3d3ca498586680c5e2de0d213f22b65d', precioBug: 3840000 },
  { numeroPrestamo: 'HIST-373786c943bff5082e43bdd97a1df90ab86cb98c', precioBug: 1920000 },
  { numeroPrestamo: 'HIST-377989141c7d77d1aadd1b2b7dd7f6908dd0ce41', precioBug: 2940000 },
  { numeroPrestamo: 'HIST-450fec7ec8bb8b13b1d2092edcad2dadeacc5882', precioBug: 3500000 },
  { numeroPrestamo: 'HIST-492520dfbdcc95f74c0a7c0976f2af47434a55f8', precioBug: 4100000 },
  { numeroPrestamo: 'HIST-4ae4f209a0facd640d12e0b78bc921edcb0f69b4', precioBug: 9720000 },
  { numeroPrestamo: 'HIST-4ca3cb9ec5d2e0cc86d42795dbb3d7fd89cc0c83', precioBug: 4360000 },
  { numeroPrestamo: 'HIST-4fea0acf96b3161d12b29a330ec8e97be86c583b', precioBug: 1920000 },
  { numeroPrestamo: 'HIST-5622e3a83e99e93eeaa8ad4c06112cdf0acd0543', precioBug: 2200000 },
  { numeroPrestamo: 'HIST-57e058c88385bd23faf8b40efe64abf0201ff78a', precioBug: 1000000 },
  { numeroPrestamo: 'HIST-57f74af8216fa5900c402f8f0c9e8ab3aec09d53', precioBug: 2600000 },
  { numeroPrestamo: 'HIST-6015d2aafb1cea96d603135ec18102947e23beb0', precioBug: 4200000 },
  { numeroPrestamo: 'HIST-615730876a1014e61d7746485cebd7e2fb3670be', precioBug: 3000000 },
  { numeroPrestamo: 'HIST-628bf33bada6f7ebb5e203dbd6f0006b2fdadbf9', precioBug: 1700000 },
  { numeroPrestamo: 'HIST-632e5b4a87373f12e4a1adca648f6149f46af577', precioBug: 3000000 },
  { numeroPrestamo: 'HIST-6eb2882aa414bea49f697cc0153e6ef208a60291', precioBug: 460000 },
  { numeroPrestamo: 'HIST-724ea4e29faf060926d517c726655ba095e041dd', precioBug: 2340000 },
  { numeroPrestamo: 'HIST-74627c0c19c9466127b792e6e2001283aba8fd98', precioBug: 2300000 },
  { numeroPrestamo: 'HIST-7770aada82daf62d71e4fefa0dd7869e929ce51e', precioBug: 4200000 },
  { numeroPrestamo: 'HIST-790d464b01a9c89a39f237783bf98a44e507a634', precioBug: 3160000 },
  { numeroPrestamo: 'HIST-8bdab3d817abeded4dc9bb2adf4d7e4ae296a17e', precioBug: 4200000 },
  { numeroPrestamo: 'HIST-9830bc87ba763ab187cbdfcf9387ee8aab884244', precioBug: 950000 },
  { numeroPrestamo: 'HIST-9a8d77603f3c3496685c1372a7b1e27c9f932ef2', precioBug: 854000 },
  { numeroPrestamo: 'HIST-9d28837e7c4e7e079a4e07f81ff2d4c9626688aa', precioBug: 2200000 },
  { numeroPrestamo: 'HIST-a4d1915262a2f03e1a9c49bc78b57ff988f149c2', precioBug: 1100000 },
  { numeroPrestamo: 'HIST-a5dfb8ccb94ac8b888a782c570d8fa867f8eecd7', precioBug: 910000 },
  { numeroPrestamo: 'HIST-a61f5e973945b4533d54d9536a74795ccef5c141', precioBug: 3500000 },
  { numeroPrestamo: 'HIST-a79146b1aa4fb5387ea63aaa280951f2e98275fd', precioBug: 4100000 },
  { numeroPrestamo: 'HIST-b1841d26d4c0d8f04ab5a12b00e9a5297d96ba5b', precioBug: 3900000 },
  { numeroPrestamo: 'HIST-b5f4ab1f3839b2ebc1a236ee45dcde6c5a205d42', precioBug: 680000 },
  { numeroPrestamo: 'HIST-b78ea9686cf3dcde25cf93b9c861ce6791fecb99', precioBug: 2000000 },
  { numeroPrestamo: 'HIST-b8a4ef47a4167df94a5b6e23ab2895aa702d7c25', precioBug: 3650000 },
  { numeroPrestamo: 'HIST-b8e82ffcb8c65a87f0134e2efb392a74637f45e9', precioBug: 942000 },
  { numeroPrestamo: 'HIST-ba3f48c2e70622755831af9341e964ec4d1dcbe9', precioBug: 920000 },
  { numeroPrestamo: 'HIST-c15ae5d18e6e127a4df45066a3dab915ddd0c454', precioBug: 1040000 },
  { numeroPrestamo: 'HIST-c2825b6b941326a020e4636ac4574bbd625735b5', precioBug: 776000 },
  { numeroPrestamo: 'HIST-cbbe1b198e6573784275f0a08ce5ef422fad5c29', precioBug: 2500000 },
  { numeroPrestamo: 'HIST-d11964ce118313dbc2445be4ce96f58b4c082bd4', precioBug: 854000 },
  { numeroPrestamo: 'HIST-d2b48415bf4ddc8b6984a1e21f5e138a93779c0a', precioBug: 2200000 },
  { numeroPrestamo: 'HIST-dc424f4342dc08b0c5412f8a6e27f554d2cb0237', precioBug: 1870000 },
  { numeroPrestamo: 'HIST-e226e8edc1b8bb8c7f4ee50437cde4ddb546500f', precioBug: 220000 },
  { numeroPrestamo: 'HIST-e61520765ec037be700166fe7f4ad0a4a5782ef2', precioBug: 2700000 },
  { numeroPrestamo: 'HIST-e8a8773f97eac28d246b99988841d31d3df2b64e', precioBug: 3572000 },
  { numeroPrestamo: 'HIST-eb6e3097bcd64f9bc4868bd3b3058ba278017e5e', precioBug: 1340000 },
  { numeroPrestamo: 'HIST-f7693ad57cf11ced25cdc61acfb17c57ecaec3a4', precioBug: 2120000 },
];

const MOTIVO =
  'Corrección automática al arranque: la cuota inicial se había sumado al precio del artículo en la importación histórica.';

@Injectable()
export class CorreccionInicialArticuloArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionInicialArticuloArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await this.ejecutar();
    } catch (error) {
      this.logger.error(
        `Corrección de inicial en precio de artículo falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async ejecutar(): Promise<void> {
    const numeros = CREDITOS_A_CORREGIR.map((c) => c.numeroPrestamo);
    const prestamos = await this.prisma.prestamo.findMany({
      where: {
        numeroPrestamo: { in: numeros },
        eliminadoEn: null,
        tipoPrestamo: 'ARTICULO',
        cargaHistoricaEn: { not: null },
        cuotaInicial: { gt: 0 },
        precioVentaArticulo: { not: null },
      },
      select: {
        id: true,
        numeroPrestamo: true,
        monto: true,
        precioVentaArticulo: true,
        cuotaInicial: true,
        version: true,
      },
    });
    if (prestamos.length === 0) return;

    const auditorias = await this.prisma.registroAuditoria.findMany({
      where: {
        accion: 'CORREGIR_ARTICULO_HISTORICO',
        entidad: 'Prestamo',
        entidadId: { in: prestamos.map((p) => p.id) },
      },
      select: { entidadId: true },
    });
    const yaAuditados = new Set(auditorias.map((a) => a.entidadId));

    const actor = await this.prisma.usuario.findFirst({
      where: {
        estado: 'ACTIVO',
        eliminadoEn: null,
        rol: { in: [RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR] },
      },
      orderBy: { creadoEn: 'asc' },
      select: { id: true, correo: true, rol: true },
    });
    if (!actor) {
      this.logger.warn('Sin administrador activo: se omite la corrección de inicial en precio de artículo.');
      return;
    }
    const usuario: UsuarioAutenticado = actor;

    const esperado = new Map(CREDITOS_A_CORREGIR.map((c) => [c.numeroPrestamo, c.precioBug]));
    let corregidos = 0;
    let omitidos = 0;
    let fallidos = 0;

    for (const prestamo of prestamos) { // NOSONAR: secuencial a proposito (una correccion a la vez)
      const precioBug = esperado.get(prestamo.numeroPrestamo);
      const precioActual = Number(prestamo.precioVentaArticulo);
      if (
        precioBug === undefined ||
        precioActual !== precioBug ||
        yaAuditados.has(prestamo.id)
      ) {
        omitidos++;
        continue;
      }
      try {
        const inicial = Number(prestamo.cuotaInicial);
        const abonos = await this.poolAbonosHistoricos(prestamo.id);
        const condiciones = {
          precio: precioActual - inicial,
          inicial,
          abonosPosterioresALaInicial: abonos,
        };
        const revision = await corregirArticuloHistorico(
          this.prisma,
          prestamo.id,
          usuario,
          condiciones,
        );
        const huella = (revision as { huella?: string }).huella;
        if (!huella) throw new Error('La simulación no devolvió huella.');
        await corregirArticuloHistorico(this.prisma, prestamo.id, usuario, condiciones, {
          ...condiciones,
          huella,
          motivo: MOTIVO,
          tipoCambio: 'CORRECCION',
        });
        corregidos++;
        this.logger.log(
          `${prestamo.numeroPrestamo}: precio ${precioActual} → ${precioActual - inicial}`,
        );
      } catch (error) {
        fallidos++;
        this.logger.error(
          `${prestamo.numeroPrestamo}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    this.logger.log(
      `Corrección de inicial en precio de artículo: ${corregidos} corregidos, ${omitidos} omitidos, ${fallidos} con error.`,
    );
  }

  /** Pool de abonos históricos: lo aplicado a cuotas menos pagos reales. */
  private async poolAbonosHistoricos(prestamoId: string): Promise<number> {
    const cuotas = await this.prisma.cuota.findMany({
      where: { prestamoId },
      select: { montoPagado: true },
    });
    const pagos = await this.prisma.pago.findMany({
      where: { prestamoId, reversion: null },
      select: { detalles: { select: { montoCapital: true } } },
    });
    const enCuotas = cuotas.reduce((s, c) => s + Number(c.montoPagado), 0);
    const pagadoReal = pagos.reduce(
      (s, p) => s + p.detalles.reduce((t, d) => t + Number(d.montoCapital), 0),
      0,
    );
    return Math.max(0, Math.round(enCuotas - pagadoReal));
  }
}
