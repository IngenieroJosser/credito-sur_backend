-- Quien registro la gestion de visita. `cobradorId` sigue siendo el cobrador
-- de la ruta (la gestion se le imputa); esta columna guarda al actor real.
-- Nullable: los registros historicos no se pueden reconstruir con certeza.
ALTER TABLE "registros_visitas" ADD COLUMN "registradoPorId" TEXT;
