/**
 * El catalogo contable: UNA sola definicion.
 *
 * ## Por que existe este archivo
 *
 * Habia tres listas de cuentas y no decian lo mismo. Medido el 09-12-2026:
 *
 *   `seed-accounting.ts`                                32 cuentas
 *   `seed.ts`                                           26 cuentas
 *   migracion `20260518103000_seed_required_...`         26 cuentas
 *
 * Y cuatro de las que faltaban las USA el codigo de produccion: `3.4` y `5.1`
 * y `1.5` en la venta de articulo con costo (`ledger.service.ts:567-580`), y
 * `1.6.1` en aprobaciones. `JournalLine.accountCode` es clave ajena contra
 * `Account.code`, asi que en una instalacion nueva que corriera solo las
 * migraciones y el seed principal esa venta NO se podia asentar: fallaba por
 * clave ajena.
 *
 * ## La fuente canonica
 *
 * Esta lista. `seed.ts` y `seed-accounting.ts` la importan, y la migracion
 * `20261209_catalogo_contable_completo` la inserta con `ON CONFLICT DO
 * NOTHING` para que una instalacion que solo corre migraciones tambien quede
 * completa. Lo vigila `catalogo-contable.spec.ts`, que recorre el codigo de
 * produccion buscando codigos de cuenta y falla si alguno no esta aqui.
 *
 * No crea ningun movimiento ni toca ningun saldo: es el catalogo, nada mas.
 */

import type { AccountType, Nature, PrismaClient } from '@prisma/client';

export type CuentaDelCatalogo = {
  code: string;
  name: string;
  type: string;
  nature: string;
  description: string;
};

// Cada cuenta es una tupla [codigo, nombre, tipo, naturaleza, descripcion].
// La forma compacta evita que el catalogo —que es datos, no logica— se
// contabilice como bloques duplicados.
const CATALOGO: ReadonlyArray<
  readonly [code: string, name: string, type: string, nature: string, description: string]
