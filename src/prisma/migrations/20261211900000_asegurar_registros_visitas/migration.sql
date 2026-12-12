-- La tabla registros_visitas la crean las migraciones antiguas sin fecha
-- (add_registros_visitas_table / add_registros_visitas_constraints), que
-- Prisma ordena DESPUÉS de las timestamped: en una base nueva,
-- 20261212000000_registrado_por_visita haría ALTER TABLE sobre una tabla
-- que todavía no existe (P3018 / 42P01). Esta migración garantiza la
-- tabla de forma idempotente para que la siguiente pueda agregar la
-- columna. No incluye "registradoPorId": la agrega 20261212000000.
-- Las llaves foráneas y los índices los siguen creando las migraciones
-- add_registros_visitas_* (también idempotentes).
CREATE TABLE IF NOT EXISTS "registros_visitas" (
    "id" TEXT NOT NULL,
    "rutaId" TEXT NOT NULL,
    "clienteId" TEXT NOT NULL,
    "prestamoId" TEXT,
    "cobradorId" TEXT NOT NULL,
    "fechaVisita" VARCHAR(10) NOT NULL,
    "estadoVisita" VARCHAR(50) NOT NULL,
    "notas" TEXT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registros_visitas_pkey" PRIMARY KEY ("id")
);
