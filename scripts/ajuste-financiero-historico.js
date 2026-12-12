async function leerBaseFinanciera(client, creditoId) {
  const { rows: [base] } = await client.query(`
    SELECT json_build_object(
      'monto', p.monto, 'precio', p."precioVentaArticulo", 'inicial', p."cuotaInicial",
      'saldo', p."saldoPendiente", 'pagado', p."totalPagado", 'capitalPagado', p."capitalPagado",
      'margen', p."margenArticulo"
    ) AS ficha, p."costoArticulo"::float8 AS costo,
    (p."precioProductoId" IS NOT NULL OR
      EXISTS (SELECT 1 FROM "Transaccion" t WHERE t."referenciaId" = p.id) OR
      EXISTS (SELECT 1 FROM asientos_contables a WHERE a."referenceId" = p.id)) AS "tieneContabilidadDirecta",
    (p."interesTotal" <> 0 OR p."interesPagado" <> 0 OR p."interesMoraPagado" <> 0
      OR coalesce((to_jsonb(p)->>'interesCondonado')::numeric, 0) <> 0
      OR EXISTS (SELECT 1 FROM cuotas c WHERE c."prestamoId" = p.id
         AND (c."montoInteres" <> 0 OR c."montoInteresMora" <> 0))) AS "tieneInteresOMora",
    (SELECT coalesce(json_agg(json_build_object(
      'id', c.id, 'numero', c."numeroCuota", 'vence', c."fechaVencimiento"::text,
      'monto', c.monto, 'capital', c."montoCapital", 'pagado', c."montoPagado",
      'estado', c.estado, 'fechaPago', c."fechaPago"::text
    ) ORDER BY c."numeroCuota"), '[]') FROM cuotas c WHERE c."prestamoId" = p.id) AS cuotas,
    (SELECT coalesce(json_agg(json_build_object(
      'id', pago.id, 'fecha', pago."fechaPago"::text, 'monto', pago."montoTotal",
      'valido', pago."fechaPago" >= p."cargaHistoricaEn"
        AND NOT EXISTS (SELECT 1 FROM detalles_pago d WHERE d."pagoId" = pago.id
          AND (d.monto <> d."montoCapital" OR d."montoInteres" <> 0 OR d."montoInteresMora" <> 0)),
      'detalles', (SELECT coalesce(json_agg(json_build_object(
        'id', d.id, 'cuotaId', d."cuotaId", 'capital', d."montoCapital"
      ) ORDER BY d.id), '[]') FROM detalles_pago d WHERE d."pagoId" = pago.id)
    ) ORDER BY pago.id), '[]') FROM "Pago" pago WHERE pago."prestamoId" = p.id) AS pagos
    FROM "Prestamo" p WHERE p.id = $1
  `, [creditoId]);
  if (!base) throw new Error('No se pudo leer el estado financiero del crédito.');
  return base;
}

async function cambiarImportes(client, id, plan, deshacer) {
  for (const cambio of plan.cambios) {
    const [antes, despues] = deshacer ? [cambio.despues, cambio.antes] : [cambio.antes, cambio.despues];
    if (antes.monto === despues.monto && antes.pagado === despues.pagado && antes.estado === despues.estado) continue;
    const actualizado = await client.query(` // NOSONAR: secuencial a proposito (orden de transaccion / rate limit)
      UPDATE cuotas SET monto = $1, "montoCapital" = $2, "montoPagado" = $3,
        estado = $4, "actualizadoEn" = now() AT TIME ZONE 'UTC'
      WHERE id = $5 AND "prestamoId" = $6
    `, [despues.monto, despues.capital, despues.pagado, despues.estado, antes.id, id]);
    if (actualizado.rowCount !== 1) throw new Error('Una cuota de la revisión ya no existe.');
  }
  const ficha = deshacer ? plan.antes : plan.despues;
  const actualizado = await client.query(`
    UPDATE "Prestamo" SET monto = $1, "precioVentaArticulo" = $2, "cuotaInicial" = $3,
      "saldoPendiente" = $4, "totalPagado" = $5, "capitalPagado" = $6, "margenArticulo" = $7,
      version = version + 1, "actualizadoEn" = now() AT TIME ZONE 'UTC'
    WHERE id = $8
  `, [ficha.monto, ficha.precio, ficha.inicial, ficha.saldo, ficha.pagado, ficha.capitalPagado, ficha.margen, id]);
  if (actualizado.rowCount !== 1) throw new Error('El préstamo de la revisión ya no existe.');
}

module.exports = { leerBaseFinanciera, cambiarImportes };
