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

export const CUENTAS_CONTABLES: readonly CuentaDelCatalogo[] = [
  // 1. ACTIVOS
  {
    code: '1',
    name: 'ACTIVOS',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Cuentas de activo general',
  },
  {
    code: '1.1',
    name: 'Caja Principal',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Dinero en oficina y bancos',
  },
  {
    code: '1.1.1',
    name: 'Caja Oficina Central',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Efectivo físico en oficina',
  },
  {
    code: '1.1.2',
    name: 'Cuentas Bancarias',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Dinero en bancos (Nequi, Bancolombia, etc.)',
  },
  {
    code: '1.2',
    name: 'Cajas de Ruta',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Efectivo en poder de cobradores',
  },
  {
    code: '1.2.1',
    name: 'Caja Ruta General',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Cuenta control para billeteras de cobradores',
  },
  {
    code: '1.2.1.E',
    name: 'Caja Ruta — Efectivo',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Recaudo en efectivo por cobrador',
  },
  {
    code: '1.2.1.T',
    name: 'Caja Ruta — Transferencia',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Recaudo por Nequi/Bancolombia pendiente de conciliación',
  },
  {
    code: '1.3',
    name: 'Cartera de Préstamos',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Derechos de cobro sobre clientes',
  },
  {
    code: '1.3.1',
    name: 'Cartera Vigente',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Préstamos en estado activo',
  },
  {
    code: '1.3.2',
    name: 'Cartera en Mora',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Préstamos con cuotas vencidas',
  },
  {
    code: '1.4',
    name: 'Cuentas Cobrar Cobradores',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Deudas de empleados por descuadres o adelantos',
  },
  {
    code: '1.4.1',
    name: 'Deuda Cobrador General',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Subcuenta de control de deudas',
  },
  {
    code: '1.5',
    name: 'Inventario de Artículos',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Costo de artículos disponibles para venta',
  },
  {
    code: '1.6',
    name: 'Gastos por Legalizar',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Cuenta puente para gastos de ruta pendientes de revisión',
  },
  {
    code: '1.6.1',
    name: 'Gastos por Legalizar',
    type: 'ACTIVO',
    nature: 'DEBITORA',
    description: 'Gastos de ruta pendientes de aprobación',
  },
  // 2. PATRIMONIO / PASIVO
  {
    code: '2',
    name: 'PATRIMONIO Y PASIVOS',
    type: 'PATRIMONIO',
    nature: 'ACREEDORA',
    description: 'Obligaciones y capital',
  },
  {
    code: '2.1',
    name: 'Capital del Propietario',
    type: 'PATRIMONIO',
    nature: 'ACREEDORA',
    description: 'Inversión inicial del dueño',
  },
  {
    code: '2.2',
    name: 'Utilidades Retenidas',
    type: 'PATRIMONIO',
    nature: 'ACREEDORA',
    description: 'Ganancias de ejercicios anteriores',
  },
  {
    code: '2.3',
    name: 'Utilidad del Periodo',
    type: 'PATRIMONIO',
    nature: 'ACREEDORA',
    description: 'Ganancia neta calculada',
  },
  {
    code: '2.4',
    name: 'Ajustes Pendientes',
    type: 'PASIVO',
    nature: 'ACREEDORA',
    description:
      'Sobrantes de arqueo por identificar y saldos a favor de clientes',
  },
  // 3. INGRESOS
  {
    code: '3',
    name: 'INGRESOS',
    type: 'INGRESOS',
    nature: 'ACREEDORA',
    description: 'Aumentos en el patrimonio por actividad',
  },
  {
    code: '3.1',
    name: 'Ingresos por Intereses',
    type: 'INGRESOS',
    nature: 'ACREEDORA',
    description: 'Interés corriente de préstamos',
  },
  {
    code: '3.2',
    name: 'Ingresos por Mora',
    type: 'INGRESOS',
    nature: 'ACREEDORA',
    description: 'Interés por mora y penalidades',
  },
  {
    code: '3.3',
    name: 'Otros Ingresos Oper.',
    type: 'INGRESOS',
    nature: 'ACREEDORA',
    description: 'Margen de artículos u otros conceptos',
  },
  {
    code: '3.4',
    name: 'Ingresos por Artículos',
    type: 'INGRESOS',
    nature: 'ACREEDORA',
    description: 'Precio de venta de artículos financiados o de contado',
  },
  // 4. GASTOS
  {
    code: '4',
    name: 'GASTOS',
    type: 'GASTOS',
    nature: 'DEBITORA',
    description: 'Disminuciones en el patrimonio por operación',
  },
  {
    code: '4.1',
    name: 'Gastos de Ruta',
    type: 'GASTOS',
    nature: 'DEBITORA',
    description: 'Gasolina, papelería, viáticos',
  },
  {
    code: '4.2',
    name: 'Gastos Administrativos',
    type: 'GASTOS',
    nature: 'DEBITORA',
    description: 'Nómina, servicios, arriendos',
  },
  {
    code: '4.3',
    name: 'Pérdidas Incobrables',
    type: 'GASTOS',
    nature: 'DEBITORA',
    description: 'Condonaciones o préstamos perdidos',
  },
  // 5. COSTOS
  {
    code: '5',
    name: 'COSTOS',
    type: 'COSTOS',
    nature: 'DEBITORA',
    description: 'Costos directos asociados a ventas',
  },
  {
    code: '5.1',
    name: 'Costo de Artículos Vendidos',
    type: 'COSTOS',
    nature: 'DEBITORA',
    description: 'Costo de inventario entregado en créditos de artículo',
  },
] as const;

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
  for (const cuenta of CUENTAS_CONTABLES) {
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
    await prisma.account.upsert({
      where: { code: cuenta.code },
      update: datos,
      create: { code: cuenta.code, ...datos },
    });
  }
  return CUENTAS_CONTABLES.length;
}
