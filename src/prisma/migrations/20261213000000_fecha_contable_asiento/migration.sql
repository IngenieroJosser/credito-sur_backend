-- Fecha contable efectiva del asiento. NULL significa "usar createdAt"
-- (fecha de registro); los registros históricos quedan como están.
ALTER TABLE "asientos_contables" ADD COLUMN "fechaContable" TIMESTAMP(3);
CREATE INDEX "asientos_contables_fechaContable_idx" ON "asientos_contables"("fechaContable");
