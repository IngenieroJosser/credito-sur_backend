import { randomUUID } from 'node:crypto';
import { RolUsuario } from '@prisma/client';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { corregirArticuloHistorico } from './correccion-articulo-historico';
import { editarPlanAdministrativo } from './editar-plan-administrativo';
import { LedgerService } from '../accounting/ledger.service';

const porIndice = <T,>(i: number, ...valores: T[]): T =>
  valores[Math.min(i, valores.length - 1)];

describeConBaseAislada(
  'Corrección desde el expediente con PostgreSQL aislado',
  'corrección',
  (prisma) => {

    it.each([
      { cambiarCalendario: false, casoQuincenal: false },
      { cambiarCalendario: true, casoQuincenal: false },
      { cambiarCalendario: false, casoQuincenal: true },
    ])(
      'conserva pagos, audita y protege la versión del artículo (calendario: $cambiarCalendario; 16 quincenas: $casoQuincenal)',
      async ({ cambiarCalendario, casoQuincenal }) => {
        const clave = randomUUID().slice(0, 12);
        const fechaCarga = new Date('2025-04-14T14:00:00.000Z');
        const fechaAbono = new Date('2025-04-16T14:00:00.000Z');
        const vencimientos = casoQuincenal
          ? Array.from(
              { length: 16 },
              (_, i) => new Date(Date.UTC(2025, 4, 11 + 14 * i, 15)),
            )
          : [
              '2025-05-11',
              '2025-05-18',
              ...(cambiarCalendario ? ['2099-01-08'] : []),
            ].map((d) => new Date(d + 'T15:00:00.000Z'));
        const cuotaOriginal = casoQuincenal ? 105000 : 110000;
        const capitalOriginal = cuotaOriginal * vencimientos.length;
        const capitalPropuesto = 90000 * vencimientos.length;
        const inicialAnterior = casoQuincenal ? 240000 : 50000;
        const inicialPropuesta = casoQuincenal ? 240000 : 55000;
        const usuario = await prisma.usuario.create({
          data: {
            correo: `correccion-${clave}@example.invalid`,
            nombres: 'Admin',
            apellidos: 'Prueba',
            rol: 'ADMIN',
            hashContrasena: 'sin-acceso',
          },
        });
        try {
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
          const credito = await prisma.prestamo.create({
            data: {
              numeroPrestamo: `CORR-${clave}`,
              clienteId: titular.id,
              creadoPorId: usuario.id,
              tipoPrestamo: 'ARTICULO',
              monto: capitalOriginal,
              cuotaInicial: inicialAnterior,
              precioVentaArticulo: capitalOriginal + inicialAnterior,
              capitalPagado: 50000,
              totalPagado: 50000,
              saldoPendiente: capitalOriginal - 50000,
              interesTotal: 0,
              tasaInteres: 0,
              tasaInteresMora: 0,
              plazoMeses: casoQuincenal ? 8 : 1,
              frecuenciaPago: casoQuincenal ? 'QUINCENAL' : 'SEMANAL',
              cantidadCuotas: vencimientos.length,
              fechaInicio: fechaCarga,
              fechaPrimerCobro: vencimientos[0],
              fechaFin: vencimientos.at(-1)!,
              cargaHistoricaEn: fechaCarga,
              estado: 'EN_MORA',
              estadoAprobacion: 'APROBADO',
              cuotas: {
                create: vencimientos.map((fechaVencimiento, i) => ({
                  numeroCuota: i + 1,
                  fechaVencimiento,
                  monto: cuotaOriginal,
                  montoCapital: cuotaOriginal,
                  montoInteres: 0,
                  montoPagado: i === 0 ? 50000 : 0,
                  estado: porIndice(i, 'PARCIAL', 'VENCIDA', 'PENDIENTE'),
                })),
              },
            },
            include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
          });
          const pago = await prisma.pago.create({
            data: {
              numeroPago: `CORR-${clave}`,
              clienteId: titular.id,
              prestamoId: credito.id,
              cobradorId: usuario.id,
              montoTotal: 20000,
              metodoPago: 'EFECTIVO',
              tipoRegistro: 'ABONO',
              fechaPago: fechaAbono,
              detalles: {
                create: {
                  cuotaId: credito.cuotas[0].id,
                  monto: 20000,
                  montoCapital: 20000,
                  montoInteres: 0,
                  montoInteresMora: 0,
                },
              },
            },
            include: { detalles: true },
          });
          const actor = { id: usuario.id, rol: RolUsuario.ADMIN };
          const propuesta = {
            precio: capitalPropuesto + inicialPropuesta,
            inicial: inicialPropuesta,
            abonosPosterioresALaInicial: 40000,
            version: credito.version,
            ...(cambiarCalendario
              ? {
                  calendario: {
                    cantidadCuotas: 4,
                    frecuenciaPago: 'QUINCENAL' as const,
                    fechaSiguienteCuota: '2099-01-12',
                  },
                }
              : {}),
          };
          const motivo = 'Cotejo de valores con el soporte de prueba.';
          await expect(
            corregirArticuloHistorico(
              prisma,
              credito.id,
              { ...actor, rol: RolUsuario.COORDINADOR },
              propuesta,
            ),
          ).rejects.toMatchObject({ status: 403 });

          const revision = await corregirArticuloHistorico(
            prisma,
            credito.id,
            actor,
            propuesta,
          );
          expect(revision.plan).toMatchObject({
            antes: { saldo: capitalOriginal - 50000 },
            despues: {
              monto: capitalPropuesto,
              saldo: capitalPropuesto - 60000,
            },
            abonadoHistoricoAntes: 30000,
            abonadoHistoricoDespues: 40000,
            pagosPosterioresConservados: 20000,
          });
          expect(
            (
              await prisma.prestamo.findUniqueOrThrow({
                where: { id: credito.id },
              })
            ).version,
          ).toBe(credito.version);
          expect(
            await prisma.registroAuditoria.count({
              where: { entidadId: credito.id },
            }),
          ).toBe(0);
          await expect(
            corregirArticuloHistorico(prisma, credito.id, actor, propuesta, {
              ...propuesta,
              huella: '0'.repeat(64),
              motivo,
            }),
          ).rejects.toMatchObject({ status: 409 });
          expect(
            await prisma.registroAuditoria.count({
              where: { entidadId: credito.id },
            }),
          ).toBe(0);

          await corregirArticuloHistorico(
            prisma,
            credito.id,
            actor,
            propuesta,
            { ...propuesta, huella: revision.huella, motivo },
          );
          const actualizado = await prisma.prestamo.findUniqueOrThrow({
            where: { id: credito.id },
            include: {
              cuotas: { orderBy: { numeroCuota: 'asc' } },
              pagos: { include: { detalles: true } },
            },
          });
          expect(actualizado.version).toBe(credito.version + 1);
          expect(Number(actualizado.precioVentaArticulo)).toBe(
            capitalPropuesto + inicialPropuesta,
          );
          expect(Number(actualizado.cuotaInicial)).toBe(inicialPropuesta);
          expect(Number(actualizado.monto)).toBe(capitalPropuesto);
          expect(Number(actualizado.saldoPendiente)).toBe(
            capitalPropuesto - 60000,
          );
          expect(actualizado.estado).toBe('EN_MORA');
          expect(actualizado.pagos).toEqual([pago]);
          expect(
            actualizado.cuotas
              .slice(0, 2)
              .map((c) => [
                c.id,
                Number(c.monto),
                c.fechaVencimiento,
                Number(c.montoInteresMora),
              ]),
          ).toEqual(
            credito.cuotas
              .slice(0, 2)
              .map((c) => [c.id, 90000, c.fechaVencimiento, 0]),
          );
          if (casoQuincenal) {
            expect(
              actualizado.cuotas.map((c) => [
                Number(c.monto),
                c.fechaVencimiento,
              ]),
            ).toEqual(vencimientos.map((fecha) => [90000, fecha]));
          }
          if (cambiarCalendario) {
            expect(actualizado.cuotas[2].id).toBe(credito.cuotas[2].id);
            expect(
              actualizado.cuotas.slice(2).map((c) => Number(c.monto)),
            ).toEqual([45000, 45000]);
            expect(actualizado.frecuenciaPago).toBe('QUINCENAL');
          }
          expect(
            await prisma.registroAuditoria.findFirstOrThrow({
              where: { entidadId: credito.id },
            }),
          ).toMatchObject({
            usuarioId: usuario.id,
            accion: 'CORREGIR_ARTICULO_HISTORICO',
            valoresAnteriores: { saldo: capitalOriginal - 50000 },
            valoresNuevos: { saldo: capitalPropuesto - 60000 },
            cambios: { motivo, pagosReales: 20000 },
          });
          await expect(
            corregirArticuloHistorico(prisma, credito.id, actor, propuesta, {
              ...propuesta,
              huella: revision.huella,
              motivo,
            }),
          ).rejects.toMatchObject({ status: 409 });
          expect(
            await prisma.transaccion.count({
              where: { referenciaId: credito.id },
            }),
          ).toBe(0);
          expect(
            await prisma.journalEntry.count({
              where: { referenceId: credito.id },
            }),
          ).toBe(0);
        } finally {
          const prestamos = { creadoPorId: usuario.id };
          await prisma.$transaction([
            prisma.registroAuditoria.deleteMany({
              where: { usuarioId: usuario.id },
            }),
            prisma.detallePago.deleteMany({
              where: { pago: { prestamo: prestamos } },
            }),
            prisma.pago.deleteMany({ where: { prestamo: prestamos } }),
            prisma.cuota.deleteMany({ where: { prestamo: prestamos } }),
            prisma.prestamo.deleteMany({ where: prestamos }),
            prisma.cliente.deleteMany({ where: { creadoPorId: usuario.id } }),
            prisma.usuario.delete({ where: { id: usuario.id } }),
          ]);
        }
      },
    );

    it('ajusta el tramo futuro de un crédito en mora con pago, prórroga y desembolso sin reescribirlos', async () => {
      const clave = randomUUID().slice(0, 12);
      const dia = (d: string) => new Date(d + 'T05:00:00.000Z');
      const usuario = await prisma.usuario.create({
        data: {
          correo: `con-historial-${clave}@example.invalid`,
          nombres: 'Admin',
          apellidos: 'Prueba',
          rol: 'SUPER_ADMINISTRADOR',
          hashContrasena: 'sin-acceso',
        },
      });
      try {
        const titular = await prisma.cliente.create({
          data: {
            dni: clave,
            codigo: clave,
            nombres: 'Cliente',
            apellidos: 'Prueba',
            telefono: '3000000000',
            creadoPorId: usuario.id,
          },
        });
        const fechas = [
          '2025-06-10',
          '2025-07-10',
          '2099-01-10',
          '2099-02-10',
        ].map(dia);
        const credito = await prisma.prestamo.create({
          data: {
            numeroPrestamo: `PLAN-${clave}`,
            tipoPrestamo: 'EFECTIVO',
            clienteId: titular.id,
            creadoPorId: usuario.id,
            monto: 400000,
            interesTotal: 40000,
            totalPagado: 130000,
            capitalPagado: 120000,
            interesPagado: 10000,
            saldoPendiente: 310000,
            tasaInteres: 10,
            tasaInteresMora: 0,
            plazoMeses: 4,
            frecuenciaPago: 'MENSUAL',
            cantidadCuotas: 4,
            estado: 'EN_MORA',
            estadoAprobacion: 'APROBADO',
            fechaInicio: dia('2025-05-10'),
            fechaPrimerCobro: fechas[0],
            fechaFin: fechas[3],
            cuotas: {
              create: fechas.map((fechaVencimiento, i) => ({
                numeroCuota: i + 1,
                fechaVencimiento,
                monto: 110000,
                montoCapital: 100000,
                montoInteres: 10000,
                montoPagado: porIndice(i, 110000, 20000, 0),
                montoInteresMora: i === 1 ? 5000 : 0,
                estado: porIndice(i, 'PAGADA', 'PARCIAL', 'PENDIENTE'),
                fechaPago: i === 0 ? fechas[0] : null,
                fechaVencimientoProrroga: i === 1 ? dia('2025-07-19') : null,
              })),
            },
          },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
        const primerPago = await prisma.pago.create({
          data: {
            numeroPago: `PLAN-${clave}`,
            clienteId: titular.id,
            prestamoId: credito.id,
            cobradorId: usuario.id,
            montoTotal: 130000,
            metodoPago: 'EFECTIVO',
            fechaPago: fechas[1],
            detalles: {
              create: [
                {
                  cuotaId: credito.cuotas[0].id,
                  monto: 110000,
                  montoCapital: 100000,
                  montoInteres: 10000,
                  montoInteresMora: 0,
                },
                {
                  cuotaId: credito.cuotas[1].id,
                  monto: 20000,
                  montoCapital: 20000,
                  montoInteres: 0,
                  montoInteresMora: 0,
                },
              ],
            },
          },
          include: { detalles: { orderBy: { cuotaId: 'asc' } } },
        });
        const asiento = await prisma.journalEntry.create({
          data: {
            referenceType: 'DESEMBOLSO',
            referenceId: credito.id,
            createdBy: usuario.id,
            description: 'Desembolso de prueba',
          },
        });
        const actor = { id: usuario.id, rol: usuario.rol };
        const cambios = {
          version: credito.version,
          tasaInteres: 8.75,
          cantidadCuotas: 5,
          frecuenciaPago: 'QUINCENAL' as const,
          fechaSiguienteCuota: '2099-01-12',
          notas: 'Consta acuerdo firmado',
        };
        const calcular = () => ({
          monto: 400000,
          interesTotal: 35000,
          cantidad: 5,
          plazoInteresMeses: null,
          cuotas: [],
        });
        await expect(
          editarPlanAdministrativo(
            prisma,
            credito.id,
            { ...cambios, monto: 450000 },
            actor,
            calcular,
          ),
        ).rejects.toThrow(/ajuste contable autorizado/);
        const plan = await editarPlanAdministrativo(
          prisma,
          credito.id,
          cambios,
          actor,
          calcular,
        );
        expect(plan).toMatchObject({
          cuotasConservadas: 2,
          saldoPendiente: 305000,
        });
        expect(plan.cuotas).toHaveLength(5);
        expect(plan.cuotas[2].fechaVencimiento).toEqual(dia('2099-01-12'));
        await editarPlanAdministrativo(
          prisma,
          credito.id,
          cambios,
          actor,
          calcular,{ confirmar: {
            ...cambios,
            motivo: 'Acuerdo firmado en cartera',
            tipoCambio: 'ACUERDO',
            huella: plan.huella,
          }, ledger: undefined, generarNumero: undefined });
        const actualizado = await prisma.prestamo.findUniqueOrThrow({
          where: { id: credito.id },
          include: {
            cuotas: { orderBy: { numeroCuota: 'asc' } },
            pagos: { include: { detalles: { orderBy: { cuotaId: 'asc' } } } },
          },
        });
        expect(actualizado.cuotas.slice(0, 2)).toEqual(
          credito.cuotas.slice(0, 2),
        );
        expect(actualizado.pagos).toEqual([primerPago]);
        expect(actualizado).toMatchObject({
          estado: 'EN_MORA',
          frecuenciaPago: 'QUINCENAL',
          cantidadCuotas: 5,
          // Las notas originales se conservan y el motivo de la edición
          // queda anexado como línea de seguimiento.
          notas: expect.stringContaining(cambios.notas),
        });
        expect(actualizado.notas).toContain('Plan del crédito editado');
        expect(Number(actualizado.saldoPendiente)).toBe(305000);
        expect(
          await prisma.journalEntry.findUniqueOrThrow({
            where: { id: asiento.id },
          }),
        ).toEqual(asiento);
        expect(
          await prisma.registroAuditoria.findFirstOrThrow({
            where: { entidadId: credito.id },
          }),
        ).toMatchObject({
          accion: 'EDITAR_PLAN_ADMINISTRATIVO',
          cambios: { tipoCambio: 'ACUERDO', cuotasConservadas: 2 },
        });

        await prisma.journalLine.createMany({
          data: [
            {
              journalEntryId: asiento.id,
              accountCode: '1.3.1',
              debitAmount: 400000,
            },
            {
              journalEntryId: asiento.id,
              accountCode: '1.1.1',
              creditAmount: 400000,
            },
          ],
        });
        const ajuste = { monto: 420000, version: actualizado.version };
        const calcularAjuste = () => ({
          monto: 420000,
          interesTotal: 35000,
          cantidad: 5,
          plazoInteresMeses: null,
          cuotas: [],
        });
        const ledger = new LedgerService(prisma);
        const simulacion = await editarPlanAdministrativo(
          prisma,
          credito.id,
          ajuste,
          actor,
          calcularAjuste,{ confirmar: undefined, ledger: ledger, generarNumero: undefined });
        expect(simulacion.ajusteCartera).toEqual({
          desembolsoId: asiento.id,
          diferenciaCapital: 20000,
        });
        const confirmacion = {
          ...ajuste,
          motivo: 'Capital cotejado con el soporte original',
          tipoCambio: 'CORRECCION' as const,
          huella: simulacion.huella,
        };
        await expect(
          editarPlanAdministrativo(
            prisma,
            credito.id,
            ajuste,
            actor,
            calcularAjuste,{ confirmar: confirmacion, ledger: ledger, generarNumero: undefined }),
        ).rejects.toThrow(/Autorice el ajuste/);
        await editarPlanAdministrativo(
          prisma,
          credito.id,
          ajuste,
          actor,
          calcularAjuste,{ confirmar: { ...confirmacion, autorizaAjusteCartera: true }, ledger: ledger, generarNumero: undefined });
        const asientoAjuste = await prisma.journalEntry.findFirstOrThrow({
          where: { referenceId: credito.id, referenceType: 'AJUSTE' },
          include: { lines: true },
        });
        expect(
          asientoAjuste.lines.map((l) => [
            l.accountCode,
            Number(l.debitAmount),
            Number(l.creditAmount),
            l.cajaId,
          ]),
        ).toEqual(
          expect.arrayContaining([
            ['1.3.1', 20000, 0, null],
            ['2.3', 0, 20000, null],
          ]),
        );
        expect(
          await prisma.transaccion.count({
            where: { referenciaId: credito.id },
          }),
        ).toBe(0);
        expect(
          await prisma.pago.findUniqueOrThrow({
            where: { id: primerPago.id },
            include: { detalles: { orderBy: { cuotaId: 'asc' } } },
          }),
        ).toEqual(primerPago);
        await expect(
          editarPlanAdministrativo(
            prisma,
            credito.id,
            ajuste,
            actor,
            calcularAjuste,{ confirmar: { ...confirmacion, autorizaAjusteCartera: true }, ledger: ledger, generarNumero: undefined }),
        ).rejects.toThrow(/El crédito cambió/);
      } finally {
        const prestamos = { creadoPorId: usuario.id };
        await prisma.$transaction([
          prisma.journalLine.deleteMany({
            where: { journalEntry: { createdBy: usuario.id } },
          }),
          prisma.journalEntry.deleteMany({ where: { createdBy: usuario.id } }),
          prisma.registroAuditoria.deleteMany({
            where: { usuarioId: usuario.id },
          }),
          prisma.detallePago.deleteMany({
            where: { pago: { prestamo: prestamos } },
          }),
          prisma.pago.deleteMany({ where: { prestamo: prestamos } }),
          prisma.cuota.deleteMany({ where: { prestamo: prestamos } }),
          prisma.prestamo.deleteMany({ where: prestamos }),
          prisma.cliente.deleteMany({ where: { creadoPorId: usuario.id } }),
          prisma.usuario.delete({ where: { id: usuario.id } }),
        ]);
      }
    });

    it('liquida el crédito cuando la corrección deja la obligación cubierta, también con cambio de calendario', async () => {
      const clave = randomUUID().slice(0, 12);
      const fechaCarga = new Date('2025-04-14T14:00:00.000Z');
      const usuario = await prisma.usuario.create({
        data: {
          correo: `liquidacion-${clave}@example.invalid`,
          nombres: 'Admin',
          apellidos: 'Prueba',
          rol: 'ADMIN',
          hashContrasena: 'sin-acceso',
        },
      });
      try {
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
        const vencimientos = [
          '2025-05-11',
          '2025-05-18',
          '2099-01-11',
          '2099-01-25',
        ].map((d) => new Date(d + 'T15:00:00.000Z'));
        const credito = await prisma.prestamo.create({
          data: {
            numeroPrestamo: `LIQ-${clave}`,
            clienteId: titular.id,
            creadoPorId: usuario.id,
            tipoPrestamo: 'ARTICULO',
            monto: 400000,
            cuotaInicial: 50000,
            precioVentaArticulo: 450000,
            capitalPagado: 150000,
            totalPagado: 150000,
            saldoPendiente: 250000,
            interesTotal: 0,
            tasaInteres: 0,
            tasaInteresMora: 0,
            plazoMeses: 1,
            frecuenciaPago: 'QUINCENAL',
            cantidadCuotas: 4,
            fechaInicio: fechaCarga,
            fechaPrimerCobro: vencimientos[0],
            fechaFin: vencimientos.at(-1)!,
            cargaHistoricaEn: fechaCarga,
            estado: 'EN_MORA',
            estadoAprobacion: 'APROBADO',
            cuotas: {
              create: vencimientos.map((fechaVencimiento, i) => ({
                numeroCuota: i + 1,
                fechaVencimiento,
                monto: 100000,
                montoCapital: 100000,
                montoInteres: 0,
                montoPagado: porIndice(i, 100000, 50000, 0),
                estado: porIndice(i, 'PAGADA', 'PARCIAL', 'PENDIENTE'),
                fechaPago: i < 2 ? vencimientos[i] : null,
              })),
            },
          },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
        const actor = { id: usuario.id, rol: RolUsuario.ADMIN };
        // La nueva obligación (200000 - 50000 = 150000) queda cubierta por el
        // abonado: la propuesta liquida el crédito. Sin `permitirLiquidar` la
        // proyección de cuotas futuras la rechazaba solo cuando venía
        // calendario; sin calendario el mismo plan ya cerraba como PAGADO.
        const propuesta = {
          precio: 200000,
          inicial: 50000,
          abonosPosterioresALaInicial: 150000,
          version: credito.version,
          calendario: {
            cantidadCuotas: 4,
            frecuenciaPago: 'QUINCENAL' as const,
            fechaSiguienteCuota: '2099-02-08',
          },
        };
        const revision = await corregirArticuloHistorico(
          prisma,
          credito.id,
          actor,
          propuesta,
        );
        expect(revision.plan.despues.saldo).toBe(0);
        expect(revision.estadoNuevo).toBe('PAGADO');
        await corregirArticuloHistorico(prisma, credito.id, actor, propuesta, {
          ...propuesta,
          huella: revision.huella,
          motivo: 'Precio corregido con el soporte del artículo.',
        });
        const actualizado = await prisma.prestamo.findUniqueOrThrow({
          where: { id: credito.id },
          include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
        });
        expect(actualizado.estado).toBe('PAGADO');
        expect(Number(actualizado.saldoPendiente)).toBe(0);
        expect(Number(actualizado.monto)).toBe(150000);
        expect(
          actualizado.cuotas.map((c) => [
            Number(c.monto),
            Number(c.montoPagado),
            c.estado,
          ]),
        ).toEqual([
          [37500, 37500, 'PAGADA'],
          [37500, 37500, 'PAGADA'],
          [37500, 37500, 'PAGADA'],
          [37500, 37500, 'PAGADA'],
        ]);
      } finally {
        const prestamos = { creadoPorId: usuario.id };
        await prisma.$transaction([
          prisma.registroAuditoria.deleteMany({
            where: { usuarioId: usuario.id },
          }),
          prisma.detallePago.deleteMany({
            where: { pago: { prestamo: prestamos } },
          }),
          prisma.pago.deleteMany({ where: { prestamo: prestamos } }),
          prisma.cuota.deleteMany({ where: { prestamo: prestamos } }),
          prisma.prestamo.deleteMany({ where: prestamos }),
          prisma.cliente.deleteMany({ where: { creadoPorId: usuario.id } }),
          prisma.usuario.delete({ where: { id: usuario.id } }),
        ]);
      }
    });
  });
