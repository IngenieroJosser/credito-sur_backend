-- Excedente en la cuota origen: el dinero que el cliente da por encima de la
-- obligación queda anotado en la misma cuota (como en la tarjeta física), se
-- reconoce como saldo a favor del cliente (pasivo 2.4) y al cerrar el crédito
-- se liquida contra las cuotas que quedaron cortas.

ALTER TABLE "detalles_pago" ADD COLUMN "montoExcedente" DECIMAL(12,2) NOT NULL DEFAULT 0;

ALTER TABLE "Prestamo" ADD COLUMN "excedenteLiquidado" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "Prestamo" ADD COLUMN "excedenteLiquidadoEntryId" TEXT;
