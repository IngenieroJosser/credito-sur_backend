CREATE TABLE "reversiones_pago" (
    "pagoId" TEXT NOT NULL,
    "creadoPorId" TEXT NOT NULL,
    "motivo" TEXT NOT NULL,
    "monto" DECIMAL(10,2) NOT NULL,
    "saldoRestaurado" DECIMAL(12,2) NOT NULL,
    "cuotasAfectadas" INTEGER NOT NULL,
    "transaccionReversaId" TEXT,
    "asientoReversaId" TEXT,
    "revertidoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reversiones_pago_pkey" PRIMARY KEY ("pagoId"),
    CONSTRAINT "reversiones_pago_pagoId_fkey" FOREIGN KEY ("pagoId") REFERENCES "Pago"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "reversiones_pago_revertidoEn_idx" ON "reversiones_pago"("revertidoEn");
