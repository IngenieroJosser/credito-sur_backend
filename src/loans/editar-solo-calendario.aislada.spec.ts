import { randomUUID } from 'node:crypto';
import { RolUsuario } from '@prisma/client';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { editarPlanAdministrativo } from './editar-plan-administrativo';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';

const porIndice = <T,>(i: number, ...valores: T[]): T =>
  valores[Math.min(i, valores.length - 1)];

describeConBaseAislada(
  'Corrección de calendario histórico con PostgreSQL aislado',
  'calendario',
  (prisma) => {
    const calcular = () => {
      throw new Error('El modo soloCalendario no debe calcular planes.');
    };

    async function crearCreditoHistorico(clave: string, prorroga = false) {
      const usuario = await prisma.usuario.create({
        data: {
          correo: `calendario-${clave}@example.invalid`,
          nombres: 'Admin',
          apellidos: 'Prueba',
          rol: 'ADMIN',
          hashContrasena: 'sin-acceso',
        },
      });
      const titular = await prisma.cliente.create({
        data: {
          dni: clave,
          codigo: clave,
          nombres: 'Titular',
          apellidos: 'Prueba',
          telefono: '3000000000',
          creadoPorId: usuario.id,
        },
      });
      // Cronograma viejo: quincenas de 15 días (el defecto del importador).
      const vencimientos = [0, 1, 2, 3].map(
        (i) => new Date(Date.UTC(2025, 3, 15 + 15 * i, 15)),
      );
      const credito = await prisma.prestamo.create({
        data: {
          numeroPrestamo: `CAL-${clave}`,
          clienteId: titular.id,
          creadoPorId: usuario.id,
          tipoPrestamo: 'ARTICULO',
          monto: 420000,
          cuotaInicial: 60000,
          precioVentaArticulo: 480000,
          capitalPagado: 160000,
          totalPagado: 160000,
          saldoPendiente: 260000,
          interesTotal: 0,
          tasaInteres: 0,
          tasaInteresMora: 0,
          plazoMeses: 2,
          frecuenciaPago: 'QUINCENAL',
          cantidadCuotas: vencimientos.length,
          fechaInicio: new Date('2025-04-01T15:00:00.000Z'),
          fechaPrimerCobro: vencimientos[0],
          fechaFin: vencimientos.at(-1)!,
          cargaHistoricaEn: new Date('2025-04-01T15:00:00.000Z'),
          estado: 'EN_MORA',
          estadoAprobacion: 'APROBADO',
          cuotas: {
            create: vencimientos.map((fechaVencimiento, i) => ({
              numeroCuota: i + 1,
              fechaVencimiento,
              monto: 105000,
              montoCapital: 105000,
              montoInteres: 0,
              montoPagado: porIndice(i, 105000, 55000, 0),
              estado: porIndice(
                i,
                'PAGADA',
                'PARCIAL',
                'VENCIDA',
                'PENDIENTE',
              ),
              ...(prorroga && i === 3
                ? {
                    fechaVencimientoProrroga: new Date(
                      '2026-01-10T15:00:00.000Z',
                    ),
                  }
                : {}),
            })),
          },
        },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });
      // Un pago real posterior a la importación: no puede tocarse.
      await prisma.pago.create({
        data: {
          numeroPago: `CALP-${clave}`,
          clienteId: titular.id,
          prestamoId: credito.id,
          cobradorId: usuario.id,
          montoTotal: 30000,
          metodoPago: 'EFECTIVO',
          tipoRegistro: 'ABONO',
          fechaPago: new Date('2025-05-20T15:00:00.000Z'),
          detalles: {
            create: {
              cuotaId: credito.cuotas[1].id,
              monto: 30000,
              montoCapital: 30000,
              montoInteres: 0,
              montoInteresMora: 0,
            },
          },
        },
      });
      return { usuario, credito };
    }

    it('reescribe solo las fechas de todas las cuotas protegidas y conserva lo financiero', async () => {
      const clave = randomUUID().slice(0, 12);
      const { usuario, credito } = await crearCreditoHistorico(clave);
      const actor = { id: usuario.id, rol: RolUsuario.ADMIN };
      const cambios: EditarPlanAdministrativoDto = {
        version: credito.version,
        soloCalendario: true,
        fechaPrimerCobro: '2025-04-15',
      };
      const simulacion = await editarPlanAdministrativo(
        prisma,
        credito.id,
        cambios,
        actor,
        calcular,
      );
      expect(simulacion.huella).toMatch(/^[a-f0-9]{64}$/);
      expect(simulacion.cuotasConservadas).toBe(4);
      expect(simulacion.saldoPendiente).toBe(260000);
      expect(
        (
          await prisma.prestamo.findUniqueOrThrow({
            where: { id: credito.id },
          })
        ).version,
      ).toBe(credito.version);

      const confirmacion: ConfirmarPlanAdministrativoDto = {
        ...cambios,
        huella: simulacion.huella!,
        motivo: 'Corrección del cronograma quincenal importado.',
        tipoCambio: 'CORRECCION',
      };
      await editarPlanAdministrativo(
        prisma,
        credito.id,
        cambios,
        actor,
        calcular,{ confirmar: confirmacion, ledger: undefined, generarNumero: undefined });

      const despues = await prisma.prestamo.findUniqueOrThrow({
        where: { id: credito.id },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });
      // Importes y abonos intactos; solo cambiaron vencimientos/estados.
      expect(Number(despues.monto)).toBe(420000);
      expect(Number(despues.saldoPendiente)).toBe(260000);
      expect(Number(despues.totalPagado)).toBe(160000);
      expect(despues.cuotas.map((c) => Number(c.monto))).toEqual([
        105000, 105000, 105000, 105000,
      ]);
      expect(despues.cuotas.map((c) => Number(c.montoPagado))).toEqual([
        105000, 55000, 0, 0,
      ]);
      // 14 días entre cuotas desde el primer cobro confirmado.
      const dias = despues.cuotas.slice(1).map((c, i) => {
        const actual = new Date(c.fechaVencimiento).toISOString().slice(0, 10);
        const previa = new Date(
          despues.cuotas[i].fechaVencimiento,
        ).toISOString().slice(0, 10);
        return (
          (Date.parse(actual) - Date.parse(previa)) / 86_400_000
        );
      });
      expect(dias).toEqual([14, 14, 14]);
      // Cuota pagada conserva su estado; el resto se recalculó.
      expect(despues.cuotas[0].estado).toBe('PAGADA');
      expect(despues.cuotas[1].estado).toBe('PARCIAL');
      // El pago real sigue aplicado a la misma cuota.
      const detalle = await prisma.detallePago.findFirst({
        where: { cuotaId: despues.cuotas[1].id },
      });
      expect(detalle).not.toBeNull();
      expect(Number(detalle!.monto)).toBe(30000);
      // Auditoría con la acción dedicada.
      const auditoria = await prisma.registroAuditoria.findFirst({
        where: { entidadId: credito.id, accion: 'CORREGIR_CALENDARIO_HISTORICO' },
      });
      expect(auditoria).not.toBeNull();
      expect(despues.version).toBe(credito.version + 1);
    });

    it('rechaza cambios financieros combinados con el calendario', async () => {
      const clave = randomUUID().slice(0, 12);
      const { usuario, credito } = await crearCreditoHistorico(clave);
      await expect(
        editarPlanAdministrativo(
          prisma,
          credito.id,
          {
            version: credito.version,
            soloCalendario: true,
            fechaPrimerCobro: '2025-04-15',
            monto: 999999,
          },
          { id: usuario.id, rol: RolUsuario.ADMIN },
          calcular,
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('también permite regenerar calendario en créditos recientes sin carga histórica', async () => {
      const clave = randomUUID().slice(0, 12);
      const { usuario, credito } = await crearCreditoHistorico(clave);
      await prisma.prestamo.update({
        where: { id: credito.id },
        data: { cargaHistoricaEn: null },
      });
      const res = await editarPlanAdministrativo(
        prisma,
        credito.id,
        {
          version: credito.version,
          soloCalendario: true,
          fechaPrimerCobro: '2025-04-15',
        },
        { id: usuario.id, rol: RolUsuario.ADMIN },
        calcular,
      );
      expect(res.huella).toBeTruthy();
    });

    it('acepta créditos con prórrogas y las corre el mismo delta del vencimiento', async () => {
      const clave = randomUUID().slice(0, 12);
      const { usuario, credito } = await crearCreditoHistorico(clave, true);
      const actor = { id: usuario.id, rol: RolUsuario.ADMIN };
      const cambios: EditarPlanAdministrativoDto = {
        version: credito.version,
        soloCalendario: true,
        fechaPrimerCobro: '2025-04-15',
      };
      const simulacion = await editarPlanAdministrativo(
        prisma,
        credito.id,
        cambios,
        actor,
        calcular,
      );
      const confirmacion: ConfirmarPlanAdministrativoDto = {
        ...cambios,
        huella: simulacion.huella!,
        motivo: 'Corrección del cronograma con prórroga vigente.',
        tipoCambio: 'CORRECCION',
      };
      await editarPlanAdministrativo(
        prisma,
        credito.id,
        cambios,
        actor,
        calcular,{ confirmar: confirmacion, ledger: undefined, generarNumero: undefined });

      const despues = await prisma.prestamo.findUniqueOrThrow({
        where: { id: credito.id },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });
      const prorrogada = despues.cuotas[3];
      // La prórroga conserva su corrimiento: vencimiento 15→13 días menos
      // respecto al cronograma viejo, la fecha efectiva se mueve igual.
      const delta =
        new Date(prorrogada.fechaVencimiento).getTime() -
        new Date('2025-05-30T15:00:00.000Z').getTime();
      expect(delta).toBeLessThan(0);
      expect(
        new Date(prorrogada.fechaVencimientoProrroga!).getTime() -
          new Date('2026-01-10T15:00:00.000Z').getTime(),
      ).toBe(delta);
      // El resto del dinero quedó intacto.
      expect(Number(despues.saldoPendiente)).toBe(260000);
      expect(Number(prorrogada.monto)).toBe(105000);
    });

    it('rechaza cambiar el número de cuotas', async () => {
      const clave = randomUUID().slice(0, 12);
      const { usuario, credito } = await crearCreditoHistorico(clave);
      await expect(
        editarPlanAdministrativo(
          prisma,
          credito.id,
          {
            version: credito.version,
            soloCalendario: true,
            fechaPrimerCobro: '2025-04-15',
            cantidadCuotas: 6,
          },
          { id: usuario.id, rol: RolUsuario.ADMIN },
          calcular,
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('la confirmación exige la huella de la simulación', async () => {
      const clave = randomUUID().slice(0, 12);
      const { usuario, credito } = await crearCreditoHistorico(clave);
      const cambios: EditarPlanAdministrativoDto = {
        version: credito.version,
        soloCalendario: true,
        fechaPrimerCobro: '2025-04-15',
      };
      const actor = { id: usuario.id, rol: RolUsuario.ADMIN };
      const simulacion = await editarPlanAdministrativo(
        prisma,
        credito.id,
        cambios,
        actor,
        calcular,
      );
      await expect(
        editarPlanAdministrativo(
          prisma,
          credito.id,
          cambios,
          actor,
          calcular,{ confirmar: {
            ...cambios,
            huella: '0'.repeat(64),
            motivo: 'Intento con huella inválida.',
            tipoCambio: 'CORRECCION',
          }, ledger: undefined, generarNumero: undefined }),
      ).rejects.toMatchObject({ status: 409 });
      expect(simulacion.huella).toBeTruthy();
    });
  });
