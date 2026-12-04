-- Ejecutar solo desde una sesión autorizada. No devuelve nombres, documentos ni importes.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';

WITH corte AS (
  SELECT ((date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'America/Bogota')
          AT TIME ZONE 'America/Bogota') AT TIME ZONE 'UTC') AS inicio_bogota_utc
), estado_cuotas AS (
  SELECT count(*) AS totales,
         count(*) FILTER (WHERE q.estado = 'PAGADA') AS pagadas,
         count(*) FILTER (
           WHERE q.estado <> 'PAGADA'
             AND COALESCE(q."fechaVencimientoProrroga", q."fechaVencimiento") < c.inicio_bogota_utc
         ) AS vencidas,
         count(*) FILTER (
           WHERE q.estado <> 'PAGADA'
             AND COALESCE(q."fechaVencimientoProrroga", q."fechaVencimiento") >= c.inicio_bogota_utc
         ) AS pendientes_no_vencidas
  FROM cuotas q
  JOIN "Prestamo" p ON p.id = q."prestamoId" AND p."eliminadoEn" IS NULL
  CROSS JOIN corte c
)
SELECT CURRENT_TIMESTAMP AS consultado_en,
       (SELECT count(*) FROM "Cliente" WHERE "eliminadoEn" IS NULL
         AND "estadoAprobacion" = 'APROBADO' AND NOT "enListaNegra") AS clientes_activos,
       (SELECT count(*) FROM "Prestamo" WHERE "eliminadoEn" IS NULL
         AND estado IN ('ACTIVO', 'EN_MORA')) AS creditos_activos,
       CASE WHEN EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'Prestamo'
           AND column_name = 'cargaHistoricaEn'
       ) THEN (
         SELECT count(*) FROM "Prestamo" p WHERE p."eliminadoEn" IS NULL
           AND to_jsonb(p)->>'cargaHistoricaEn' IS NOT NULL
       ) END AS creditos_historicos_incluidos_en_cartera,
       estado_cuotas.*,
       (SELECT count(*) FROM rutas WHERE activa AND "eliminadoEn" IS NULL) AS rutas_activas,
       (SELECT count(*) FROM "Pago") AS pagos_acumulados,
       (SELECT count(*) FROM asientos_contables) AS asientos_contables
FROM estado_cuotas;

WITH asignaciones AS (
  SELECT a."rutaId", count(DISTINCT a."clienteId") AS clientes
  FROM asignaciones_rutas a
  JOIN "Cliente" c ON c.id = a."clienteId" AND c."eliminadoEn" IS NULL
  WHERE a.activa
  GROUP BY a."rutaId"
), creditos AS (
  SELECT p."rutaId", count(*) AS creditos,
         count(*) FILTER (WHERE p.estado IN ('ACTIVO','EN_MORA')) AS creditos_activos
  FROM "Prestamo" p
  WHERE p."eliminadoEn" IS NULL
  GROUP BY p."rutaId"
), cuotas_ruta AS (
  SELECT p."rutaId", count(*) AS cuotas
  FROM cuotas q JOIN "Prestamo" p ON p.id = q."prestamoId"
  WHERE p."eliminadoEn" IS NULL
  GROUP BY p."rutaId"
)
SELECT r.codigo AS ruta, r.activa,
       COALESCE(a.clientes, 0) AS clientes_asignados,
       COALESCE(p.creditos, 0) AS creditos,
       COALESCE(p.creditos_activos, 0) AS creditos_activos,
       COALESCE(q.cuotas, 0) AS cuotas
FROM rutas r
LEFT JOIN asignaciones a ON a."rutaId" = r.id
LEFT JOIN creditos p ON p."rutaId" = r.id
LEFT JOIN cuotas_ruta q ON q."rutaId" = r.id
WHERE r."eliminadoEn" IS NULL
ORDER BY r.codigo;

-- Diagnostico global: el cursor de clientes tiene un maximo de 200 por pagina.
-- El resultado es una alerta; cada dispositivo solo descarga su alcance.
SELECT COALESCE(max(cantidad), 0) AS max_clientes_misma_marca,
       count(*) FILTER (WHERE cantidad > 200) AS marcas_con_mas_de_200_clientes
FROM (
  SELECT count(*) AS cantidad
  FROM "Cliente"
  GROUP BY "actualizadoEn"
) grupos;

ROLLBACK;
