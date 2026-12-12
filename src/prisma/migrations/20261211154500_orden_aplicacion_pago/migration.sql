ALTER TABLE "Pago" ADD COLUMN "versionAplicacion" INTEGER;
CREATE UNIQUE INDEX "Pago_prestamoId_versionAplicacion_key" ON "Pago"("prestamoId", "versionAplicacion");
ALTER TABLE "detalles_pago" ADD COLUMN "interesCuotaResultante" DECIMAL(10, 2);
