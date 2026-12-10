-- Interes condonado por abono anticipado.
--
-- Un abono extraordinario prepaga capital desde el final del cronograma y
-- condona el interes no corrido de las cuotas que ya no se van a cobrar.
-- `interesTotal` se conserva como las condiciones originales del contrato, y
-- esta columna guarda cuanto de ese interes dejo de deberse, para que el total
-- efectivo (`monto + interesTotal - interesCondonado`) sea exacto sin perder la
-- traza de lo pactado.
--
-- Por defecto 0: ningun credito existente cambia de cifra.
ALTER TABLE "Prestamo"
  ADD COLUMN IF NOT EXISTS "interesCondonado" DECIMAL(12,2) NOT NULL DEFAULT 0;
