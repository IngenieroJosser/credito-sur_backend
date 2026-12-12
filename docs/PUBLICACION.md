# Secuencia definitiva de publicación — Credisur

Estado: consolidación y validación completadas; publicación controlada
autorizada el 12-dic-2026 (ver sección final).

## Cifras corregidas del informe de simulación

Sobre `simulacion-quincenales-detalle.json` (61 créditos quincenales):

- **41 créditos aumentan su mora** (ninguno la reduce).
- **20 créditos sin variación**.
- **2 créditos pasan a estar en mora** (`HIST-3457d674…` → 2 días,
  `HIST-4344afb0…` → 4 días; ambos estaban en 0).
- Incremento máximo individual: **+23 días** (`HIST-f7693ad5…`, 47→70).
- Incremento total agregado de días de mora: +311.
- Regla confirmada: el aumento refleja el vencimiento realmente pactado
  (quincenal = cada 14 días). No genera penalizaciones económicas
  automáticas (la mora económica siempre fue manual).

## Las 1.527 → 1.523: confirmado y una consecuencia importante

Las 4 cuotas faltantes son las cuotas 2, 3, 4 y 5 de `HIST-098e474a…`
(la demostración del calendario corregido antes del saneamiento). Sus
`fechaVencimiento` ya no coinciden con la `fechaPago` ficticia, así que
el criterio `fechaPago = fechaVencimiento` ya no las detecta y
conservaron la fecha artificial.

**Cifras para producción (respaldo sin tocar)**: antes de cualquier
modificación se esperan **1.527 `fechaPago` candidatas** y **61
calendarios quincenales**. Las cifras 1.523 y 60 corresponden a la copia
`produccion_sanidad`, donde `HIST-098e474a` ya estaba corregido y sus 4
cuotas ya no cumplían el criterio. En producción, sujetos a la
validación del respaldo actualizado: el script de fechas debe reportar
~1.527 filas y el de calendarios ~61 simulaciones (menos las que
excluya por condiciones especiales o cambios posteriores).

**Corolario de orden (obligatorio en producción)**: el saneamiento de
fechas ficticias DEBE ejecutarse ANTES de corregir los calendarios.
Si se corrige el calendario primero, las cuotas movidas conservan
`fechaPago` ficticias que el criterio ya no reconoce (como pasó en la
cuota 2-5 de HIST-098e en esta copia). En producción el orden es:

1. `saneamiento-fechas-ficticias.sql` (esperado ~1.527 cuotas → NULL).
2. `saneamiento-calendarios-quincenales.js --aplicar`.

Si por alguna razón el orden se invirtiera, habría que re-correr el
criterio de fechas con una regla ampliada o corregir esas cuotas por el
endpoint `PATCH /loans/:id/cuotas/:cuotaId` (`nuevaFechaPago` no admite
null; la fecha quedaría pendiente de decisión caso por caso).

## Caso de verificación: crédito de artículo, fila 88 del Excel

Verificado contra el Excel exacto (`fe4f46a2…`) y el endpoint real:

- Excel: QUINCENAL, fecha crédito 2026-03-16, primer cobro 2026-03-24,
  cuota inicial 200.000, total abonado 1.660.000, financiado 2.000.000.
- Simulación `soloCalendario` sobre `HIST-10ddddc1…`: las 20 cuotas
  conservan `monto`, `montoPagado`, `montoCapital` y `montoInteres`
  idénticos (0 diferencias); solo cambian 19 fechas de vencimiento
  (intervalos de 15 a 14 días; la cuota 1 queda en 2026-03-24).
- La corrección financiera histórica (precio/inicial/abonos) es una
  operación independiente y queda condicionada a lo que confirme
  cartera. No se realizará masivamente.

## Secuencia de publicación (orden estricto)

0. **Respaldo previo**: `pg_dump --format=custom` de Neon con sello de
   fecha, guardado fuera del repo.
1. **Restauración aislada** del respaldo nuevo en Postgres local,
   verificación de `_prisma_migrations` y conteos base.
2. **`prisma migrate deploy`** — aplica las 11 migraciones pendientes:
   - 9 ya verificadas sobre la copia del 11-dic (catálogo contable,
     alineación de esquema, interés condonado, reversión no destructiva,
     trazabilidad interés condonado, orden de aplicación, registradoPor
     visita, fecha contable, ajuste cuota/excedente).
   - `20261215000000_cuenta_24_descripcion_saldos_favor` (descripción
     de la cuenta 2.4; las 32 cuentas se conservan).
