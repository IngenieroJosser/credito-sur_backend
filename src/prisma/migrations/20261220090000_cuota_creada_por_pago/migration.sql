-- Cuota adicional: marca qué pago de oficina creó la cuota, para que la
-- reversión del pago pueda eliminarla junto con la deuda que autorizó.
ALTER TABLE "cuotas" ADD COLUMN "creadoPorPagoId" TEXT;

ALTER TABLE "cuotas"
  ADD CONSTRAINT "cuotas_creadoPorPagoId_fkey"
  FOREIGN KEY ("creadoPorPagoId") REFERENCES "Pago"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "cuotas_creadoPorPagoId_idx" ON "cuotas"("creadoPorPagoId");
