-- Las seis cuentas que el catalogo necesitaba y ninguna migracion insertaba.
--
-- Medido el 09-12-2026: habia tres listas de cuentas (seed-accounting.ts con
-- 32, seed.ts con 26 y la migracion 20260518103000 con 26). Cuatro de las que
-- faltaban las usa el codigo de produccion: 3.4, 5.1 y 1.5 en la venta de
-- articulo con costo (ledger.service.ts) y 1.6.1 en aprobaciones. Como
-- asientos_lineas."accountCode" es clave ajena contra cuentas_contables.code,
-- una instalacion nueva no podia asentar esa venta: fallaba por clave ajena.
--
-- Esto inserta CATALOGO, no movimientos: no crea asientos ni toca saldos. Es
-- idempotente, asi que correrla sobre una base que ya las tenga no cambia nada
-- mas que el nombre y la descripcion.
INSERT INTO "cuentas_contables" ("code", "name", "type", "nature", "description", "isActive")
VALUES
  ('1.5', 'Inventario de Articulos', 'ACTIVO', 'DEBITORA', 'Costo de articulos disponibles para venta', true),
  ('1.6', 'Gastos por Legalizar', 'ACTIVO', 'DEBITORA', 'Cuenta puente para gastos de ruta pendientes de revision', true),
  ('1.6.1', 'Gastos por Legalizar', 'ACTIVO', 'DEBITORA', 'Gastos de ruta pendientes de aprobacion', true),
  ('3.4', 'Ingresos por Articulos', 'INGRESOS', 'ACREEDORA', 'Precio de venta de articulos financiados o de contado', true),
  ('5', 'COSTOS', 'COSTOS', 'DEBITORA', 'Costos directos asociados a ventas', true),
  ('5.1', 'Costo de Articulos Vendidos', 'COSTOS', 'DEBITORA', 'Costo de inventario entregado en creditos de articulo', true)
ON CONFLICT ("code") DO UPDATE SET
  "name" = EXCLUDED."name",
  "type" = EXCLUDED."type",
  "nature" = EXCLUDED."nature",
  "description" = EXCLUDED."description",
  "isActive" = true;