3. **Saneamiento de fechas ficticias**: ejecutar
   `saneamiento-fechas-ficticias.sql` sobre producción (script
   transaccional, idempotente, con tabla de respaldo
   `respaldo_fechas_pago_sanidad_*`, auditoría solo si hubo filas y
   reversión que no pisa cambios posteriores). Esperado en producción:
   ~1.527 filas (1.523 en la copia ya saneada).
   Las 12 últimas cuotas abonadas (fechas confirmadas por el Excel)
   quedan intactas.
4. **Corrección de calendarios**: `saneamiento-calendarios-quincenales.js`
   primero SIN `--aplicar` (reporta simulaciones frescas), revisar la
   salida y luego con `--aplicar`. El script relee cada crédito (versión
   fresca), re-simula con huella nueva, omite los que ya estén correctos
   y confirma por el endpoint existente. Esperado en producción: ~61
   simulaciones (60 en la copia, que ya tenía uno corregido) menos las
   exclusiones justificadas.
5. **Comprobaciones posteriores**:
   - Totales financieros idénticos antes/después (préstamos, cuotas,
     transacciones, asientos debe=haber, pagos, detalles).
   - `fechaPago` NULL solo en las cuotas saneadas; las 12 confirmadas
     por Excel conservadas.
   - Auditoría: `SANEAMIENTO_FECHAS_PAGO_FICTICIAS` +
     `CORREGIR_CALENDARIO_HISTORICO` por crédito + eventos outbox.
   - Expediente de muestra (crédito de muestra): fechas a 14 días, importes
     intactos, mora/riesgo recalculados.
   - Metas/recaudos: `fechaPago` NULL no rompe metas (el código ya usa
     `cargaHistoricaEn`/`DetallePago`).
6. **Reversión** (si hiciera falta):
   - Fechas ficticias: el SQL incluye el script de reversión con guarda
     `fechaPago IS NULL` + evento de auditoría nuevo `REVERSA_…`; nunca
     borra la auditoría del saneamiento ni pisa un pago registrado
     después.
   - Calendarios: la reversión NO usa `ReversionPago` (esa entidad es
     exclusiva de pagos y no debe tocarse aquí) ni modifica pagos,
     abonos, DetallePago ni saldos. Se revierten solo las fechas: la
     auditoría `CORREGIR_CALENDARIO_HISTORICO` guarda el antes/después
     de cada cuota, y la reversión re-aplica las `fechaVencimiento`
     anteriores por el mecanismo administrativo correspondiente
     (corrección de fecha de cuota / `plan-administrativo`), crédito
     por crédito, dejando constancia de auditoría propia.

## Agrupación definitiva de commits

Commits ya creados en la rama de trabajo (agrupación aplicada; hashes
definitivos en la sección "Consolidación final y validación integrada").
Agrupación propuesta original conservada como referencia:

### Backend (`credito-sur_backend`, rama `refactor/estructura-2026-12`)

1. `feat(accounting): fechas efectivas en movimientos, gastos y ventas`
   - `src/common/fecha-efectiva-operacion.ts`, `src/accounting/*`,
     `src/sales/*`, `src/approvals/*` (fechaGasto), migración
     `20261213000000_fecha_contable_asiento`.
2. `feat(payments): reversiones no destructivas y corrección de fecha de pago`
   - `src/payments/*` (reversion-pago, corregir-fecha-pago,
     aplicacion-de-cobro), migración `20261211150000_reversion_pago_no_destructiva`,
     `ReversionPago` en schema.
3. `feat(loans): corrección de obligación por cuota con excedentes`
   - `correccion-cuota-obligacion*`, `editar-plan-administrativo*`,
     `edicion-plan-con-historial`, `dto/corregir-cuota.dto.ts`,
     migración `20261214000000_ajuste_cuota_excedente`, ledger ajuste.
4. `feat(importaciones): corrección histórica de artículo y abonos`
   - `correccion-articulo-historico*`, `importaciones/preparacion/*`,
     migraciones `20261210000000_interes_condonado_por_abono` y
     `20261211153000_trazabilidad_interes_condonado`,
     `20261211154500_orden_aplicacion_pago`.
5. `feat(loans): corrección exclusiva de calendario en históricos`
   - `editar-solo-calendario*`, flag `soloCalendario` en el DTO,
     frase en `users/actividad-legible.ts`.
