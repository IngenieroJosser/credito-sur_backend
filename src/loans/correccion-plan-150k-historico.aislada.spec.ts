import { randomUUID } from 'node:crypto';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { CorreccionPlan150kHistoricoArranque } from './correccion-plan-150k-historico-arranque';
import { PrismaService } from '../prisma/prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';

/**
 * Verifica el script de arranque que corrige los planes históricos de
 * Verónica Palacios (6 cuotas pagadas de $150.000, quedan $300.000) y
 * Diana Patricia Perea (7 pagadas, queda $150.000): la carga había dejado
 * obligaciones de $175.000 y abonados inflados.
 */

const CASOS = [
  {
    dni: '1077442315',
    nombre: 'Veronica Palacios',
    numero: 'HIST-VERO',
    montoCarga: 1_175_000,
    totalPagadoCarga: 1_050_000,
    capitalPagadoCarga: 875_000,
    interesPagadoCarga: 175_000,
    saldoCarga: 325_000,
    estadoCarga: 'EN_MORA' as const,
    cuotasPagadas: 6,
    // Cuotas 1-7 de $175.000 con $150.000 abonados cada una; la 8 de $150.000.
    montos: [175_000, 175_000, 175_000, 175_000, 175_000, 175_000, 175_000, 150_000],
    capitales: [150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 125_000],
    abonados: [150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 0],
    esperado: { saldo: 300_000, capitalPagado: 750_000, interesPagado: 150_000, totalPagado: 900_000, estado: 'EN_MORA' },
  },
  {
    dni: '1003934396',
    nombre: 'Diana Patricia Perea',
    numero: 'HIST-PEREA',
    montoCarga: 1_200_000,
    totalPagadoCarga: 1_200_000,
    capitalPagadoCarga: 1_000_000,
    interesPagadoCarga: 200_000,
    saldoCarga: 200_000,
    estadoCarga: 'ACTIVO' as const,
    cuotasPagadas: 7,
    montos: [175_000, 175_000, 175_000, 175_000, 175_000, 175_000, 175_000, 175_000],
    capitales: [150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 150_000],
    abonados: [150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 150_000, 150_000],
    esperado: { saldo: 150_000, capitalPagado: 875_000, interesPagado: 175_000, totalPagado: 1_050_000, estado: 'ACTIVO' },
  },
];

async function prepararCaso(prisma: PrismaService, caso: (typeof CASOS)[number], clave: string) {
  const previo = await prisma.cliente.findUnique({ where: { dni: caso.dni } });
  if (previo) {
    const prestamosPrevios = await prisma.prestamo.findMany({
      where: { clienteId: previo.id },
      select: { id: true },
    });
    const ids = prestamosPrevios.map((p) => p.id);
    await prisma.cuota.deleteMany({ where: { prestamoId: { in: ids } } });
    await prisma.prestamo.deleteMany({ where: { clienteId: previo.id } });
    await prisma.cliente.delete({ where: { id: previo.id } });
  }
  const usuario = await prisma.usuario.create({
    data: {
      correo: `plan150-${caso.numero}-${clave}@example.invalid`,
      nombres: 'Admin', apellidos: 'Prueba', rol: 'ADMIN',
      hashContrasena: 'x',
    },
  });
  const cliente = await prisma.cliente.create({
    data: {
      dni: caso.dni, codigo: clave, nombres: caso.nombre.split(' ')[0],
      apellidos: caso.nombre.split(' ').slice(1).join(' '),
      telefono: '3000000000', creadoPorId: usuario.id,
    },
  });
  // Vencimientos semanales: los primeros en el pasado, el último en 2027.
  const vencimientos = caso.montos.map((_, i) => {
    const fecha = new Date(Date.UTC(2026, 10, 7 + i * 7, 5));
    return fecha;
  });
  // La última cuota vence en feb-2027 para que quede PENDIENTE segura.
  vencimientos[7] = new Date(Date.UTC(2027, 1, 16, 5));

  const credito = await prisma.prestamo.create({
    data: {
      numeroPrestamo: `${caso.numero}-${clave}`,
      tipoPrestamo: 'EFECTIVO',
      clienteId: cliente.id,
      creadoPorId: usuario.id,
      monto: caso.montoCarga,
      tasaInteres: 20,
      tasaInteresMora: 0,
      interesTotal: 200_000,
      totalPagado: caso.totalPagadoCarga,
      capitalPagado: caso.capitalPagadoCarga,
      interesPagado: caso.interesPagadoCarga,
      saldoPendiente: caso.saldoCarga,
      plazoMeses: 2,
      frecuenciaPago: 'SEMANAL',
      cantidadCuotas: 8,
      estado: caso.estadoCarga,
      estadoAprobacion: 'APROBADO',
      fechaInicio: new Date('2026-10-23T05:00:00.000Z'),
      fechaPrimerCobro: vencimientos[0],
      fechaFin: vencimientos[7],
      cargaHistoricaEn: new Date('2026-12-22T05:00:00.000Z'),
      cuotas: {
        create: caso.montos.map((m, i) => ({
          numeroCuota: i + 1,
          fechaVencimiento: vencimientos[i],
          monto: m,
          montoCapital: caso.capitales[i],
          montoInteres: 25_000,
          montoInteresMora: 0,
          montoPagado: caso.abonados[i],
          estado: caso.abonados[i] >= m ? 'PAGADA' : i === 7 ? 'PENDIENTE' : 'VENCIDA',
          fechaPago: caso.abonados[i] > 0 ? vencimientos[i] : null,
        })),
      },
    },
  });
  return credito;
}

