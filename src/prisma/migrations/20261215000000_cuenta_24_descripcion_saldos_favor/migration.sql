-- La cuenta 2.4 agrupa dos conceptos que la empresa decidio distinguir
-- por descripcion: los sobrantes de arqueo pendientes de identificar y
-- los saldos a favor de clientes (excedentes de correcciones de plan).
--
-- Alcance deliberadamente minimo: una sola fila, solo la descripcion.
-- No toca name, type, nature, isActive, ni las otras 31 cuentas, ni
-- saldos ni asientos existentes. Idempotente.
UPDATE "cuentas_contables"
SET "description" = 'Sobrantes de arqueo por identificar y saldos a favor de clientes'
WHERE "code" = '2.4';
