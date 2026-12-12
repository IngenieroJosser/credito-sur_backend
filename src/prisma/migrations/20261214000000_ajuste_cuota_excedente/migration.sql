-- Trazabilidad de la corrección directa de la obligación de una cuota:
-- redistribución de excedentes entre cuotas del mismo crédito, saldo a
-- favor del cliente y devoluciones autorizadas por caja.
CREATE TABLE "ajustes_cuota" (
    "id" TEXT NOT NULL,
    "prestamoId" TEXT NOT NULL,
    "cuotaOrigenId" TEXT,
    "cuotaDestinoId" TEXT,
    "pagoOrigenId" TEXT,
    "monto" DECIMAL(12,2) NOT NULL,
    "montoCapital" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "montoInteres" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "montoInteresMora" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tratamiento" VARCHAR(20) NOT NULL,
    "journalEntryId" TEXT,
    "transaccionId" TEXT,
    "creadoPorId" TEXT NOT NULL,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ajustes_cuota_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ajustes_cuota_prestamoId_idx" ON "ajustes_cuota"("prestamoId");
CREATE INDEX "ajustes_cuota_cuotaOrigenId_idx" ON "ajustes_cuota"("cuotaOrigenId");
CREATE INDEX "ajustes_cuota_cuotaDestinoId_idx" ON "ajustes_cuota"("cuotaDestinoId");

ALTER TABLE "ajustes_cuota" ADD CONSTRAINT "ajustes_cuota_prestamoId_fkey" FOREIGN KEY ("prestamoId") REFERENCES "Prestamo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ajustes_cuota" ADD CONSTRAINT "ajustes_cuota_cuotaOrigenId_fkey" FOREIGN KEY ("cuotaOrigenId") REFERENCES "cuotas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ajustes_cuota" ADD CONSTRAINT "ajustes_cuota_cuotaDestinoId_fkey" FOREIGN KEY ("cuotaDestinoId") REFERENCES "cuotas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ajustes_cuota" ADD CONSTRAINT "ajustes_cuota_pagoOrigenId_fkey" FOREIGN KEY ("pagoOrigenId") REFERENCES "Pago"("id") ON DELETE SET NULL ON UPDATE CASCADE;