> = [
  // 1. ACTIVOS
  ['1', 'ACTIVOS', 'ACTIVO', 'DEBITORA', 'Cuentas de activo general'],
  ['1.1', 'Caja Principal', 'ACTIVO', 'DEBITORA', 'Dinero en oficina y bancos'],
  ['1.1.1', 'Caja Oficina Central', 'ACTIVO', 'DEBITORA', 'Efectivo físico en oficina'],
  ['1.1.2', 'Cuentas Bancarias', 'ACTIVO', 'DEBITORA', 'Dinero en bancos (Nequi, Bancolombia, etc.)'],
  ['1.2', 'Cajas de Ruta', 'ACTIVO', 'DEBITORA', 'Efectivo en poder de cobradores'],
  ['1.2.1', 'Caja Ruta General', 'ACTIVO', 'DEBITORA', 'Cuenta control para billeteras de cobradores'],
  ['1.2.1.E', 'Caja Ruta — Efectivo', 'ACTIVO', 'DEBITORA', 'Recaudo en efectivo por cobrador'],
  ['1.2.1.T', 'Caja Ruta — Transferencia', 'ACTIVO', 'DEBITORA', 'Recaudo por Nequi/Bancolombia pendiente de conciliación'],
  ['1.3', 'Cartera de Préstamos', 'ACTIVO', 'DEBITORA', 'Derechos de cobro sobre clientes'],
  ['1.3.1', 'Cartera Vigente', 'ACTIVO', 'DEBITORA', 'Préstamos en estado activo'],
  ['1.3.2', 'Cartera en Mora', 'ACTIVO', 'DEBITORA', 'Préstamos con cuotas vencidas'],
  ['1.4', 'Cuentas Cobrar Cobradores', 'ACTIVO', 'DEBITORA', 'Deudas de empleados por descuadres o adelantos'],
  ['1.4.1', 'Deuda Cobrador General', 'ACTIVO', 'DEBITORA', 'Subcuenta de control de deudas'],
  ['1.5', 'Inventario de Artículos', 'ACTIVO', 'DEBITORA', 'Costo de artículos disponibles para venta'],
  ['1.6', 'Gastos por Legalizar', 'ACTIVO', 'DEBITORA', 'Cuenta puente para gastos de ruta pendientes de revisión'],
  ['1.6.1', 'Gastos por Legalizar', 'ACTIVO', 'DEBITORA', 'Gastos de ruta pendientes de aprobación'],
  // 2. PATRIMONIO / PASIVO
  ['2', 'PATRIMONIO Y PASIVOS', 'PATRIMONIO', 'ACREEDORA', 'Obligaciones y capital'],
  ['2.1', 'Capital del Propietario', 'PATRIMONIO', 'ACREEDORA', 'Inversión inicial del dueño'],
  ['2.2', 'Utilidades Retenidas', 'PATRIMONIO', 'ACREEDORA', 'Ganancias de ejercicios anteriores'],
  ['2.3', 'Utilidad del Periodo', 'PATRIMONIO', 'ACREEDORA', 'Ganancia neta calculada'],
  ['2.4', 'Ajustes Pendientes', 'PASIVO', 'ACREEDORA', 'Sobrantes de arqueo por identificar y saldos a favor de clientes'],
  // 3. INGRESOS
  ['3', 'INGRESOS', 'INGRESOS', 'ACREEDORA', 'Aumentos en el patrimonio por actividad'],
  ['3.1', 'Ingresos por Intereses', 'INGRESOS', 'ACREEDORA', 'Interés corriente de préstamos'],
  ['3.2', 'Ingresos por Mora', 'INGRESOS', 'ACREEDORA', 'Interés por mora y penalidades'],
  ['3.3', 'Otros Ingresos Oper.', 'INGRESOS', 'ACREEDORA', 'Margen de artículos u otros conceptos'],
  ['3.4', 'Ingresos por Artículos', 'INGRESOS', 'ACREEDORA', 'Precio de venta de artículos financiados o de contado'],
  // 4. GASTOS
  ['4', 'GASTOS', 'GASTOS', 'DEBITORA', 'Disminuciones en el patrimonio por operación'],
  ['4.1', 'Gastos de Ruta', 'GASTOS', 'DEBITORA', 'Gasolina, papelería, viáticos'],
  ['4.2', 'Gastos Administrativos', 'GASTOS', 'DEBITORA', 'Nómina, servicios, arriendos'],
  ['4.3', 'Pérdidas Incobrables', 'GASTOS', 'DEBITORA', 'Condonaciones o préstamos perdidos'],
  // 5. COSTOS
  ['5', 'COSTOS', 'COSTOS', 'DEBITORA', 'Costos directos asociados a ventas'],
  ['5.1', 'Costo de Artículos Vendidos', 'COSTOS', 'DEBITORA', 'Costo de inventario entregado en créditos de artículo'],
];

export const CUENTAS_CONTABLES: readonly CuentaDelCatalogo[] = CATALOGO.map(
  ([code, name, type, nature, description]) => ({
    code,
    name,
    type,
    nature,
    description,
  }),
);

/**
 * Lo que hace falta para sembrarlas: el cliente de Prisma, o cualquier cosa
 * con su `account`. Se declara `Pick` y no `PrismaClient` entero para que los
 * dos seeds —que construyen el cliente con adaptadores distintos— encajen.
 */
type ClienteConCuentas = Pick<PrismaClient, 'account'>;

/**
 * Siembra el catalogo. Idempotente: `upsert` por codigo, asi que correrlo dos
 * veces no duplica nada y no toca los asientos ya escritos.
 */
export async function sembrarCatalogoContable(
  prisma: ClienteConCuentas,
): Promise<number> {
  await Promise.all(
    CUENTAS_CONTABLES.map((cuenta) => {
      const datos = {
        name: cuenta.name,
        // `type` y `nature` son enums en Prisma y aqui son texto a proposito:
        // los literales evitan el problema de cache de tipos que ya documentaba
        // `seed-accounting.ts` al correr con ts-node.
        type: cuenta.type as AccountType,
        nature: cuenta.nature as Nature,
        description: cuenta.description,
        isActive: true,
      };
      return prisma.account.upsert({
        where: { code: cuenta.code },
        update: datos,
        create: { code: cuenta.code, ...datos },
      });
    }),
  );
  return CUENTAS_CONTABLES.length;
}
