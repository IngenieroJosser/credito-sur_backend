import { randomUUID } from 'node:crypto';
import { RolUsuario } from '@prisma/client';
import { LedgerService } from '../accounting/ledger.service';
import { AccountingService } from '../accounting/accounting.service';
import { dependenciaSinUsar } from '../common/testing/dobles';
import { MoraService } from '../loans/mora.service';
import { describeConBaseAislada } from '../common/testing/base-aislada';
import { PaymentsService } from './payments.service';
import { reversarCargoProrroga } from '../loans/reversar-cargo-prorroga';

describeConBaseAislada(
  'Reversión no destructiva en PostgreSQL aislado',
  'reversión de pagos',
  (db) => {

    it.each([0, 5000])(
      'revierte el cargo impagado con %i de mora anterior cobrada, sin mover la fecha',
      async (moraAnterior) => {
        const clave = randomUUID().slice(0, 8);
        const usuario = await db.usuario.create({
          data: {
            correo: `cargo-${clave}@example.invalid`,
            nombres: 'Admin',
            apellidos: 'Prueba',
            rol: RolUsuario.ADMIN,
            hashContrasena: 'sin-acceso',
          },
        });
        const cliente = await db.cliente.create({
          data: {
            creadoPorId: usuario.id,
            codigo: clave,
            dni: clave,
            nombres: 'Cliente',
            apellidos: 'Prueba',
            telefono: '3000000000',
          },
        });
        const original = new Date('2025-05-16T17:00:00Z');
        const pactada = new Date('2090-05-16T17:00:00Z');
        const prestamo = await db.prestamo.create({
          data: {
            numeroPrestamo: `CG-${clave}`,
            clienteId: cliente.id,
            creadoPorId: usuario.id,
            tipoPrestamo: 'EFECTIVO',
            monto: 90000,
            saldoPendiente: 105000,
            tasaInteres: 0,
            tasaInteresMora: 0,
            plazoMeses: 1,
            frecuenciaPago: 'SEMANAL',
            cantidadCuotas: 1,
            estado: 'ACTIVO',
            estadoAprobacion: 'APROBADO',
            fechaInicio: original,
            fechaFin: pactada,
            cuotas: {
              create: {
                numeroCuota: 1,
                fechaVencimiento: original,
                fechaVencimientoProrroga: pactada,
                estado: 'PRORROGADA',
                monto: 105000 + moraAnterior,
                montoCapital: 90000,
                montoInteres: 0,
                montoInteresMora: 15000 + moraAnterior,
              },
            },
          },
          include: { cuotas: true },
        });
        try {
          const extension = await db.extensionPago.create({
            data: {
              prestamoId: prestamo.id,
              fechaVencimientoOriginal: original,
              nuevaFechaVencimiento: pactada,
              aprobadoPorId: usuario.id,
            },
          });
          const cuota = prestamo.cuotas[0];
          await db.cuota.update({
            where: { id: cuota.id },
            data: { extensionId: extension.id },
          });
          await db.registroAuditoria.create({
            data: {
              usuarioId: usuario.id,
              entidad: 'Prestamo',
              entidadId: prestamo.id,
              accion: 'APROBAR_PRORROGA',
              cambios: {
                extensionId: extension.id,
                cuotaDelCargoId: cuota.id,
                montoInteres: 15000,
                moraAntes: String(moraAnterior),
              },
            },
          });
          if (moraAnterior > 0) {
            await db.pago.create({
              data: {
                numeroPago: `MA-${clave}`,
                clienteId: cliente.id,
                cobradorId: usuario.id,
                prestamoId: prestamo.id,
                metodoPago: 'EFECTIVO',
                montoTotal: moraAnterior,
                detalles: {
                  create: {
                    cuotaId: cuota.id,
                    monto: moraAnterior,
                    montoInteresMora: moraAnterior,
                    montoCapital: 0,
                    montoInteres: 0,
                  },
                },
              },
            });
          }
          const pago = await db.pago.create({
            data: {
              numeroPago: `MC-${clave}`,
              clienteId: cliente.id,
              cobradorId: usuario.id,
              prestamoId: prestamo.id,
              metodoPago: 'EFECTIVO',
              montoTotal: 1000,
              detalles: {
                create: {
                  cuotaId: cuota.id,
                  monto: 1000,
                  montoInteresMora: 1000,
                  montoCapital: 0,
                  montoInteres: 0,
                },
              },
            },
          });
          await db.cuota.update({
            where: { id: cuota.id },
            data: { montoPagado: 1000 + moraAnterior, estado: 'PARCIAL' },
          });
          const actor = { id: usuario.id, rol: usuario.rol };
          const revertir = () =>
            reversarCargoProrroga(
              db,
              prestamo.id,
              extension.id,
              actor,
              'Cargo generado por error',
            );
          await expect(revertir()).rejects.toThrow(/cobr[oó]|cobrado/);
          expect(
            Number(
              (await db.cuota.findUniqueOrThrow({ where: { id: cuota.id } }))
                .monto,
            ),
          ).toBe(105000 + moraAnterior);

          // El recaudo ya se revirtió; queda su detalle original para auditoría.
          await db.reversionPago.create({
            data: {
              pagoId: pago.id,
              creadoPorId: usuario.id,
              motivo: 'Reintegro',
              monto: 1000,
              saldoRestaurado: 105000,
              cuotasAfectadas: 1,
            },
          });
          await db.cuota.update({
            where: { id: cuota.id },
            data: { montoPagado: moraAnterior, estado: 'PRORROGADA' },
          });
          const resultados = await Promise.all([revertir(), revertir()]);
          expect(resultados[0]).toEqual(resultados[1]);
          expect(resultados[0]).toMatchObject({
            montoReversado: 15000,
            saldoPendiente: 90000,
          });
          const restaurada = await db.cuota.findUniqueOrThrow({
            where: { id: cuota.id },
          });
          expect(restaurada).toMatchObject({
            fechaVencimientoProrroga: pactada,
            extensionId: extension.id,
            estado: 'PRORROGADA',
          });
          expect(Number(restaurada.montoInteresMora)).toBe(moraAnterior);
          expect(Number(restaurada.monto)).toBe(90000 + moraAnterior);
          expect(
            Number(
              (
                await db.prestamo.findUniqueOrThrow({
                  where: { id: prestamo.id },
                })
              ).saldoPendiente,
            ),
          ).toBe(90000);
          expect(
            await db.journalEntry.count({
              where: { referenceId: prestamo.id },
            }),
          ).toBe(0);
          expect(
            await db.registroAuditoria.count({
              where: {
                entidadId: prestamo.id,
                accion: 'REVERSAR_CARGO_PRORROGA',
              },
            }),
          ).toBe(1);
        } finally {
          const porCredito = { prestamoId: prestamo.id };
          await db.$transaction([
            db.reversionPago.deleteMany({ where: { pago: porCredito } }),
            db.detallePago.deleteMany({ where: { pago: porCredito } }),
            db.pago.deleteMany({ where: porCredito }),
            db.registroAuditoria.deleteMany({
              where: { entidadId: prestamo.id, usuarioId: usuario.id },
            }),
            db.cuota.deleteMany({ where: porCredito }),
            db.extensionPago.deleteMany({ where: porCredito }),
            db.prestamo.delete({ where: { id: prestamo.id } }),
            db.cliente.delete({ where: { id: cliente.id } }),
            db.usuario.delete({ where: { id: usuario.id } }),
          ]);
        }
      },
    );

    it.each([
      { saldoCaja: 150000, rol: RolUsuario.ADMIN, modo: 'ordinario' },
      {
        saldoCaja: 1000,
        rol: RolUsuario.SUPER_ADMINISTRADOR,
        modo: 'ordinario',
      },
      { saldoCaja: 150000, rol: RolUsuario.SUPER_ADMINISTRADOR, modo: 'abono' },
      { saldoCaja: 150000, rol: RolUsuario.ADMIN, modo: 'sin-evidencia' },
      { saldoCaja: 150000, rol: RolUsuario.ADMIN, modo: 'cuota-cambiada' },
    ])(
      'protege saldo, caja, mora y soportes ($modo, $saldoCaja, $rol)',
      async ({ saldoCaja, rol, modo }) => {
        const clave = randomUUID().slice(0, 8);
        const fechaPago = new Date('2025-05-09T17:00:00.000Z');
        const fechaVisita = '2025-05-09';
        const esAbono = modo !== 'ordinario';
        const interesOriginal = esAbono ? 10000 : 0;
        const vence = esAbono
          ? new Date('2025-05-16T17:00:00.000Z')
          : fechaPago;
        const usuario = await db.usuario.create({
          data: {
            correo: `rv-${clave}@example.invalid`,
            nombres: 'Admin',
            apellidos: 'Prueba',
            rol,
            hashContrasena: 'sin-acceso',
          },
        });
        const servicio = new PaymentsService(
          db,
          dependenciaSinUsar(),
          dependenciaSinUsar(),
          dependenciaSinUsar(),
          dependenciaSinUsar(),
          new LedgerService(db),
          new MoraService(
            db,
            dependenciaSinUsar(),
            dependenciaSinUsar(),
            dependenciaSinUsar(),
            dependenciaSinUsar(),
          ),
          new AccountingService(
            db,
            dependenciaSinUsar(),
            dependenciaSinUsar(),
            new LedgerService(db),
          ),
        );
        const actor = { id: usuario.id, rol: usuario.rol };
        try {
          const cliente = await db.cliente.create({
            data: {
              creadoPorId: usuario.id,
              codigo: clave,
              dni: clave,
              nombres: 'Cliente',
              apellidos: 'Prueba',
              telefono: '3000000000',
            },
          });
          const ruta = await db.ruta.create({
            data: {
              cobradorId: usuario.id,
              codigo: `RV-${clave}`,
              nombre: 'Ruta prueba',
              zona: 'Prueba',
            },
          });
          const caja = await db.caja.create({
            data: {
              codigo: `RV-${clave}`,
              nombre: 'Caja receptora de prueba',
              tipo: 'PRINCIPAL',
              responsableId: usuario.id,
              saldoActual: saldoCaja,
            },
          });
          const prestamo = await db.prestamo.create({
            data: {
              numeroPrestamo: `RV-${clave}`,
              clienteId: cliente.id,
              rutaId: ruta.id,
              creadoPorId: usuario.id,
              tipoPrestamo: 'EFECTIVO',
              monto: 90000,
              saldoPendiente: 0,
              totalPagado: 90000,
              capitalPagado: 90000,
              tasaInteres: 0,
              tasaInteresMora: 0,
              plazoMeses: 1,
              frecuenciaPago: 'SEMANAL',
              cantidadCuotas: 1,
              interesTotal: interesOriginal,
              interesCondonado: interesOriginal,
              estado: 'PAGADO',
              estadoAprobacion: 'APROBADO',
              fechaInicio: new Date('2025-05-01T05:00:00Z'),
              fechaFin: vence,
              cuotas: {
                create: {
                  numeroCuota: 1,
                  fechaVencimiento: vence,
                  fechaPago,
                  estado: 'PAGADA',
                  monto: 90000,
                  montoCapital: 90000,
                  montoInteres: 0,
                  montoPagado: 90000,
                },
              },
            },
            include: { cuotas: true },
          });
          const cuota = prestamo.cuotas[0];
          /*
           * El fixture representa un abono HISTÓRICO: el cliente abonó 90.000
           * sobre una cuota de 100.000 (90.000 de capital + 10.000 de interés)
           * y el interés no corrido se condonó. Antes esa aplicación salía de
           * `aplicarCobro`; hoy el abono ya no condona interés y deja el
           * detalle con `interesCondonado: 0`, así que el detalle se arma
           * explícito para reproducir lo que quedó guardado entonces: capital
           * 90.000, interés 0, condonado 10.000 y la foto de la cuota
           * resultante. `sin-evidencia` omite el condonado a propósito
           * (detalle viejo sin conciliar).
           */
          const detalles = esAbono
            ? [
                {
                  cuotaId: cuota.id,
                  monto: 90000,
                  montoCapital: 90000,
                  montoInteres: 0,
                  montoInteresMora: 0,
                  montoCuotaResultante: 90000,
                  pagadoCuotaResultante: 90000,
                  interesCuotaResultante: 0,
                  ...(modo !== 'sin-evidencia' && {
                    interesCondonado: interesOriginal,
                  }),
                },
              ]
            : [
                {
                  cuotaId: cuota.id,
                  monto: 90000,
                  montoCapital: 90000,
                  montoInteres: 0,
                  montoInteresMora: 0,
                },
              ];
          if (modo === 'cuota-cambiada') {
            await db.cuota.update({
              where: { id: cuota.id },
              data: { monto: 92000, montoInteres: 2000 },
            });
          }
          const pago = await db.pago.create({
            data: {
              numeroPago: `RV-${clave}`,
              idempotencyKey: `rv-${clave}`,
              clienteId: cliente.id,
              rutaId: ruta.id,
              prestamoId: prestamo.id,
              cobradorId: usuario.id,
              fechaPago,
              metodoPago: 'EFECTIVO',
              tipoRegistro: esAbono ? 'ABONO' : 'PAGO',
              montoTotal: 90000,
              detalles: { create: detalles },
              recibo: {
                create: {
                  numeroRecibo: `REC-${clave}`,
                  contenido: { prueba: true },
                },
              },
              archivos: {
                create: {
                  subidoPorId: usuario.id,
                  tipoContenido: 'OTRO_DOCUMENTO',
                  tipoArchivo: 'application/pdf',
                  formato: 'pdf',
                  nombreOriginal: 'recibo-prueba.pdf',
                  nombreAlmacenamiento: 'sin-archivo',
                  ruta: '/pruebas/sin-archivo.pdf',
                },
              },
            },
            include: { detalles: true, recibo: true, archivos: true },
          });
          await db.registroVisita.create({
            data: {
              rutaId: ruta.id,
              clienteId: cliente.id,
              prestamoId: prestamo.id,
              cobradorId: usuario.id,
              fechaVisita,
              estadoVisita: 'pagado',
              notas: 'Gestión operativa completada por registro de pago.',
            },
          });
          const origen = await db.transaccion.create({
            data: {
              numeroTransaccion: `TRX-${clave}`,
              cajaId: caja.id,
              creadoPorId: usuario.id,
              tipo: 'INGRESO',
              monto: 90000,
              descripcion: 'Cobro sintético',
              tipoReferencia: 'PAGO',
              referenciaId: pago.numeroPago,
            },
          });
          const asiento = await db.journalEntry.create({
            data: {
              referenceType: 'PAGO',
              referenceId: pago.id,
              createdBy: usuario.id,
              lines: {
                create: [
                  {
                    accountCode: '1.1.1',
                    cajaId: caja.id,
                    debitAmount: 90000,
                    cajaDelta: 90000,
                  },
                  { accountCode: '1.3.1', creditAmount: 90000 },
                ],
              },
            },
          });
          const pedido = {
            actor,
            pagoId: pago.id,
            confirmPagoId: pago.id,
            motivo: 'Duplicado acreditado en prueba.',
          };
          if (modo === 'sin-evidencia' || modo === 'cuota-cambiada') {
            await expect(
              servicio.revertPaymentForRepair(pedido),
            ).rejects.toThrow(
              modo === 'sin-evidencia'
                ? /puede incluir interés condonado/
                : /cuota cambió después del abono/,
            );
            expect(
              await db.reversionPago.count({ where: { pagoId: pago.id } }),
            ).toBe(0);
            expect(
              Number(
                (await db.caja.findUniqueOrThrow({ where: { id: caja.id } }))
                  .saldoActual,
              ),
            ).toBe(saldoCaja);
            expect(
              Number(
                (
                  await db.prestamo.findUniqueOrThrow({
                    where: { id: prestamo.id },
                  })
                ).interesCondonado,
              ),
            ).toBe(interesOriginal);
            return;
          }
          if (saldoCaja < Number(pago.montoTotal)) {
            await expect(
              servicio.revertPaymentForRepair(pedido),
            ).rejects.toThrow(/No hay suficiente efectivo.*90\.000.*1\.000/);
            expect(
              await db.reversionPago.count({ where: { pagoId: pago.id } }),
            ).toBe(0);
            expect(
              await db.journalEntry.count({ where: { createdBy: usuario.id } }),
            ).toBe(1);
            expect(
              await db.transaccion.count({
                where: { creadoPorId: usuario.id },
              }),
            ).toBe(1);
            expect(
              await db.registroAuditoria.count({
                where: { entidadId: pago.id, accion: 'REVERSAR_PAGO' },
              }),
            ).toBe(0);
            expect(
              Number(
                (await db.caja.findUniqueOrThrow({ where: { id: caja.id } }))
                  .saldoActual,
              ),
            ).toBe(saldoCaja);
            expect(
              await db.prestamo.findUnique({
                where: { id: prestamo.id },
                include: { cuotas: true },
              }),
            ).toEqual(prestamo);
            expect(
              await servicio.findAll({ prestamoId: prestamo.id }, actor),
            ).toMatchObject({
              pagos: [{ id: pago.id }],
              paginacion: { total: 1 },
            });
            return;
          }
          const resultados = await Promise.all([
            servicio.revertPaymentForRepair(pedido),
            servicio.revertPaymentForRepair(pedido),
          ]);
          expect(resultados[0]).toEqual(resultados[1]);
          expect(resultados[0]).toMatchObject({
            montoReversado: 90000,
            saldoPrestamo: 90000 + interesOriginal,
            cuotasAfectadas: 1,
          });
          const reversion = await db.reversionPago.findUniqueOrThrow({
            where: { pagoId: pago.id },
          });
          expect(reversion).toMatchObject({
            creadoPorId: usuario.id,
            motivo: pedido.motivo,
          });
          const pagoTrasReversion = await db.pago.findUnique({
            where: { id: pago.id },
            include: { detalles: true, recibo: true, archivos: true },
          });
          // La reversión no reescribe el pago: solo le anexa el motivo al
          // seguimiento (`notas`), que es lo que se ve en el detalle del
          // cliente. Todo lo demás debe quedar idéntico.
          expect(pagoTrasReversion?.notas).toContain('Pago revertido');
          expect(
            pagoTrasReversion && {
              ...pagoTrasReversion,
              notas: pago.notas,
              busquedaNorm: pago.busquedaNorm,
              actualizadoEn: pago.actualizadoEn,
            },
          ).toEqual(pago);
          expect(
            await db.transaccion.findUnique({ where: { id: origen.id } }),
          ).toEqual(origen);
          expect(
            await db.journalEntry.findUnique({ where: { id: asiento.id } }),
          ).toEqual(asiento);
          expect(
            Number(
              (await db.caja.findUniqueOrThrow({ where: { id: caja.id } }))
                .saldoActual,
            ),
          ).toBe(60000);
          const creditoRevertido = await db.prestamo.findUniqueOrThrow({
            where: { id: prestamo.id },
            include: { cuotas: true },
          });
          expect(creditoRevertido.estado).toBe('EN_MORA');
          expect(Number(creditoRevertido.interesCondonado)).toBe(0);
          expect(Number(creditoRevertido.cuotas[0].montoInteres)).toBe(
            interesOriginal,
          );
          expect(Number(creditoRevertido.cuotas[0].monto)).toBe(
            90000 + interesOriginal,
          );
          expect(
            (await db.cliente.findUniqueOrThrow({ where: { id: cliente.id } }))
              .nivelRiesgo,
          ).toBe('ROJO');
          expect(
            await db.registroVisita.findFirst({
              where: { clienteId: cliente.id },
            }),
          ).toMatchObject({ estadoVisita: 'pendiente' });
          expect(
            await servicio.findAll({ prestamoId: prestamo.id }, actor),
          ).toMatchObject({ pagos: [], paginacion: { total: 0 } });
          expect(
            await servicio.findAll(
              { prestamoId: prestamo.id, soloRevertidos: true },
              actor,
            ),
          ).toMatchObject({
            pagos: [{ id: pago.id, reversion: { motivo: pedido.motivo } }],
            paginacion: { total: 1 },
          });
          await expect(
            servicio.findAll(
              { soloRevertidos: true },
              { ...actor, rol: RolUsuario.COBRADOR },
            ),
          ).rejects.toMatchObject({ status: 403 });
          expect(
            await db.cuota.findMany({
              where: { prestamoId: prestamo.id },
              include: {
                detallesPago: { where: { pago: { reversion: null } } },
              },
            }),
          ).toMatchObject([{ detallesPago: [], estado: 'VENCIDA' }]);
          expect(await servicio.findOne(pago.id, actor)).toMatchObject({
            id: pago.id,
            reversion: { revertidoEn: expect.any(Date) },
          });
          const reversa = await db.journalEntry.findUniqueOrThrow({
            where: { id: reversion.asientoReversaId! },
            include: { lines: true },
          });
          expect(
            Number(reversa.lines.find((l) => l.cajaId === caja.id)?.cajaDelta),
          ).toBe(-90000);
          expect(
            reversa.lines.map((l) => [
              l.accountCode,
              Number(l.debitAmount),
              Number(l.creditAmount),
            ]),
          ).toEqual(
            expect.arrayContaining([
              ['1.1.1', 0, 90000],
              ['1.3.1', 90000, 0],
            ]),
          );
          expect(
            await db.registroAuditoria.count({
              where: { entidadId: pago.id, accion: 'REVERSAR_PAGO' },
            }),
          ).toBe(1);
        } finally {
          const prestamos = { creadoPorId: usuario.id };
          await db.$transaction([
            db.reversionPago.deleteMany({ where: { creadoPorId: usuario.id } }),
            db.journalLine.deleteMany({
              where: { journalEntry: { createdBy: usuario.id } },
            }),
            db.journalEntry.deleteMany({ where: { createdBy: usuario.id } }),
            db.transaccion.deleteMany({ where: { creadoPorId: usuario.id } }),
            db.registroAuditoria.deleteMany({
              where: { usuarioId: usuario.id },
            }),
            db.registroVisita.deleteMany({ where: { cobradorId: usuario.id } }),
            db.multimedia.deleteMany({ where: { subidoPorId: usuario.id } }),
            db.recibo.deleteMany({ where: { pago: { prestamo: prestamos } } }),
            db.detallePago.deleteMany({
              where: { pago: { prestamo: prestamos } },
            }),
            db.pago.deleteMany({ where: { prestamo: prestamos } }),
            db.cuota.deleteMany({ where: { prestamo: prestamos } }),
            db.prestamo.deleteMany({ where: prestamos }),
            db.cliente.deleteMany({ where: { creadoPorId: usuario.id } }),
            db.caja.deleteMany({ where: { responsableId: usuario.id } }),
            db.ruta.deleteMany({ where: { cobradorId: usuario.id } }),
            db.usuario.delete({ where: { id: usuario.id } }),
          ]);
        }
      },
    );
  });
