-- A.18: nonce anti-replay del espejo, persistido en la base.
--
-- Reemplaza el `Map` en memoria del receptor: con varias instancias, un nonce
-- registrado por una no lo veia otra y el mismo payload firmado podia entrar
-- por la segunda. El indice unico `nonce` es ahora la frontera de replay.
CREATE TABLE "nonces_espejo" (
    "id" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiraEn" TIMESTAMP(3) NOT NULL,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nonces_espejo_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "nonces_espejo_nonce_key" ON "nonces_espejo"("nonce");

-- Para purgar los caducados sin recorrer la tabla entera.
CREATE INDEX "nonces_espejo_expiraEn_idx" ON "nonces_espejo"("expiraEn");