describeConBaseAislada(
  'corrección plan $150.000 histórico al arranque',
  'plan 150k',
  () => {
    it.each(CASOS.map((c, i) => [c.nombre, i] as const))(
      'corrige el plan de %s y es idempotente',
      async (_nombre, indice) => {
        const caso = CASOS[indice];
        const prisma = new PrismaService(new EventEmitter2());
        await prisma.$connect();
        try {
          const clave = randomUUID().slice(0, 12);
          const credito = await prepararCaso(prisma, caso, clave);

          const svc = new CorreccionPlan150kHistoricoArranque(prisma);
          await (svc as any).ejecutar();

          const despues = await prisma.prestamo.findUniqueOrThrow({
            where: { id: credito.id },
            include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
          });
          expect(Number(despues.monto)).toBe(1_000_000);
          expect(Number(despues.saldoPendiente)).toBe(caso.esperado.saldo);
          expect(Number(despues.capitalPagado)).toBe(caso.esperado.capitalPagado);
          expect(Number(despues.interesPagado)).toBe(caso.esperado.interesPagado);
          expect(Number(despues.totalPagado)).toBe(caso.esperado.totalPagado);
          expect(despues.estado).toBe(caso.esperado.estado);
          expect(despues.cuotas).toHaveLength(8);
          for (const c of despues.cuotas) {
            expect(Number(c.monto)).toBe(150_000);
            expect(Number(c.montoCapital)).toBe(125_000);
            expect(Number(c.montoInteres)).toBe(25_000);
          }
          for (let i = 0; i < caso.cuotasPagadas; i++) {
            expect(despues.cuotas[i].estado).toBe('PAGADA');
            expect(Number(despues.cuotas[i].montoPagado)).toBe(150_000);
          }
          for (let i = caso.cuotasPagadas; i < 8; i++) {
            expect(Number(despues.cuotas[i].montoPagado)).toBe(0);
            expect(despues.cuotas[i].estado).not.toBe('PAGADA');
          }
          // La cuota que queda sin abono pierde la fecha de pago supuesta.
          const ultima = despues.cuotas[7];
          expect(ultima.fechaPago).toBeNull();

          const auditoria = await prisma.registroAuditoria.findFirst({
            where: { accion: 'REPARACION_PLAN_150K_HISTORICO', entidadId: credito.id },
          });
          expect(auditoria).not.toBeNull();

          // Segunda corrida: no debe tocar nada.
          await (svc as any).ejecutar();
          const otraVez = await prisma.prestamo.findUniqueOrThrow({
            where: { id: credito.id },
            include: { cuotas: true },
          });
          expect(otraVez.cuotas).toHaveLength(despues.cuotas.length);
          expect(Number(otraVez.saldoPendiente)).toBe(caso.esperado.saldo);
        } finally {
          await prisma.$disconnect();
        }
      },
    );

    it('omite el crédito si el estado no coincide con la firma', async () => {
      const prisma = new PrismaService(new EventEmitter2());
      await prisma.$connect();
      try {
        const caso = CASOS[0];
        const clave = randomUUID().slice(0, 12);
        const credito = await prepararCaso(prisma, caso, clave);
        // El abonado real ya no es el de la carga: no debe adivinar.
        await prisma.prestamo.update({
          where: { id: credito.id },
          data: { totalPagado: 800_000 },
        });
        await prisma.cuota.updateMany({
          where: { prestamoId: credito.id, numeroCuota: 7 },
          data: { montoPagado: 0, estado: 'PENDIENTE' },
        });

        const svc = new CorreccionPlan150kHistoricoArranque(prisma);
        await (svc as any).ejecutar();

        const despues = await prisma.prestamo.findUniqueOrThrow({
          where: { id: credito.id },
          include: { cuotas: true },
        });
        // Cuota 7 sigue con $175.000: no se tocó.
        const c7 = despues.cuotas.find((c) => c.numeroCuota === 7)!;
        expect(Number(c7.monto)).toBe(175_000);
        expect(Number(despues.monto)).toBe(caso.montoCarga);
      } finally {
        await prisma.$disconnect();
      }
    });
  },
);