6. `feat: auditoría transversal y trazabilidad de actores`
   - `audit.service`, `actividad-legible`, `lo-que-hizo-la-persona`,
     migración `20261212000000_registrado_por_visita`, security specs.
7. `feat: búsqueda multi-palabra y listados`
   - `busqueda-por-palabras.ts`, clients/loans/payments services,
     routes `datos-visitas`/`estadisticas-listado`.
8. `feat: catálogo contable completo y cuenta 2.4`
   - `catalogo-contable.ts`, migración `20261215000000_cuenta_24_*`.
9. `feat(importaciones): plantilla integral y validaciones históricas`
   - `importaciones/*` restante, parsers, specs aisladas.
10. `chore: sincronización, upload, notificaciones, reportes y ajustes`
    - `sync-conflicts`, `upload`, `notificaciones`, `reports`,
      `dashboard`, `configuracion`, `inventory`, `mora/riesgo`,
      `routes` restante, `templates`, `users` restante, `auth` restante.
11. `ops: scripts de saneamiento de producción`
    - `scripts/saneamiento/saneamiento-fechas-ficticias.sql` (con nota de
      uso en producción: renombrar tabla de respaldo y esperar ~1.527
      filas) y `scripts/saneamiento/saneamiento-calendarios-quincenales.js`
      (orquesta el motor `soloCalendario` existente; `quincenales.csv` NO
      se versiona — se regenera desde el respaldo).
12. `docs: conocimiento funcional del sistema y propuesta de permisos`
    - `docs/conocimiento-funcional-del-sistema.md`,
      `docs/PROPUESTA_PERMISOS.md`.

### Frontend (`credito-sur_frontend`)

1. `feat(prestamos): edición administrativa — calendario, obligación por
   cuota, artículo histórico y excedentes`
   - `EditarPrestamoModal`, `DetallePrestamo`, `DetallePrestamoModal`,
     `BotonEditarDesdeExpediente`, `prestamos-service`,
     `creditos-service`, `types/domain`, páginas de expediente.
2. `feat(pagos): reversión no destructiva visible en UI`
   - `PagoDetalleModal`, `HistorialPagosRevertidos`, `pagos-service`,
     e2e de reversión.
3. `feat: fechas efectivas en movimientos, gastos y ventas`
   - `RegistrarMovimientoModal`, `GastoModal`, `contabilidad-service`,
     `aprobaciones-service`.
4. `feat: búsqueda multi-palabra en clientes, créditos y pagos`
   - `ListadoPrestamos`, `BarraDeFiltros` consumers, páginas de
     clientes/créditos, services de búsqueda.
5. `feat(dashboards): gestión de ruta, visitas y operación offline`
   - `VistaCobrador`, `SupervisorCobroView`, `FloatingActionMenu`,
     `ruta-client`, `RutaHistorialOperativo`, `lib/offline/*`,
     `alcance-de-visita`.
6. `chore: ajustes varios, tests y documentación`
   - `jest.config`, `__tests__` restantes, `e2e/sin-senal`,
     `lib/creditos/crear-prestamo-payload`, `docs/GUIA_MIGRACION_SSR`,
     `lib/testing/*`.

## Estado de las bases de verificación

- `produccion_antes`: restauración pre-migraciones (control intacto).
- `produccion_copia`: migraciones + corrección de Jesús Yair (evidencia).
- `produccion_sanidad`: migraciones + 1 calendario corregido +
  saneamiento de 1.523 fechas ejecutado + cuenta 2.4 actualizada.
- `aceptacion` (55483): importación sintética integral real ejecutada
  (11 préstamos IMP-9000000xx, evidencia abajo). La base de aceptación
  tiene ahora esos registros de prueba además de los 139 históricos;
  el producto ART-TEST-1 recibió una fila de precio meses=5 ($680.000)
  para el caso obligatorio.
- Ninguna base fue modificada en Neon.

---

# Verificación definitiva de plantilla, importador y cuotas

## Plantilla oficial

Descargada por el endpoint real
`GET /importaciones/plantilla/integral` (la misma que usa la interfaz).

