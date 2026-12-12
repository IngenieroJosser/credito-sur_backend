ALTER TABLE "detalles_pago"
    ADD COLUMN "interesCondonado" DECIMAL(10, 2),
    ADD COLUMN "montoCuotaResultante" DECIMAL(10, 2),
    ADD COLUMN "pagadoCuotaResultante" DECIMAL(10, 2);