- **Versión vigente (12-dic, tras el cierre de plantillas)**:
  `verificacion-produccion/plantilla-integral-v2.xlsx`
  - **SHA-256: `ae9868e0cf382b28361961b987291dde18ae9c0c987325395b9ee7f5ed571a11`**
  - Créditos de dinero: 25 columnas; Créditos de artículo: 34.
  - `Saldo informado por cartera` retirada de la captura (el parser la
    sigue leyendo en libros anteriores); `Precio total de venta pactado`
    sin asterisco (obligatorio solo en HISTORICA).
  - Aviso: el hash corresponde a la generación contra `aceptacion`; las
    hojas BD embeben el catálogo de la base, así que el archivo oficial
    de producción tendrá hash distinto. La estructura verificada es la
    misma.
- Versión anterior (pre-cierre): `plantilla-integral-oficial.xlsx`,
  SHA-256 `8ab494b6cc1b6440d3f2637aef2d854c1b2171be24f9e56585f7a1e655384d31`.
- Archivo diligenciado: `prueba-importacion-sintetica.xlsx`
  (SHA-256 `e0d80d07e6334537c46355698e93bb1a85bc5cb77806329cb2426642d693b47e`,
  **idéntico antes y después de importar** — el importador no modifica
  el archivo físicamente).

## Prueba real de importación (importador real, base aislada)

Flujo real: `POST /importaciones/integral/validar` → 0 errores,
19 advertencias informativas, `confirmable: true` →
`POST /importaciones/integral/confirmar` → 14 filas válidas, 3 clientes,
5 históricos + 6 operativos, 272 cuotas, 5 artículos descontados,
21 cuotas pagadas importadas, 5 transacciones, 6 asientos, lote
`ff58c875-47ab-4b3d-b901-34fd9d86c521`.

### Tabla comparativa Excel → validación → persistido

| # | Caso | Excel | Importador / BD |
|---|------|-------|-----------------|
| D1 | EFECTIVO SEMANAL operativa 300.000 | 8 cuotas | `IMP-900000001-1`: 8×45.000, semanal 7 días desde 2026-12-01 ✓ |
| D2 | EFECTIVO QUINCENAL histórica 200.000, abonado 75.000 | 10×25.000 | `IMP-900000001-2`: 10×25.000, 3 PAGADA, 14 días desde 2026-06-01 ✓ |
| D3 | EFECTIVO MENSUAL histórica 100.000, abonado 40.000 | 3 cuotas | `IMP-900000002-1`: 36.333+36.333+**36.334** (residuo en última), mensual mismo día ✓ |
| D4 | EFECTIVO DIARIO histórica 50.000, abonado 0 explícito | 30 cuotas | `IMP-900000003-1`: 29×1.699 + última 1.729, domingos omitidos (08,15,22,29-nov y 06-dic) ✓ |
| A1 | ARTÍCULO DIARIO 5m, 680.000/80.000 | plazo→150 cuotas | `IMP-900000002-2`: monto 600.000, inicial 80.000, precio 680.000, **150×4.000** ✓ |
| A2 | ARTÍCULO SEMANAL 5m | →20 cuotas | `IMP-900000002-3`: 600.000, **20×30.000** ✓ |
| A3 | ARTÍCULO QUINCENAL 5m | →10 cuotas | `IMP-900000003-2`: 600.000, **10×60.000** ✓ |
| A4 | ARTÍCULO MENSUAL 5m | →5 cuotas | `IMP-900000003-3`: 600.000, **5×120.000** ✓ |
| A5 | ARTÍCULO QUINCENAL operativa **inicial=0** | 10 cuotas | `IMP-900000001-3`: monto **680.000**, inicial 0, **10×68.000**, sin entrada de caja por inicial ✓ (P7 corregido) |
| A6 | ARTÍCULO QUINCENAL histórica 680.000/80.000/150.000 | 10 cuotas | `IMP-900000002-4`: 2 PAGADA 60.000 + cuota 3 PARCIAL 30.000/60.000 (fechaPago 2026-08-20) + 7 PENDIENTE 60.000; **saldo 450.000** ✓; vencimientos cada 14 días desde 2026-04-15 ✓ |
| A7 | Jesús Yair sintético 1.680.000/240.000/1.440.000, 8m | 16 cuotas | `IMP-900000003-4`: precio 1.680.000, inicial 240.000, monto **1.440.000**, 16×90.000, 15 PAGADA + cuota 16 PARCIAL 10.000/90.000 → **saldo 80.000**, abonos 1.360.000 ✓; expediente API confirma `saldoPendiente: 80.000` |

Sin diferencias entre lo diligenciado, la vista previa y lo persistido.

## Equivalencias de cuotas (verificadas en código)

Misma regla en plantilla (`ROUNDUP(plazo × {30,4,2,1})`), importador
(`diasEntreCuotas` + `calcularFechaVencimiento`), creación manual
(`loans.service` `CUOTAS_POR_MES_LOANS`) y editor
(`amortizacion.utils`): DIARIO 30/mes (salta domingos), SEMANAL 4/mes
(7 días), QUINCENAL 2/mes (**14 días**, no 15), MENSUAL 1/mes
(`addMonths` con clamp de fin de mes). Los equivalentes obligatorios se
cumplen: 16 sem=8 quinc=4m, 20 sem=10 quinc=5m, 32 sem=16 quinc=8m,
40 sem=20 quinc=10m (A7 usó 8 meses→16 quincenas; los operativos 5m→
10 quincenas).

## Comprobaciones puntuales de la plantilla

- **P7 (inicial=0 en operativa)**: CORREGIDO. La fórmula de revisión ya
  dice "escriba 0 si el cliente no dio inicial"; el parser acepta
  `cuotaInicial === 0` en operativas; demostrado en vivo (fila A5
  importada con inicial 0 → monto 680.000).
- **S7 (`Total financiado` oculto)**: CORREGIDO. Columna Z oculta y de
  solo consulta. En operativas el monto se calcula siempre como
  `precio del plazo − inicial`; si la columna trae una cifra
  incompatible el parser la **rechaza con error** (demostrado: Z7=999.999
  → "no coincide con el precio del plazo (680000) menos la cuota
  inicial (80000): 600000"). En históricas, con precio pactado e
  inicial, el financiado se deduce del pactado y una discrepancia en la
  columna oculta también es error.

## Fidelidad del importador

- SHA-256 del .xlsx idéntico antes/después de validar+confirmar.
- El parser lee `{formula, result}` vía `leerValorCelda`
  (`cell-value.util.ts`); para celdas de captura de precio usa
  `leerNumeroCapturado`, que **ignora resultados de fórmula** — un
  `=200+999` pegado no puede colar un precio.
- Los cálculos del backend (cuotas, avance histórico, saldos) los hace
  `interes-credito.ts`/`avance-historico.ts` con sus propias reglas; las
  fórmulas de la plantilla son de consulta para el usuario. La suite
  `excel-vs-sistema.spec.ts` valida fórmulas Excel vs `LoansService`
  en 50.000 combinaciones (prueba automatizada).

## Qué se probó con el importador real vs. automatizado

- **Real (endpoint + Postgres aislado)**: este archivo sintético
  completo — 3 clientes, 11 créditos, 272 cuotas, validación,
  confirmación, persistencia y expediente.
- **Automatizado**: `importaciones.spec.ts` (116/116) +
  `plantillas/` (52/52), `excel-vs-sistema.spec.ts` (fórmulas vs
  servicio), `importacion-historica.aislada.spec.ts` (4 frecuencias en
  Postgres). Regresión post-cierre de plantillas: validación real sobre
  la plantilla v2 sin errores de parseo.
- **No cubierto**: validación dentro de Microsoft Excel real (no hay
  Excel en el equipo); las fórmulas se verificaron inspeccionando el
  .xlsx generado, no recalculadas por la aplicación.

## Corrección UI incluida

`EditarPrestamoModal.tsx`: la etiqueta "Mora / prórroga corregida" del
bloque "Corregir la obligación de una cuota" pasó a `min-h-9
text-[11px] leading-tight` para envolver en dos líneas dentro de la
cuadrícula de 3 columnas. `EditarPrestamoModal.test.tsx` 11/11,
`tsc --noEmit` limpio en ambos repos.

---

# Consolidación final y validación integrada (12-dic-2026, cierre)

## Commits

Los 19 commits de la agrupación anterior quedaron intactos. Se agregaron
5 commits correctivos sobre la misma rama `refactor/estructura-2026-12`:

Backend (`credito-sur_backend`):
- `a120dd2` fix(loans): corregir obligaciones, excedentes y reapertura de creditos
- `40243c4` fix(payments): garantizar la integridad de los abonos y fechas efectivas
- `d9c63c5` fix(accounting): sincronizar fechas financieras y movimientos contables
- `9f9edb1` fix(saneamiento): garantizar la idempotencia de fechas historicas y auditoria

Frontend (`credito-sur_frontend`):
- `7903d617` fix(prestamos): corregir edicion administrativa, prorrogas y calendario historico

HEAD definitivo: backend `9f9edb1`, frontend `7903d617`. Ambos árboles
limpios, sin push ni merge.

## Validación integrada (Postgres `validacion_55485`@55485, datos sintéticos)

Backend real compilado (`dist/main.js`) + API REST + PostgreSQL real:
**33/33 escenarios PASS** (`Creditos del Sur/validacion-55485.js`).
Cubiertos: fecha efectiva sincronizada pago/cuota/caja/asiento;
reapertura solo con deuda real; excedentes VENCIDAS/CAPITAL/SALDO_FAVOR
(asiento 2.4)/DEVOLUCION (egreso + asiento); calendario histórico
15→14 días sin tocar importes; cambio de artículo sin precio viejo;
prórroga con cargo y reversión idempotente; venta de contado con fecha
efectiva; reversión no destructiva de pago; saneamiento de fechas
ficticias idempotente (2 corridas, +1 auditoría, +2 respaldo).

UI real (Playwright/Chromium, frontend dev :3005 → backend :3120):
**7/7 PASS** — login, buscador multi-palabra, expediente del histórico
corregido, pestaña de pagos revertidos. Capturas en
`verificacion-produccion/capturas-ui-55485-*.png`.

## Regresiones y compilación sobre el estado consolidado

- `tsc --noEmit`: limpio en ambos repos. `nest build` y `next build`: OK.
- Suites automatizadas backend (loans+payments+accounting+sales+
  approvals): **522 pruebas**, de las cuales 18 son las specs
  `.aislada.*` que requieren Postgres real. En la corrida paralela
  completa, 2 de esas 18 fallaron con `ConflictException` (P2034,
  serialización) por contención de workers; **re-ejecutadas en serie:
  18/18 PASS**. Los 33 escenarios integrados son una verificación
  distinta (API real + BD real) y no se suman a los 522.
- Frontend: 28/28 pruebas de los componentes tocados.
- Importador/plantillas: sin cambios en esta ronda; verificación previa
  vigente (52/52 plantillas, 116/116 importaciones, importación real
  11 créditos/272 cuotas).

## Conflictos P2034 (aclaración)

Los `ConflictException` observados solo ocurrieron en la corrida
paralela de Jest. El `P2034` se produce dentro de `prisma.$transaction`
con aislamiento Serializable: la transacción aborta completa, sin
escrituras parciales ni movimientos duplicados — es la protección de
concurrencia funcionando, no un bug. En serie las mismas operaciones
pasan. No se modificó el aislamiento ni las protecciones.

## Pipelines y CRLF/LF

No existe CI configurado en ninguno de los dos repos (sin
`.github/workflows` ni `render.yaml`). El despliegue es manual:
`start:prod` ejecuta validar-entorno → ensure-prisma-client →
resolve-route-activation-migration → `migrate deploy` → `node dist`.
Ningún paso corre ESLint, por lo que los ~14.600 errores prettier de
fin de línea (preexistentes, repo-completos, incluyen `src/main.ts`)
**no bloquean la publicación**. `nest build` y `next build` compilan
limpios. No se hizo reformateación masiva, según lo acordado.

## Entornos de prueba

- Backend :3120 y frontend :3005 detenidos.
- Contenedor `credisur-validacion` (55485) **detenido, volumen
  conservado** (`docker start credisur-validacion` lo reactiva con los
  datos sintéticos para reproducir).
- `credisur-aislada` (55483) y `credisur-integracion` (55484): intactos,
  siguen corriendo como estaban.
- Scripts de validación conservados fuera de git:
  `validacion-55485.js`, `ui-55485.js` (raíz del workspace).

## Secuencia de publicación (sin cambios)

1. Respaldo actualizado de producción.
2. Restauración y comprobación aislada.
3. Publicación coordinada de backend y frontend.
4. Aplicación de las once migraciones pendientes (`migrate deploy`).
5. Saneamiento de fechas de pago artificiales (~1.527 filas esperadas).
6. Corrección de los calendarios quincenales elegibles (~61).
7. Verificación financiera y operativa posterior.

Sin migraciones nuevas: el esquema actual ya cubre todas las
correcciones. Sin push, merge, despliegue ni Neon hasta autorización.

---

# Cierre de calidad SonarQube y manejo de errores (12-dic-2026, segunda ronda)

## Commits y push (autorizados, sin merge)

Backend (`refactor/estructura-2026-12`, PR #334) — HEAD `bd54122`:
- `3e7c5eb` refactor(sonar): resolver complejidad cognitiva y duplicacion en codigo nuevo
- `73e6dbc` fix(errors): distinguir errores de dominio de excepciones tecnicas
- `5a17ace` chore(saneamiento): runner SQL transaccional y script de reversion
- `bd54122` ci: pruebas, cobertura LCOV y analisis SonarQube Cloud

Frontend (`refactor/estructura-2026-12`, PR #321) — HEAD `861fc66e`:
- `cbdaebab` fix(errors): endurecer mensajes de error visibles para el usuario
- `d2c36fb8` refactor(sonar): resolver complejidad cognitiva, ternarios y esperas en e2e
- `861fc66e` ci: pruebas, cobertura LCOV y analisis SonarQube Cloud

Ambas ramas pusheadas a origin; los PR siguen abiertos, sin merge.

## Manejo de errores (estado final)

- Backend: `ErroresClarosFilter` global intacto. Los errores deliberados
  de validación de la importación histórica usan
  `ErrorDeValidacionHistorica` (400 con mensaje de negocio); cualquier
  otro fallo técnico llega al filtro y sale como mensaje seguro +
  referencia ERR-xxx. `error.message` ya no se relanza a ciegas en
  `expediente-historico.service.ts`.
- Frontend: `mensajeDeError` clasifica por estructura (transporte,
  HTTP, runtime JS, negocio) — no por idioma. `export-service`
  traduce timeouts/red de axios y solo acepta `message` del JSON de
  error del backend; nunca cuerpos arbitrarios ni HTML de proxies.
  Operaciones que mueven dinero aceptan `operacionFinanciera` para no
  invitar a reintentar a ciegas tras un timeout.
- `app/error.tsx` y `app/global-error.tsx` añadidos (recuperación con
  "Reintentar" / "Volver al inicio", en español, sin stack traces).
- Pruebas nuevas: `__tests__/lib/manejo-errores-endurecido.test.ts`
  (28 casos: transporte, timeouts, axios, HTML, JSON de error,
  descargas, runtime JS, códigos de referencia, operación financiera
  incierta).

## Verificación de esta ronda

- `tsc --noEmit`: limpio en ambos repos. `nest build` y `next build`
  (117 rutas): OK.
- Frontend: 9.235/9.235 pruebas. Backend: 1.589 aprobadas + 2 skipped;
  `expediente-historico.aislada.spec.ts` pasa contra el Postgres
  aislado `fase3_pruebas` (el fallo previo fue ambiental: la suite
  necesita la instancia en :55484).
- SonarQube: pendiente el nuevo análisis sobre los HEAD pusheados.
  La duplicación, Reliability y Quality Gate solo se confirman con el
  re-escaneo; el dump previo (`bb949b1`) ya no representa el árbol.

## CI mínima (GitHub Actions)

`.github/workflows/calidad-sonar.yml` + `sonar-project.properties` en
ambos repos: pnpm/npm con lockfile, typecheck, Jest con cobertura lcov,
PostgreSQL 16 temporal en el backend para las suites `*.aislada`
(base `fase3_pruebas`, nunca Neon) y `sonar-scanner`. El workflow ya se
disparó con el push (checks `pruebas-cobertura-sonar` en curso).

**Bloqueo para el usuario**: crear el secret `SONAR_TOKEN` en cada
repositorio de GitHub y cambiar el análisis del proyecto en SonarCloud
de automático a CI (para que reciba el lcov). Sin eso el paso de
Sonar fallará; las pruebas y la cobertura sí corren.

## SQL en producción (mecanismo propuesto)

`scripts/saneamiento/ejecutar-sql.js`: ejecuta un `.sql` completo (con
su propio BEGIN/COMMIT) contra `DATABASE_URL` usando `pg` (ya es
dependencia del backend), pensado para **Render Shell** sobre el
servicio de producción durante la ventana de mantenimiento:

```
node scripts/saneamiento/ejecutar-sql.js scripts/saneamiento/saneamiento-fechas-ficticias.sql
```

Requiere que el plan de Render permita Shell (está en planes Standard
hacia arriba; en Hobby no). Si no hay Shell: la alternativa de menor
intervención es que el propietario de Neon ejecute el mismo archivo
con `psql` — el script es autocontenido y transaccional. No se crearon
endpoints ni se tocó el arranque de la app.
