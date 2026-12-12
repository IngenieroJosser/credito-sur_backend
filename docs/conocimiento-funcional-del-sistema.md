# Conocimiento funcional de Credisur

Documento de referencia para desarrolladores y agentes. Consolida lo que el
sistema **hace hoy**, verificado en el código, y separa explícitamente:

- **[CONFIRMADO]** reglas que la empresa ha dictado (umbrales, frecuencias,
  domingos).
- **[COMPORTAMIENTO]** lo que el software hace actualmente, comprobado en
  código o pruebas.
- **[INTERPRETACIÓN]** lectura razonable del propósito, no confirmada.
- **[PENDIENTE]** decisiones que solo la empresa puede tomar.

Fuentes principales: `prisma/schema.prisma`, `routes/routes.service.ts`,
`routes/proyeccion-visitas.ts`, `routes/ruta-operational-rules.ts`,
`routes/estadisticas-listado.ts`, `reports/meta-recaudo.ts`,
`loans/loans.service.ts`, `loans/mora.service.ts`,
`approvals/approvals.service.ts`, `payments/payments.service.ts`,
`accounting/accounting.service.ts`, `cajas/cajas.service.ts`,
`common/clasificacion-de-mora.ts`, y el frontend
(`components/dashboards/VistaCobrador.tsx`, `SupervisorCobroView.tsx`,
`components/rutas/*`, `lib/offline/*`, `lib/ruta-historial.ts`).

---

## 1. Modelo operativo

- **Roles** (`RolUsuario`): SUPER_ADMINISTRADOR, ADMIN, COORDINADOR,
  SUPERVISOR, COBRADOR, CONTADOR, PUNTO_DE_VENTA.
- Una **Ruta** tiene un `cobradorId`, un `supervisorId` y un
  `coordinadorId`. Cada cobrador trabaja su ruta; el supervisor solo puede
  tocar las rutas que supervisa (`assertSupervisorOwnRoute`); el coordinador
  y la oficina atienden cualquier ruta.
- Los **clientes se asignan a rutas** vía `AsignacionRuta` (`activa`), y un
  cliente puede tener créditos en rutas distintas — cada crédito entra en la
  jornada de la ruta donde está asignado.
- Cada ruta tiene una **caja de tipo RUTA** (`Caja.tipo = 'RUTA'`). El dinero
  cobrado en ruta entra ahí y se entrega al cierre; la caja PRINCIPAL es la
  de oficina.
- La **jornada** (`RutaJornada`) es la unidad operativa del día:
  `rutaId + fechaOperativa` (clave `YYYY-MM-DD` en Bogotá). Estados:
  `ABIERTA → PENDIENTE_CIERRE → CERRADA | REGULARIZADA | ANULADA`.

## 2. Reglas empresariales confirmadas

| Regla | Fuente |
|---|---|
| Diario: 30 cuotas/mes comercial. Semanal: 4/mes. Quincenal: 2/mes cada 14 días. Mensual: mismo día de referencia. | Instrucción empresa (sección 9 del encargo) |
| Los domingos no se trabaja; no hay jornada ni se puede activar ruta. | `activarRutaHoy` lanza BadRequest en domingo (`isDomingoBogota`). |
| Festivos de lunes a sábado son laborables. | Regla empresa; el código no tiene calendario de festivos. |
| Vencimientos pactados en domingo se conservan y se cobran en la siguiente jornada operativa. | Proyección usa `fecha <= fechaOperativa`, no igualdad. |
| Mora operativa: VERDE 0-2 días, AMARILLO 3-7, ROJO ≥8. | `nivelRiesgoPorDias` (mora.service.ts:72) + `MORA_THRESHOLDS`. **Ojo**: la banda fina de `clasificacion-de-mora.ts` tiene 5 niveles (leve 1-2, precaución 3-4, moderado 5-7, crítico ≥8); la agrupación de 3 es riesgo medio (1-4) / alto riesgo (≥5). Ambas son la misma escala. |
| Las penalizaciones económicas se determinan manualmente (prórroga con cargo autorizado). | `TipoAprobacion.PRORROGA_PAGO` con `montoInteres` autorizado por aprobador. |

## 3. Ciclo de vida del crédito

`EstadoPrestamo`: BORRADOR → PENDIENTE_APROBACION → ACTIVO → (EN_MORA) →
PAGADO | INCUMPLIDO | PERDIDA.

- Préstamos creados por cobrador/supervisor surten efecto de inmediato pero
  quedan PENDIENTE de aprobación ("efecto provisional",
  `getEstadoRevisionOperacion`). Si se rechazan, se revierten
  (`esRevertido`) y salen de la operación de ruta.
- `VENTA_CONTADO` no genera cobro: se excluye de la ruta
  (`isPrestamoOperativoRuta`).
- `PERDIDA` es cartera castigada: sale de la ruta pero sigue provisionada al
  100% en contabilidad.
- Cuotas: `EstadoCuota` = PENDIENTE, PAGADA, PARCIAL, VENCIDA, PRORROGADA.
  Cobrables en ruta: PENDIENTE, PARCIAL, VENCIDA, **PRORROGADA** (la
  prórroga mueve la fecha, no cancela la obligación).

## 4. Fechas y calendario

- Toda comparación de "día" usa la **clave `YYYY-MM-DD` en
  America/Bogota** (`getBogotaDayKey`, `toBogotaDayKey`), nunca `Date`
  crudo: el servidor corre en UTC y una cuota del día 5 a las 19:00 ya es
  día 6 en UTC.
- **Fecha efectiva de una cuota** (`getCuotaFechaEfectivaKeyRuta`):
  si está PRORROGADA manda `fechaVencimientoProrroga`; si no, la primera
  entre `fechaEfectiva`, prórroga y `fechaVencimiento`.
- La ruta de hoy arrastra lo vencido: `fechaCuota <= fechaOperativa`
  (`isCuotaOperativaParaFechaRuta`). Una cuota atrasada **no desaparece** al
  día siguiente.
- Cuota objetivo de un crédito en un día
  (`resolveCuotaObjetivoOperativa`): la cuota cobrable con la fecha efectiva
  más antigua (la más atrasada). El cobro va siempre de la más vieja a la más
  nueva para no descuadrar la imputación del pago.

## 5. Pagos y abonos

- `Pago` guarda `cobradorId` = **cobrador de la ruta** (contexto de caja), no
  necesariamente quien registró. El registrador real se resuelve por
  `Transaccion.creadoPorId` (`tipoReferencia='PAGO'`,
  `referenciaId=numeroPago`) y se expone como `registradoPor`.
- `ReversionPago.creadoPorId` = actor de la reversión; se expone como
  `revertidoPor` cuando el pago está revertido.
- `TipoRegistroPago` = PAGO | ABONO, nullable a propósito: pagos anteriores a
  la columna no se saben y no se reetiquetan.
- Un pago en ruta entra a la **caja RUTA** del cobrador; desde oficina entra
  a la caja correspondiente según el contexto (`resolveActiveRouteCashContext`).
- Reversiones son **no destructivas**: revierten efectos y conservan el
  registro.

## 6. Ausencias (AUSENTE)

- `RegistroVisita.estadoVisita` es `String` libre; valores usados:
  `pendiente`, `pagado`, `ausente`, `reprogramado` (minúsculas en datos;
  `estadoGestion` en proyecciones usa mayúsculas: PENDIENTE, PAGO_REGISTRADO,
  AUSENTE, REPROGRAMADO).
- Se registra por **cliente** dentro de una ruta y `fechaVisita` (unique
  `rutaId_clienteId_fechaVisita`). `prestamoId`/`cobradorId` se guardan pero
  la gestión es del cliente en esa jornada. `cobradorId` = cobrador de la
  ruta; `registradoPorId` (agregado 2026-12) = quien ejecutó la acción.
- **Quién puede**: cobrador de su ruta (`assertCollectorOwnRoute`),
  supervisor de la ruta, y oficina (coordinador/admin). La UI muestra el
  botón según permisos por rol.
- **Efectos** (verificado en `proyeccion-visitas.ts` ~1426 y
  `estadisticas-listado.ts`):
  - La obligación del cliente queda **fuera de la meta del día**
    (`metaPendiente = 0`) y sus préstamos se excluyen de `prestamosActivos`
    de la proyección.
  - En el listado/estadísticas del día, el cliente ausente se excluye del
    saldo y mora "operativos" de la ruta — esos indicadores representan la
    **cartera operativa cobrable de la jornada**, no la cartera total
    asignada. [INTERPRETACIÓN respaldada por los nombres `montoMetaOperativa`,
    `saldoExigibleEnFechaOperativa`]
  - Cuenta en `clientesAusentes` del cierre y puede exigir observación en la
    regularización.
- **Lo que NO hace**: no toca saldo, cuotas, vencimientos ni mora; no
  bloquea un pago posterior (si paga, la visita pasa a `pagado` y el pago
  exceptúa la exclusión); no se arrastra al día siguiente; no excluye de
  futuras jornadas.
- **Varias ausencias en la misma jornada**: el upsert por
  `rutaId+clienteId+fechaVisita` impide duplicados; una segunda gestión la
  sobrescribe.
- **Corrección**: "Anular ausencia" existe en el modal de cierre pendiente
  y quedó funcional (endpoint `DELETE .../visita?fechaOperativa=` para
  roles de oficina, auditoría `ANULAR_AUSENCIA`). No hay un "deshacer"
  genérico fuera de ese flujo.
- **Offline**: la gestión viaja por la cola offline (`offlineQueue`) con la
  misma `idempotencyKey`/operación; el backend la procesa al sincronizar.
- **Protección**: la unicidad por día y la pertenencia a la ruta. No hay
  límite de ausencias por cliente — la empresa confirmó que "para eso está
  la mora": la consecuencia ya existe (la cuota vence y sube de nivel con
  notificación). No se implementa alerta de abuso.

## 7. Reprogramaciones

- **Qué se reprograma**: una **cuota** (`cuotaId`), no el cliente ni todas
  sus obligaciones. Si no se pasa `cuotaId`, se toma la primera cuota no
  pagada del crédito (`orderBy numeroCuota asc, take 1`).
- `solicitarReprogramacion` **aplica inmediatamente** el cambio de
  `fechaVencimiento` y crea `Aprobacion` (REPROGRAMACION_CUOTA) en PENDIENTE
  + `EfectoProvisional` con snapshot para reversión. Es un efecto provisional:
  si se aprueba queda; si se rechaza, `rechazarReprogramacion` revierte la
  fecha y el RegistroVisita.
- **Quién**: cobrador (su ruta), supervisor, oficina. Cierre pendiente exige
  `fechaOperativaRuta` y jornada en PENDIENTE_CIERRE.
- **Límites por frecuencia** (`limiteDias`): SEMANAL ≤6, QUINCENAL ≤14,
  MENSUAL ≤30, DIARIO ≤8 días hacia adelante; nunca hacia atrás
  (`diasDesdeHoy < 0` rechazado). La regla declarada: la cuota reprogramada
  no debe pasar del período en curso.
- **Domingo**: la nueva fecha se guarda tal cual (mediodía Bogotá); la
  cobranza ocurrirá en la siguiente jornada operativa porque la proyección
  compara `<=` y el domingo no tiene jornada.
- **Vencimiento original**: se conserva en `datosSolicitud.fechaVencimientoOriginal`
  y en el snapshot del efecto provisional; `fechaVencimiento` se **sobrescribe**
  (no es PRORROGADA, es reprogramación — no usa `fechaVencimientoProrroga`).
- **Cuota ya pagada**: se rechaza ("La cuota ya fue pagada"). Cuota parcial:
  el DTO no la excluye; queda PENDIENTE/APARTE según estado.
- **Meta/productividad**: la cuota reprogramada sale de la jornada del día
  (su fecha efectiva se mueve) y entra en la del día destino. La visita del
  día original queda `reprogramado`.
- **Mora/riesgo**: la mora se calcula sobre `fechaVencimientoProrroga ??
  fechaVencimiento` — como la reprogramación pisa `fechaVencimiento`, la mora
  **se recalcula desde la nueva fecha** (el incumplimiento histórico de la
  fecha vieja no se conserva salvo en auditoría/snapshot). [COMPORTAMIENTO;
  confirmar con empresa si es deseado]
- **Reprogramar una cuota de cliente ausente**: permitido; son gestiones
  independientes del mismo día (upsert por cliente+fecha).
- **Pago antes de la nueva fecha**: el pago aplica normal; la cuota queda
  PAGADA/PARCIAL y la fecha ya no importa.
- **Reincumplimiento**: vuelve a ser cobrable en su fecha efectiva y entra en
  la proyección de ese día.
- **Autorización**: el cobrador/supervisor puede solicitar; queda PENDIENTE
  para aprobadores (ADMIN/COORDINADOR/SUPERVISOR) — efecto provisional ya
  aplicado, reversible si rechazan.
- **Costos**: no hay costo automático en reprogramación de cuota. Los costos
  manuales son de **prórroga** (`montoInteres` autorizado, ver §8).
- **Corrección**: rechazo de la aprobación revierte fecha y visita.
- **Offline**: se encola como operación; `idempotencyKey` evita doble
  aplicación al sincronizar (`aprobacionExistente.idempotentReplay`).

## 8. Prórrogas (PRORROGA_PAGO) — distintas de reprogramar

- **Prórroga** = conceder días de gracia sobre una cuota **vencida** con
  posible **cargo de interés autorizado manualmente** (`montoInteres`).
- Flujo: solicitud (`TipoAprobacion.PRORROGA_PAGO`, decisiones
  PRORROGAR / ASIGNAR_MORA / DEJAR_QUIETO) → aprobación →
  `approvePaymentExtension`: crea `ExtensionPago`, marca cuotas vencidas del
  crédito como PRORROGADA con `fechaVencimientoProrroga = nuevaFecha`, suma
  `montoInteres` a `monto`/`montoInteresMora`/`saldoPendiente` de la cuota
  del cargo, extiende `fechaFin` del préstamo si aplica.
- **Reprogramar** = mover la fecha de una cuota futura/pendiente sin cargo
  ni aprobación económica (solo revisión de la solicitud).
- Reversión: `reversarCargoProrroga` (solo administración) revierte el cargo;
  requiere que no haya interés de mora ni prórroga cobrada.
- La fecha efectiva de la cuota PRORROGADA es `fechaVencimientoProrroga`; la
  mora y la ruta la usan.

## 9. Mora y riesgo

- **Mora operativa** (`calcularDiasMoraOperativos`): días de atraso de la
  cuota impaga más antigua, partiendo del vencimiento efectivo (prórroga si
  existe). En créditos **DIARIO** no cuenta domingos (forma cerrada, sin
  bucle). Devuelve 0 si vence hoy o después.
- **Proceso automático**: `MoraService` corre al arrancar en producción y a
  diario (`procesarMoraDiaria`): marca cuotas vencidas, pasa préstamos a
  EN_MORA, recupera los que vuelven a estar al día, recalcula `nivelRiesgo`
  del cliente y notifica subidas de nivel (`nivelMoraNotificado`).
- **Riesgo crediticio del cliente** (`Cliente.nivelRiesgo`, enum
  VERDE/AMARILLO/ROJO/LISTA_NEGRA): **sí se deriva de los días de mora** —
  el proceso diario escribe `nivelRiesgoPorDias(diasMoraMax)`
  (VERDE 0-2, AMARILLO 3-7, ROJO ≥8) en `mora.service.ts` (~302 y ~633).
  `LISTA_NEGRA` es manual (archivar cliente) y el proceso de mora salta a
  los clientes en lista negra. El campo `puntaje`/`score` es una métrica
  de pantalla distinta (puntaje base ± ajustes por mora y pagos recientes,
  calculada al listar) y **no** alimenta `nivelRiesgo`. Ojo: el encabezado
  de `clasificacion-de-mora.ts` dice que el riesgo crediticio «sale del
  puntaje y del historial, no de los días» — ese comentario está
  desactualizado respecto a `mora.service.ts`. Además el expediente
  (`situacion-financiera-cliente`) devuelve `nivelRiesgoPorDias` calculado
  en vivo desde las cuotas, no el campo guardado: dos fuentes del mismo
  concepto (guardado vs derivado) coexisten.
- **Prioridad de cobranza** (frontend `riesgo-obligacion.ts`): combina días
  y número de cuotas impagas (ROJO con ≥8 días O ≥3 cuotas). Distinta de las
  dos anteriores.
- **Antigüedad de cuenta vencida**: días desde `fechaFin` del crédito
  (plazo entero terminado), calendario completo, con escala 30/60/90 para
  lectura contable. Distinta de la mora operativa.
- **Cuentas en Mora vs Cuentas Vencidas**: mora = cuota impaga con días de
  atraso (operativa); vencidas = créditos cuyo plazo `fechaFin` ya pasó.
  Módulos distintos con funcionalidades distintas (gestión vs castigo/
  provisión).
- Ausencias **no** afectan mora ni riesgo (no tocan fechas ni saldos).
  Reprogramaciones y prórrogas **sí** mueven la fecha efectiva y por tanto
  la mora se recalcula.

## 10. Rutas, jornadas, metas y productividad

### Jornada

- **Activación** (`activarRutaHoy`): manual, por cobrador/oficina, una vez
  al día. Crea transacción `ACTIVACION_RUTA` en la caja RUTA y upsert de
  `RutaJornada` ABIERTA. Prohibido en domingo. Jornadas ABIERTA de días
  anteriores pasan a PENDIENTE_CIERRE automáticamente al activar.
- **Cierre ordinario**: el cobrador cierra su jornada del día (flujo de
  cierre con cuadre de caja). Si quedan pendientes/ausentes/descuadre, el
  sistema puede dejarla en PENDIENTE_CIERRE.
- **Cierre pendiente**: jornada que quedó sin cerrar (estado
  PENDIENTE_CIERRE; las ABIERTA de días anteriores se convierten solas al
  consultar/activar). **Activar la jornada de hoy NO se bloquea**: la
  activación responde con advertencia `cierrePendienteAnterior`
  (routes.service.ts ~586-600). **Registrar visitas, pagos, ausencias y
  reprogramaciones durante el día tampoco se bloquea.** Lo que se bloquea
  es **cerrar** la jornada actual: `assertPuedeCerrarJornadaActual` lanza
  `RUTA_ANTERIOR_PENDIENTE_CIERRE` para COBRADOR/SUPERVISOR; los roles de
  oficina (ADMIN/SUPER_ADMIN/COORDINADOR) pasan porque pueden regularizar.
  El cierre viaja por websocket → `notificaciones.gateway.ts` (~195).
- **Regularización** (`cerrarJornadaRegularizada`): solo
  ADMIN/SUPER_ADMIN/SUPER_ADMINISTRADOR/COORDINADOR
  (`assertPuedeRegularizarJornada`). Cierra jornadas PENDIENTE_CIERRE
  poniéndolas REGULARIZADA, sin transacción financiera nueva; soporta
  **varias pendientes a la vez** (se procesan en orden ascendente).
  **Exige observación escrita** si hubo obligaciones/visitas sin gestión
  o ausencias (`cierreAdministrativo`); el incumplimiento de meta por sí
  solo NO la exige — decisión documentada en routes.service.ts ~3663-3685. Si ni siquiera
  existe `RutaJornada` pero hay cierre detectado, la crea en
  PENDIENTE_CIERRE y la regulariza.
- **Anular ausencia**: implementado — `DELETE
  /routes/:id/clientes/:clienteId/visita?fechaOperativa=`, solo
  ADMIN/COORDINADOR/SUPER_ADMIN (mismo permiso que regularizar), solo si
  el estado es `ausente`, con auditoría `ANULAR_AUSENCIA`. El cliente
  vuelve a contar como pendiente en esa jornada. Conectado en las tres
  vistas del cierre pendiente (`canAnularAusencia` = roles de oficina).

### Meta del día y del período

- **Meta del día por visita** (`computeMetaOperativaVisita` /
  `computePendienteOperativoPrestamo`): `pendiente exigible + lo ya
  recaudado hoy`, por cuota objetivo. No es solo el pendiente: si fuera
  solo pendiente, cada abono achicaría la meta y la efectividad saldría
  inflada.
- **Meta del período** (`computeMetaRecaudoPeriodo`, meta-recaudo.ts): una
  pasada por cuota, `monto - pagadoAntesDelPeriodo`, fecha efectiva ≤ fin
  del período (acumulativa, sin piso inferior). **No se suma jornadas ni
  periodos**: una cuota impaga declara la misma meta cada día — es la
  obligación de antes de cobrar, no un acumulado.
- **Ausente**: su obligación sale de la meta del día (`metaPendiente=0`).
- **Reprogramado**: la cuota sale de la jornada original (fecha movida) —
  la meta del día baja y la del día destino sube.
- **Eficiencia/cumplimiento** = recaudo ÷ meta × 100 (`computeEficienciaRecaudo`);
  `null` ("Sin meta") si meta = 0, nunca 0%. No se recorta al 100%: recaudar
  de más es un hecho real.
- **Efectividad vs productividad vs cumplimiento** (ver §10 y la sección de
  preguntas respondidas): en la industria de cobranza son tres conceptos
  distintos — productividad = volumen de gestiones, efectividad =
  recaudo/meta, cumplimiento = promesas honradas. En el código solo existe
  el cociente recaudo/meta; los contadores de gestionados/pendientes/
  ausentes son el proxy de productividad. No hay entidad de promesa de pago,
  así que "cumplimiento" no está modelado.

### Cierre y cuadre

- Al cerrar se consolida: meta, recaudo operativo, efectividad, clientes
  gestionados/pagaron/ausentes/pendientes, saldo al cierre de la caja ruta,
  gastos. Se genera `CIERRE_RUTA` y, si hay descuadre, `DEUDA_COBRADOR`
  (lo que el cobrador queda debiendo: saldo en caja + faltantes), ambos
  idempotentes por día (`actualizarDeudasJornadaPendiente` los crea o
  actualiza, y borra la deuda si ya no hay descuadre).
- El dinero pendiente de entregar queda en la caja RUTA; el cuadre se hace
  contra el saldo físico declarado.

## 11. Caja y contabilidad

- `Caja` tipo PRINCIPAL (oficina) y RUTA (una por ruta). Movimientos =
  `Transaccion` (INGRESO/EGRESO/TRANSFERENCIA) con `creadoPorId` = actor real.
- `tipoReferencia` documenta el origen: ACTIVACION_RUTA, CIERRE_RUTA,
  DEUDA_COBRADOR, PAGO, GASTO, GASTO_PROVISIONAL, VENTA, etc.
- Gastos: `Gasto.cobradorId` = cobrador de la ruta (contexto); el actor real
  se resuelve desde la transacción EGRESO (`registradoPor`).
- Asientos contables vía `ledger.service.ts`; las ventas de contado mueven
  inventario y caja.
- Arqueos (`ArqueoCaja`): `responsableId`, `creadoPorId`, `recibidoPorId` —
  tres personas distintas, modelo ejemplar de atribución.

## 12. Permisos (resumen verificado)

- Cobrador: solo su ruta (`assertCollectorOwnRoute`); registra visitas,
  pagos, gastos, solicitudes de reprogramación/prórroga; activa y cierra su
  jornada.
- Supervisor: rutas que supervisa; puede registrar gestión en ellas.
- Coordinador/Admin: cualquier ruta; aprueban solicitudes; regularizan
  jornadas pendientes.
- Contador: caja, gastos, reportes financieros.
- Punto de venta: ventas de contado.
- `assertPuedeRegularizarJornada` y `assertPuedeCerrarJornadaActual`:
  regularizar/cerrar jornada ajena = solo ADMIN/COORDINADOR.

### Roles efectivos verificados (decoradores `@Roles`)

| Endpoint | Roles permitidos |
|---|---|
| `POST /sales/cash` (venta de contado) | SUPER_ADMINISTRADOR, ADMIN, COORDINADOR, SUPERVISOR, CONTADOR, PUNTO_DE_VENTA — **NO COBRADOR** |
| `GET /sales/cash` | los mismos |
| `POST /loans` (crear crédito) | SUPER_ADMINISTRADOR, ADMIN, COORDINADOR, COBRADOR, SUPERVISOR, PUNTO_DE_VENTA — **NO CONTADOR**; PUNTO_DE_VENTA solo `tipoPrestamo=ARTICULO` |
| `POST /loans/simular` | mismos que crear (sin CONTADOR) |

La empresa aclaró que existe una **matriz de permisos** que define quién
hace qué: se decidió **conservar estas restricciones** tal cual (el
cobrador no registra ventas de contado y el contador no crea créditos).
`creadoPorId` = quien registra; no hay campo vendedor separado (confirmado
por la empresa).

## 13. Operación offline

- PWA con IndexedDB local (`lib/offline/offlineDb.ts`). Copia local de
  `clientes` y `prestamos` (almacenes pesados) se baja automática solo para
  COBRADOR, SUPERVISOR y COORDINADOR; para oficina es bajo demanda
  (`politica-de-sincronizacion.ts`). Almacenes pequeños (rutas, productos,
  cajas, usuarios) van para todos.
- Operaciones offline se encolan en `offline-queue` selladas con el
  `userId` de la sesión; `syncManager.processQueue` las reordena
  **cronológicamente** (una creación sube antes que lo que la referencia).
- Al sincronizar se reejecutan contra los mismos endpoints; la idempotencia
  está en backend (`idempotencyKey`, upserts por claves únicas,
  `estadoSincronizacion` en entidades).
- Conflictos que no se resuelven solos quedan en `sync-conflicts`
  (report-failed / listado) para resolución manual.
- **Vigencia offline — verificado** (`payments/ventana-de-sincronizacion.ts`):
  `OFFLINE_SYNC_MAX_DAYS` (defecto **7 días calendario**, configurable por
  env, validado en `env.validation.ts`) acota **solo la fecha efectiva de
  un pago que llega de un dispositivo sin señal**. La clasificación es por
  rol (`clasificarFechaEfectiva`):
  - `EN_LINEA`: sin fecha efectiva o fecha de hoy/futura → la pone el servidor.
  - `OFFLINE_SINCRONIZADO`: cobrador (rol sin `ROLES_QUE_ELIGEN_FECHA_EFECTIVA`)
    con fecha efectiva de hasta 7 días atrás → se acepta; es la razón de ser
    del modo sin señal. **No hay pérdida de dinero legítimo**: un pago de
    hace 6 u 8 días no se descarta.
  - `FUERA_DE_PLAZO` (>7 días, rol cobrador): **no se pierde** — el endpoint
    responde 400, el `syncManager` del teléfono lo manda a
    `POST /sync-conflicts/report-failed` con el payload completo y queda
    PENDIENTE para que un administrador lo revise y autorice.
  - `ADMINISTRATIVO_RETROACTIVO`: roles autorizados que sí eligen fecha
    efectiva pueden registrar cualquier fecha pasada, sin plazo.
  - Esto es **antigüedad de la operación**, no vigencia de los datos
    descargados ni de la sesión: la copia local de clientes/préstamos se
    refresca por lotes con cursor (`cursor-cartera.ts`,
    `descarga-por-lotes.ts`, `politica-de-sincronizacion.ts`) y no tiene
    caducidad propia; la sesión es la del JWT. "El servidor gana" significa
    que al sincronizar, si una operación entró en conflicto, la resolución
    manual en `sync-conflicts` decide — el registro local no pisa datos
    del servidor silenciosamente.

## 14. Atribución de acciones (quién hizo qué)

Patrón verificado en todo el sistema: el campo "de quién es" suele ser el
**asignado** (cobrador de la ruta, vendedor del punto de venta) y el actor
real vive en `creadoPorId`/`solicitadoPorId`/`aprobadoPorId`/`registradoPorId`.
Estado tras las correcciones de esta sesión:

| Registro | Asignado | Actor real expuesto como |
|---|---|---|
| Pago | `Pago.cobradorId` (ruta) | `registradoPor` (vía Transaccion) |
| Reversión de pago | — | `revertidoPor` (`ReversionPago.creadoPorId`) |
| Gasto | `Gasto.cobradorId` (ruta) | `registradoPor` (vía Transacción EGRESO) |
| RegistroVisita | `cobradorId` (ruta) | `registradoPorId`/`registradoPorVisita` |
| Comprobante transferencia | `Multimedia.subidoPorId` | `actor.id` (corregido) |
| Aprobaciones | — | `solicitadoPorId`/`aprobadoPorId` |
| Arqueo | `responsableId` | `creadoPorId`/`recibidoPorId` |
| Préstamo/cliente | `creadoPorId` | = actor |
| Asignación de ruta | — | **`RegistroAuditoria`** con acciones `ASIGNAR_CLIENTE_RUTA`, `REMOVER_CLIENTE_RUTA`, `TRASLADAR_CLIENTE` y `TRASLADAR_PRESTAMO` (routes.service.ts ~2620/2740/2870/3020): `usuarioId`+`rolUsuario` del actor del JWT, fecha, ruta origen/destino en `valoresAnteriores`/`valoresNuevos`, créditos afectados (`creditosAsignados`/`creditosRemovidos`/`prestamoId`). `AsignacionRuta` derivada de préstamos (`sincronizar-asignaciones.ts`) no tiene columna de actor propia: la trazabilidad vive en auditoría. **No se inventaron responsables históricos.** |
| Venta de contado | `Transaccion.creadoPorId` | = registrador; la empresa confirmó que no se necesita separar vendedor de registrador |

## 15. Invariantes financieros

- Dinero siempre en `Prisma.Decimal`; comparaciones de día por clave Bogotá.
- Pagos nunca se borran: se revierten (`ReversionPago`, `EfectoProvisional`
  con snapshot antes/después).
- Una obligación se cobra una vez por jornada; los abonos son acumulativos
  (`montoPagado`, `DetallePago` por aplicación).
- La meta nunca se achica con el recaudo del día (suma lo ya recaudado).
- El cierre de caja es idempotente por día y re-calculable.
- Nada se elimina: préstamos/cuotas usan `eliminadoEn`, estados terminales,
  auditoría en `RegistroAuditoria`.

---

## Respuestas condensadas a las preguntas del encargo (secciones 3-14)

### 3. AUSENTE

1. **Roles**: cobrador (su ruta), supervisor (sus rutas), oficina
   (coordinador/admin) — lo decide la UI por permisos; el backend solo
   exige `assertCollectorOwnRoute` para cobradores.
2. **Pantallas**: VistaCobrador, SupervisorCobroView, vista de ruta admin
   (`ruta-client`), y modal de cierre pendiente.
3. **Nivel**: cliente dentro de ruta+fechaVisita (no por crédito/cuota).
4. **Varios créditos**: la gestión es del cliente; todos sus créditos de esa
   ruta quedan fuera de la meta del día.
5. **Créditos en distintas rutas**: cada ruta/jornada tiene su propio
   RegistroVisita; ausentar en una no afecta la otra.
6. **Alcance**: todas las obligaciones del cliente en esa jornada/ruta.
7. **Varias en el día**: upsert único por día — no duplica.
8. **Observación**: no se exige nota para marcar ausente; sí se exige
   observación al regularizar una jornada con ausentes.
9. **Corrección**: "Anular ausencia" en el modal de cierre pendiente
   (endpoint dedicado para roles de oficina); no hay deshacer genérico.
10. **Registrado por**: `cobradorId` = cobrador de ruta;
    `registradoPorId` = actor real (agregado esta sesión).
11-12. **Offline**: sí, por la cola offline; sincroniza por los mismos
    endpoints con idempotencia.
13. **Ausente que paga después**: la visita pasa a `pagado`/`PAGO_REGISTRADO`
    y el pago exceptúa la exclusión de meta.

### 3.2 Metas y productividad

14. Meta del día = Σ por crédito de (pendiente exigible + recaudado hoy) de
    la cuota objetivo. 15-17. Existe meta original del período
    (`computeMetaRecaudoPeriodo`) y meta operativa del día; el día se
    recalcula, el período es una pasada por cuota (no acumulado).
18-19. Al marcar ausente se excluye **toda la meta operativa del cliente
    ese día** (todas sus cuotas exigibles de la ruta), no solo una cuota.
20-22. Cumplimiento/efectividad = recaudo ÷ meta; al bajar la meta sube el
    porcentaje — es el incentivo documentado de la gestión.
23. En código: efectividad y cumplimiento usan la misma fórmula; productividad
    como métrica separada no está formalizada. [PENDIENTE]
24. Todos ausentes → meta 0 → eficiencia "Sin meta" (null, no 0%).
25-27. Ausente que paga o abona: la visita pasa a pagado/abono y entra al
    recaudo; la exclusión se revierte vía `clientesConPagoOperativoHoy`.
28. Anti-doble-descuento: el upsert por día + la excepción de pagos del día.
29. Protección: unicidad por día y pertenencia a ruta; sin tope de ausencias.
    [PENDIENTE si la empresa quiere alerta de abuso]

### 3.3 Efectos financieros

30-37. AUSENTE **no** modifica saldo, mora, capital, vencimientos ni riesgo;
    solo cambia el tratamiento operativo del día (fuera de meta y de los
    indicadores "operativos" de la jornada).
38-39. Las exclusiones de `estadisticas-listado`/`proyeccion-visitas`
    representan la **cartera operativa cobrable de la jornada**, no la total.
40. El cliente vuelve solo al día siguiente (la proyección no consulta
    ausencias previas).

### 4. REPROGRAMAR

Ver §7. Resumen: cuota individual, efecto provisional reversible, límites
6/14/30/8 días por frecuencia, piso en período en curso, autorreversible por
rechazo, sin costo económico automático, offline con idempotencyKey.
Domingo: la fecha se conserva y se cobra en la siguiente jornada.
Reprogramar cuota de ausente: permitido. Mora se recalcula desde la nueva
fecha (vencimiento sobrescrito, no prórroga).

### 5. Cierre y regularización

Ver §10. Cierre ordinario (cobrador, su jornada), cierre pendiente
(jornada sin cerrar que bloquea la siguiente), regularización (oficina,
REGULARIZADA, exige observación si hubo pendientes/ausentes). La meta
incumplida NO exige observación; lo que quedó sin gestionar sí.
Responsable del cierre: transacción en caja + `cerradaEn`; de la
regularización: `regularizadaPorId`. Al cerrar se consolidan meta, recaudo,
efectividad y se generan CIERRE_RUTA/DEUDA_COBRADOR. No hay reapertura;
correcciones van por regularización o ajustes administrativos.
Jornada nueva con anterior pendiente: bloqueada hasta regularizar
(`assertPuedeCerrarJornadaActual`).

### 6. Módulo de cobranza

Acciones del cobrador: activar jornada, pago, abono, ausente, reprogramar
(solicitud), prórroga (solicitud), gastos, transferencias/comprobantes,
estado de cuenta (EstadoCuentaModal — consulta de cuotas/pagos/historial
del cliente, **no duplica nada: es la ficha de cuenta del cliente en el
momento de la visita**), expediente (DetallePrestamo), cierre de jornada,
sincronización offline. Cada una genera Transacción/RegistroVisita/
Aprobacion/EfectoProvisional según el caso.

### 7. Pagos desde oficina

1-3. El pago entra a la caja correspondiente y suma al recaudo del día de
    la ruta del cliente; la **meta del cobrador no se achica** (la meta es
    la obligación de antes de cobrar). Productividad/efectividad del
    cobrador: el recaudo cuenta donde está asignado el crédito.
4-6. El dinero va a la caja del contexto (oficina o ruta); en reportes
    figura como recaudo del día de esa ruta.
7-9. Antes de la visita: la obligación sigue en la jornada y el pago la
    salda (visita queda pagada). Después de ausente: se exceptúa la
    exclusión. Después de reprogramación: aplica a la cuota en su estado
    actual.
10. Créditos en varias rutas: cada pago se imputa a su crédito/ruta.
11. Reportes históricos usan `registradoPor` (quién) y `cobradorId` (de
    quién es la ruta).
12. Comisiones/remuneración: **no hay módulo de comisiones**; si existiera
    sería sobre recaudo de ruta. [PENDIENTE]
13-14. El actor que registra se conserva en `Transaccion.creadoPorId` y en
    `Pago.registradoPor` tras aprobación de transferencia (la aprobación es
    un paso separado que no reescribe el registro) y tras sync offline
    (el actor viaja en la operación encolada).

### 8. Indicadores

Ver §10 y `meta-recaudo.ts` (definición canónica). Puntos clave:
meta de período ≠ suma de metas diarias ≠ suma de periodos; eficiencia null
sin meta; cartera operativa vs asignada; efectividad = recaudo/meta.
Indicadores con mismo nombre y distinta fórmula: `efectividad` y
`cumplimiento` usan el mismo cociente; `mora operativa` (días de cuota) ≠
`antigüedad de cuenta vencida` (días de plazo) ≠ `riesgo crediticio`
(ver §9). No unificar sin confirmar.

### 9. Frecuencias

Ver §2 y §4. Las cuatro frecuencias comparten la maquinaria; difieren en
cadencia de cuotas, límite de reprogramación y conteo de mora (DIARIO excluye
domingos). Festivos laborables: la proyección no descuenta festivos — se
cobra el día que vence si hay jornada (los domingos no hay; un festivo de
entre semana sí hay jornada normal). [COMPORTAMIENTO: no hay calendario de
festivos en código]

### 10. Mora y riesgo — ver §9. Umbrales confirmados intactos.

### 11. Offline

Ver §13. Acciones offline: toda la operación de ruta del cobrador (pagos,
abonos, ausencias, reprogramaciones, gastos, cierre). Datos: copia de
cartera por lotes + cola de operaciones sellada por usuario. Conflictos:
idempotencyKeys + estadoSincronizacion + sync-conflicts para los manuales.
Orden: cronológico en syncManager. Duplicados: claves únicas +
idempotencia. Cambios de ruta/admin: el servidor gana; el offline reconcilia
al sincronizar.

### 12. Revisión del trabajo reciente

- La eliminación de AUSENTE fue **revocada y restaurada** (sección 1 del
  encargo): modal, handlers, servicio, backend y cierre pendiente están de
  vuelta. REPROGRAMAR nunca se tocó y permanece íntegro.
- Correcciones de atribución (`registradoPor`, `revertidoPor`,
  `registradoPorVisita`, `subidoPorId`) **añaden** información; no cambian
  reglas financieras ni indicadores.
- El bug del historial (jornada no activada mostraba clientes en cero) se
  corrigió distinguiendo "sin jornada" de "jornada sin visitas" — no altera
  datos, solo presentación.
- Nada de lo corregido elimina funcionalidades ni cambia reglas de negocio.

---

## Preguntas respondidas por la empresa (2026-12)

1. **Productividad / efectividad / cumplimiento**: la empresa no tiene una
   definición propia; es un concepto de la industria de cobranza. Referencia
   externa (ICM Credit, Kleva, FasterCapital): **productividad** = volumen de
   actividad (contactos/gestiones realizados), **efectividad** = conversión de
   esa actividad en resultado (recaudo recuperado), **cumplimiento** =
   promesas/compromisos pactados que se honran. En Credisur hoy solo existe
   el cociente recaudo/meta (efectividad) más los contadores de gestiones
   (proxy de productividad). No hay entidad de "promesa de pago", así que el
   cumplimiento como métrica no existe todavía. **Recomendación**: no unificar
   las fórmulas; documentar los tres conceptos y, si se quiere cumplimiento,
   modelar primero la promesa de pago. Ver §10.
2. **Alerta de abuso de ausencias**: la empresa cree que existe una alerta.
   Lo que SÍ existe: (a) la alerta **CLIENTE_NO_UBICADO**
   (`alertas-clientes.service.ts`) — reporte manual con evidencia que
   notifica a supervisores/coordinadores; no es automática ni cuenta
   ausencias. (b) La **observación obligatoria** al regularizar una jornada
   con ausencias. (c) Los ausentes **cuentan en los KPIs del cierre** y
   reportes, haciendo visible el patrón. No existe un contador de "ausencias
   repetidas del mismo cliente" ni una alerta automática de abuso.
3. **Vendedor ≠ registrador**: confirmado por la empresa — cualquier rol
   puede registrar una venta de contado (el punto de venta es el designado,
   pero no exclusivo). El comportamiento actual (`creadoPorId` = quien
   registra) es el correcto; no se requiere campo de vendedor separado.
4. **Quién asignó la ruta**: la empresa pidió registrarlo "por si acaso".
   → **Implementado**: las cuatro operaciones de asignación/traslado
   escriben `RegistroAuditoria` con el actor autenticado, fecha, ruta
   origen/destino y créditos afectados (ver §14).
5. **Mora tras reprogramación**: confirmado — si se reprogramó, la fecha
   nueva es la que manda. El comportamiento actual es el correcto.
6. **Reapertura de jornada**: la empresa confirma que la regularización es el
   mecanismo para ese caso. No se necesita reapertura.

## Preguntas técnicas aún abiertas

- **Definición formal de productividad** si la empresa quiere medirla como
  métrica separada (hoy solo hay proxy: clientes gestionados vs programados).
- **Caso Johan Arroyo Rivas** (expediente con clasificación inesperada):
  causa probable = conviven tres clasificaciones (ver matriz §16.2) y el
  expediente deriva `nivelRiesgoPorDias` en vivo mientras otras pantallas
  usan prioridad de cobranza o el campo guardado. Sin el dato del cliente
  no se puede confirmar cuál difirió; queda como posible defecto de
  consistencia entre pantallas, no de umbral.

---

## 16. Validación secciones 1-14 (segunda revisión)

### 16.1 Restauración de AUSENTE — verificada por git

`git status`/`git diff HEAD` en frontend: `AusenteModal.tsx`,
`VistaCobrador.tsx`, `CierrePendienteDetalleModal.tsx`,
`FinalizarRutaModal.tsx` y `services/rutas-service.ts` son **idénticos a
HEAD** (la eliminación nunca se commiteó; restaurar = diff cero). El único
archivo modificado en `components/rutas` es `RutaHistorialOperativo.tsx`
(el fix del día sin jornada, intencional). Backend: no queda ningún
`BadRequest` contra `ausente` en `registrarVisita`; el endpoint recibe
`estadoVisita` libre. **«Anular ausencia» quedó implementado** en la
revisión siguiente (endpoint `DELETE .../visita` + botón conectado en las
tres vistas, roles de oficina, auditoría `ANULAR_AUSENCIA`).

### 16.2 Matriz de riesgo / mora / prioridad

| Indicador | Qué mide | Fuente | Umbrales | Finalidad | Consumidores |
|---|---|---|---|---|---|
| Mora operativa (`diasMora`) | Días de atraso de la cuota impaga más antigua (vencimiento efectivo; DIARIO sin domingos) | `calcularDiasMoraOperativos` | continuo | base de todo | todas las vistas de ruta y cliente |
| Banda fina `nivelDeMora`/`bandaDeMora` | mora agrupada | `common/clasification-de-mora.ts` (backend) + espejo frontend | ≤0 mínimo; 1-2 leve; 3-4 precaución; 5-7 moderado; ≥8 crítico. Agrupación: medio 1-4, alto ≥5 | distintivo por fila y tarjetas | listado de clientes (`nivelMora`, `bandaMora`), estadísticas |
| `Cliente.nivelRiesgo` (guardado) | riesgo crediticio grueso | escrito por `MoraService` diario = `nivelRiesgoPorDias(diasMoraMax)`; VERDE default, LISTA_NEGRA manual | VERDE 0-2, AMARILLO 3-7, ROJO ≥8 | campo del expediente/listados | clientes.service listado, reports |
| `nivelRiesgoPorDias` (derivado) | lo mismo, en vivo | `situacion-financiera-cliente` desde cuotas | idénticos | expediente del cliente (no depende del proceso diario) | ficha de cliente |
| Prioridad de cobranza | días **+ número de cuotas** impagas | `riesgo-obligacion.ts` (`nivelDePrioridadDeCobranza`) + ratio montoVencido/cuota + `riesgoFuente` backend | LEVE ≥1d/≥1c; PRECAUCION ≥4d/≥2c; ROJO ≥8d/≥3c; LISTA_NEGRA ≥15d/≥5c; ratio ≥1/2/3/5 | orden de gestión en ruta | VistaCobrador, Supervisor, historial, Mis clientes |
| `puntaje`/`score` | score crediticio de pantalla | `cliente.puntaje` base ± mora/pagos | 0-100 | columna "score" del listado | listado de clientes |
| Antigüedad cuenta vencida | días desde `fechaFin` (plazo terminado) | `differenceInDays` | escala 30/60/90 | cuentas vencidas/castigo | módulo Cuentas Vencidas |

**Contradicción resuelta**: el comentario de `clasificacion-de-mora.ts`
 («el riesgo crediticio sale del puntaje, no de los días») está
desactualizado — `mora.service.ts` escribe `nivelRiesgo` desde días de mora.
Las dos afirmaciones «VERDE 0-2 / AMARILLO 3-7 / ROJO 8+» y «leve 1-2 /
precaución 3-4 / moderado 5-7 / crítico 8+» **no se contradicen**: son la
misma escala de días en versión gruesa (3 bandas, para `nivelRiesgo` del
cliente) y fina (5 bandas, para el distintivo del listado).

### 16.3 AUSENTE con múltiples créditos — escenario sintético

Escenario: cliente con crédito A ($50.000 exigible) y B ($30.000) en Ruta A,
crédito C ($40.000) en Ruta B. Resultados **verificados en código**
(`routes.service.ts` ~1388-1440, ~1741-1760; `proyeccion-visitas.ts`
`buildObligacionesOperativas`/`resolveEstadoGestionPrestamo`):

| # | Evento | Resultado |
|---|---|---|
| 1 | Marcar AUSENTE en Ruta A | `RegistroVisita` único (ruta+cliente+día). La exclusión es **por cliente**: A y B salen de la meta operativa de Ruta A → **$80.000 excluidos**. |
| 2 | Crédito C en Ruta B | Intacto: otra ruta, otra jornada, otro registro. |
| 3 | Paga $50.000 del crédito A | `recaudoClienteHoy > 0` → la visita se lee como `pagado` → el cliente **reingresa completo**: A y B vuelven a la meta ($50k ya recaudado + $30k exigible de B). |
| 4 | Reincorporación | **No es solo A**: la gestión es por cliente, no por crédito. Pagar uno solo devuelve ambos a la meta. |
| 5 | Abono de $20.000 | Igual que pago: `recaudado > 0` reactiva la visita y devuelve A+B a la meta. |
| 6 | Pago desde oficina | Igual: cuenta como pago operativo del día (`origenGestion` nulo/oficina), mismo `clienteId`, mismo efecto. |
| 7 | Reprogramar solo crédito B | `solicitarReprogramacion` escribe `estadoVisita='reprogramado'` en el mismo upsert → sigue en la lista de exclusión (reprogramado también excluye). |
| 8 | Revertir el pago | La reversión quita el pago de `clientesConPagoOperativoHoy`; el `estadoVisita='ausente'` en BD nunca cambió (el flip a 'pagado' es solo en memoria) → **la exclusión vuelve**. Correcto. |
| 9 | ¿Sobrescritura indebida? | La visita es del cliente en la ruta; un pago de la ruta B no toca el registro de la ruta A. Pero dentro de la ruta A, pagar el crédito A "perdona" la ausencia del B en la meta — **posible defecto de granularidad** si la empresa esperaba exclusión por crédito. |
| 10 | Historial | `upsert` por (rutaId, clienteId, fechaVisita): **solo queda el último estado**; `registradoPorId` se sobrescribe. No hay historial de gestiones por visita. |

### 16.4 Cartera y metas — consumidores

- `montoMetaOperativa`/`saldoExigibleEnFechaOperativa`: pantallas de ruta
  (VistaCobrador, SupervisorCobroView, RutasPageView, historial,
  CierrePendienteDetalleModal, dashboards de ruta).
- `leerEstadisticasDeRutas` (encabezado del listado): `cobranzaHoy` =
  todos los pagos del día **sin filtrar por ruta ni excluir ausentes**;
  `metaHoy` = suma nominal de cuotas exigibles de todos los créditos
  (sin exclusión de ausentes). Son cifras globales, no operativas por ruta.
- `moraDelListado`: excluye ausentes del % de mora mostrado por ruta —
  es indicador operativo de la ruta, coherente con la interpretación.
- **Ningún indicador financiero global** (contabilidad, dashboard de
  cartera, reportes) consume la proyección operativa con exclusiones de
  ausentes. La interpretación "cartera operativa cobrable" es correcta.
- La meta del cierre se **reconstruye** en cada consulta (no se guarda
  foto); una corrección de pago posterior recalcula la jornada pendiente
  (`actualizarDeudasJornadaPendiente` es idempotente y re-escribe la
  DEUDA_COBRADOR si el descuadre desaparece).

### 16.5 Cierre pendiente vs regularización — verificado

- Activar el día siguiente: permitido, devuelve advertencia.
- Operar (visitas/pagos/ausencias/reprogramaciones) durante el día:
  permitido.
- Cerrar la jornada actual con anterior pendiente: bloqueado para
  COBRADOR/SUPERVISOR (`RUTA_ANTERIOR_PENDIENTE_CIERRE` vía gateway);
  oficina pasa.
- Varias pendientes: soportadas, se procesan en orden.
- Quién regulariza: ADMIN/SUPER_ADMIN/SUPER_ADMINISTRADOR/COORDINADOR.
- Observación: obligatoria si hay pendientes o ausencias (no por meta).
- Deuda del cobrador: se recalcula en cada consulta del cierre pendiente;
  se elimina si el descuadre desaparece.
- La jornada regularizada conserva su `fechaOperativa` y estado original
  pasa a REGULARIZADA — los resultados del día quedan en las transacciones
  y visitas, no se borran.

### 16.6 Reprogramación — concurrencia verificada

- Efecto provisional: la cuota se mueve **inmediatamente** al solicitar;
  `EfectoProvisional.rollbackData` guarda snapshot (fechaVencimiento
  original, registroVisita anterior, origenGestion).
- Al rechazar: valida que la cuota **siga con la fecha nueva**
  (`fechaActualIso !== rollbackData.fechaVencimientoNueva` → "fue
  modificada, requiere revisión manual") y que no esté PAGADA. Es una
  **validación de concurrencia optimista** — una aprobación vieja no
  puede pisar un vencimiento actualizado.
- Escenarios: pago total → cuota PAGADA → reversión bloqueada (correcto).
  Abono parcial → no toca fechaVencimiento → reversión permitida y el
  abono se conserva. Segunda reprogramación → la primera queda
  inconsistente y no puede revertirse (detectado por la validación).
  Prórroga posterior → `fechaVencimientoProrroga` es campo aparte; la
  reprogramación toca `fechaVencimiento` — conviven.
- Límites 6/14/30/8 días (semanal/quincenal/mensual/diario): la regla
  escrita en código es «no pasar del período en curso»; **no hay
  justificación empresarial documentada adicional** — quedan como
  decisión de negocio ya implementada, no se tocan.

### 16.7 Pagos de oficina — separación verificada

- Pago oficina en efectivo sobre crédito de ruta: `esCobroEnOficina` →
  `rutaId = prestamo.rutaId` → **sí suma al recaudo/meta/efectividad de la
  ruta** y reactiva visitas ausentes, pero el dinero entra a
  **CAJA-OFICINA**, no a la caja de la ruta del cobrador.
- Cobrador efectivo → caja de su ruta (lo que cuadra al cierre).
  Supervisor efectivo → su caja propia (tipo RUTA, responsableId=él, sin
  rutaId). No-efectivo → CAJA-BANCO.
- Conclusión: **recaudo de la ruta ≠ dinero físico del cobrador**. El
  primero mide cumplimiento de cartera; el segundo es lo que entrega.
  La separación existe en `Transaccion.cajaId`, no en el agregado de
  recaudo.
- Transferencia: nace como aprobación pendiente; el `creadoPorId` del
  pago conserva al registrador; al aprobar, el dinero va a CAJA-BANCO.
- Gastos de oficina sobre una ruta siguen el mismo patrón de caja por
  actor (EGRESO en la caja que corresponda).

### 16.8 Vigencia offline — verificado

Ver §13. `OFFLINE_SYNC_MAX_DAYS=7` solo acota la **fecha efectiva** de
pagos de cobrador sin señal; >7 días → 400 → `sync-conflicts` para
revisión manual (no se pierde). No aplica a vigencia de datos descargados
(eso es refresco por lotes sin caducidad) ni a la sesión (JWT).

### 16.9 Permisos de contado — verificado, sin cambios

Ver tabla en §12: `POST /sales/cash` admite todos los roles **menos
COBRADOR**; `POST /loans` admite todos **menos CONTADOR** (y
PUNTO_DE_VENTA solo artículos). La empresa aclaró que existe una **matriz
de permisos** que define los roles → estas restricciones son
**intencionales** y se conservan sin tocar.

### 16.10 Auditoría de asignaciones — implementado

`assignClient`, `removeClient`, `moveClient`, `moveLoan` escriben
`RegistroAuditoria` con actor del JWT dentro de la misma transacción;
etiquetas legibles en `actividad-legible.ts`; `CREAR_PRESTAMO` ahora
incluye `rutaId`. Además se implementó **Anular ausencia**
(`DELETE /routes/:id/clientes/:clienteId/visita?fechaOperativa=`, roles de
oficina, solo estado `ausente`, auditoría `ANULAR_AUSENCIA`) y se
conectaron el permiso `canAnularAusencia` y el handler en las tres vistas
del cierre pendiente. tsc limpio en ambos repos; suite backend 160/160
suites (las 3 que fallaban eran por esquema de BD de prueba desactualizado
— resuelto con `prisma db push` en las bases aisladas — y por dos
acciones de auditoría sin frase legible, ya agregadas).

### Preguntas empresariales — resueltas (2026-12)

1. **Granularidad de AUSENTE**: la empresa confirma **por cliente** — si un
   cliente tiene varios créditos no todos vencen el mismo día; la exclusión
   por cliente en la ruta es el comportamiento correcto. No se toca
   `RegistroVisita`.
2. **«Anular ausencia»**: la empresa pidió conservarlo "bien ubicado" →
   **implementado**: `DELETE /routes/:id/clientes/:clienteId/visita?fechaOperativa=`
   (solo ADMIN/COORDINADOR/SUPER_ADMIN, solo si el estado es `ausente`,
   con auditoría `ANULAR_AUSENCIA`); botón conectado en las tres vistas del
   cierre pendiente (`canAnularAusencia` = roles de oficina).
3. **Permisos**: la empresa aclaró que existe una matriz de permisos que
   define los roles → **se conserva la restricción actual** (COBRADOR no
   vende de contado, CONTADOR no crea créditos). No se amplió nada.
4. **Alerta de abuso de ausencias**: la empresa responde que "para eso está
   la mora" — el mecanismo de consecuencia ya existe (la ausencia no paga,
   la cuota vence, entra en mora y sube de nivel con notificación). **No
   se implementa alerta nueva.**
5. **Límites de reprogramación** (6/14/30/8 días): confirmados como regla
   empresarial. No se modifican.
6. **Productividad del cobrador**: la empresa pide "un solo lenguaje, una
   sola cosa". Recomendación registrada: la cifra única del cobrador es la
   **efectividad (recaudo ÷ meta del día)** — la meta ya incorpora qué
   tenía que cobrar; productividad (gestiones) queda como detalle de
   diagnóstico en el cierre, no como score aparte. "Cumplimiento"
   (promesas) requeriría modelar promesa de pago y hoy no existe; la
   reprogramación es lo más parecido pero no es una promesa. **No se
   construye módulo nuevo.**

## 17. Cobertura de auditoría transversal (encargo auditoría integral)

Regla transversal confirmada por la empresa: toda operación financiera,
administrativa, contable, operativa o de seguridad que represente un
cambio relevante debe quedar en `RegistroAuditoria` y ser visible en el
módulo de Auditorías. Tener `creadoPorId`/`actualizadoPorId` en el modelo
**no** sustituye el registro de auditoría.

### Infraestructura

- `AuditService.create` (`src/audit/audit.service.ts`): `usuarioId`
  opcional (procesos automáticos → `null` = operación del sistema),
  `rolUsuario` se persiste (rol congelado al momento de actuar), y las
  claves extra de `metadata` (motivo, notas…) se guardan en `cambios.metadata`
  — antes se descartaban en silencio.
- Dentro de transacciones Prisma se escribe directo con
  `tx.registroAuditoria.create` para que el evento comparta el destino de la
  operación (rollback ⇒ sin auditoría; éxito ⇒ con auditoría).
- `findAll`/`findAllPaginated` adjuntan `frase` y `tipo` (inglés/español de
  `actividad-legible.ts`) para que el frontend no duplique la tabla.
- `actividad-legible.ts` (FRASES) es obligatoria: la spec barre todo
  `accion: '...'` de `src/` y exige traducción. Las acciones nuevas de esta
  intervención ya tienen frase.

### Cobertura añadida en esta intervención

| Módulo | Operaciones ahora auditadas | Acción |
|---|---|---|
| Rutas | `registrarVisita` (transiciones AUSENTE/PAGADO/etc., con estado anterior en upsert), `activarRutaHoy`, `cerrarJornada`/CIERRE_RUTA (gateway, actor validado desde BD) | `VISITA_REGISTRADA`, `JORNADA_ACTIVADA`, `JORNADA_CERRADA`, `CIERRE_RUTA` |
| Sync offline | reporte de conflicto, resolución/descarte (actor = quien resuelve, no quien creó), eliminación | `SYNC_CONFLICT_REPORTADO/RESUELTO/DESCARTADO/ELIMINADO` |
| Auth | login exitoso/fallido, usuario inactivo, solicitud y fallo de recuperación, restablecimiento de contraseña | `LOGIN`, `LOGIN_FALLIDO`, `LOGIN_USUARIO_INACTIVO`, `RECUPERACION_*`, `CONTRASENA_RESTABLECIDA` |
| Configuración | cambio de auto-aprobación con valores anterior/posterior | `CONFIG_ACTUALIZADA` |
| Contabilidad | cajas (crear/editar/eliminar/cambio responsable), movimientos y transferencias, gastos (solicitud y registro), arqueos, recolección, solicitud de base, abonos a deuda de cobrador, apertura contable, migración ledger, reparaciones (centavos, saldos caja, inventario) | `CAJA_*`, `MOVIMIENTO_REGISTRADO`, `GASTO_*`, `ARQUEO_REGISTRADO`, `RECOLECCION_REGISTRADA`, `SOLICITUD_BASE_REGISTRADA`, `ABONO_DEUDA_REGISTRADO`, `APERTURA_CONTABLE_EJECUTADA`, `MIGRACION_LEDGER_APLICADA`, `REGULARIZACION_*`, `REPARACION_*` |
| Ventas | venta de contado (dentro de la tx, con producto/caja/importe) | `VENTA_CONTADO_REGISTRADA` |
| Inventario | crear/editar/eliminar/restaurar/ocultar artículos con stock y costos | `PRODUCTO_CREADO/ACTUALIZADO/ELIMINADO/RESTAURADO/OCULTADO` |
| Alertas | reporte de no ubicado (ya existía como visita), creación y resolución con motivo | `ALERTA_CLIENTE_NO_UBICADO/CREADA/RESUELTA` |
| Clientes | lista negra: acción corregida (`AGREGAR_LISTA_NEGRA`/`QUITAR_LISTA_NEGRA`), actor desde JWT (antes `agregadoPorId` venía del body = suplantable), retiro ahora auditado | `AGREGAR_LISTA_NEGRA`, `QUITAR_LISTA_NEGRA` |
| Aprobaciones | helper `auditarDecisionAprobacion`: aprobar/rechazar/confirmar/revertir por tipo (incluye REPROGRAMACION_CUOTA, préstamos y gastos provisionales, superadmin confirm/revert) con actor real, motivo y tipo | `APROBACION_APROBADA/RECHAZADA/CONFIRMADA/REVERTIDA` |
| Mora | cambios efectivos de `nivelRiesgo` (proceso diario y recálculo tras pago) como evento de sistema (`usuarioId` null), solo cuando el nivel cambia; regreso masivo a VERDE auditado por cliente | `NIVEL_RIESGO_ACTUALIZADO` |
| Importaciones | confirmación de lote inventario/clientes-créditos (incluye integral y expediente histórico, con `origen`), reversión de lote (completo o parcial) y rechazo por validación | `IMPORTACION_*_CONFIRMADA`, `IMPORTACION_REVERTIDA`, `IMPORTACION_RECHAZADA` |
| Uploads | carga de archivo a Cloudinary con cliente/dni/tipo (metadatos, nunca el contenido) | `ARCHIVO_CARGADO` |
| Clientes (edición) | `PATCH /clients/:id` y `PUT /clients/:id` (edición integral) con valores anterior/posterior de los campos tocados y `archivosActivos`; actor del JWT con rol congelado | `ACTUALIZAR_CLIENTE` |
| Usuarios (seguridad) | `PATCH /users/:id/password` (admin fija la clave de un usuario) con actor y usuario afectado; la contraseña nunca se guarda | `CAMBIAR_CONTRASENA` |
| Aprobaciones — atomicidad | La decisión de aprobación/rechazo/confirmación/reversión se audita **dentro de la transacción del efecto** (`auditarDecisionAprobacion` recibe el `tx`): si el insert falla, efecto y auditoría revierten juntos; nunca queda una aprobación exitosa sin registro ni un registro de algo que no pasó. El rechazo "genérico" (sin efecto provisional) también lleva claim+auditoría en una sola tx | `APROBACION_*` |
| Mora — atomicidad por cliente | El cambio de `nivelRiesgo` y su `NIVEL_RIESGO_ACTUALIZADO` van en una transacción corta por cliente (`mora-nivel-riesgo.ts`), incluido el regreso masivo a VERDE (antes `updateMany` + auditorías sueltas). El proceso diario sigue sin transacción global por decisión medida | `NIVEL_RIESGO_ACTUALIZADO` |
| Auditorías — nombres | `findAll`/`findAllPaginated` resuelven `entidadNombre` por tipo de entidad (cliente con C.C., crédito `PRES-…`, pago, gasto, transacción, ruta, caja, cuota con su crédito, visita con cliente, jornada con ruta, alerta, lote de importación, conflicto de sync, aprobación por tipo). Lo irresoluble queda `null` y el frontend muestra el UUID | — |

### Frontend (app/admin/auditoria)

- La tabla y el modal muestran la **frase en español** (antes el enum en
  crudo `ACCION_EN_MAYUSCULAS`), con el enum como referencia secundaria.
- Eventos de sistema (`usuarioId` null) se muestran como **«Sistema»** —
  antes `r.usuarioId` null dejaba la fila en `null` y rompía `charAt`.
- El modal de detalle muestra el **nombre de la entidad**
  (`entidadNombre`) además del UUID en mono, y los Valores
  Anteriores/Nuevos/Cambios.
- Búsqueda incluye la frase; filtros/paginación sin cambios.
- La exportación Excel/PDF también resuelve `entidadNombre` por lote
  (`AuditService.exportAuditLog` → `conNombresDeEntidad`); la plantilla
  `auditoria.template.ts` tiene columna "Nombre Entidad"/"Nombre".

### Limitaciones conocidas

- Logout no se audita: el endpoint es `@Publico()` (solo borra la cookie;
  no hay estado que revertir y no siempre hay identidad autenticada).
- La reversión de un expediente histórico audita cada lote revertido
  (`IMPORTACION_REVERTIDA` ×2 si hay cartera+inventario); el cambio de
  estado del expediente en sí queda implícito en esos eventos.
- `findByUserId` no enriquece con `entidadNombre` (solo el listado
  paginado, `findAll` y la exportación).

### Confirmar / revertir revisiones del SuperAdmin (`confirmSuperadminAction`)

La pestaña de revisiones finales lista los `Aprobacion` en `RECHAZADO`
(<72 h). Dos acciones:

- **CONFIRMAR** (Eliminar): el rechazo queda definitivo, la aprobación pasa
  a `CANCELADO` y los efectos del rechazo se conservan.
- **REVERTIR** (Restaurar): la aprobación vuelve a `PENDIENTE` y, según el
  tipo, se deshace lo que el rechazo había aplicado:
  - `NUEVO_PRESTAMO`: exige un `EfectoProvisional` en `REVERTIDO`;
    `reaplicarPrestamoProvisionalRevertido` deshace la reversa completa
    (caja, asiento, stock, cuotas, asignación de ruta) y crea un nuevo
    efecto `PENDIENTE_REVISION` para la re-evaluación.
  - `NUEVO_CLIENTE`: solo limpia `estadoAprobacion`/`eliminadoEn` del
    cliente.
  - `PRORROGA_PAGO`, `BAJA_POR_PERDIDA`, `PAGO_TRANSFERENCIA`,
    `SOLICITUD_BASE_EFECTIVO` y `GASTO` no provisional: el rechazo no
    había movido dominio (o ya lo revirtió), así que restaurar basta.

  **No restaurables** (el backend los rechaza aunque la API se llame
  directo; el frontend ya ocultaba el botón):
  - `REPROGRAMACION_CUOTA`: su rechazo ya revirtió el efecto provisional;
    reintentar exige una solicitud nueva.
  - `GASTO` provisional: el rechazo ya aplicó deuda de cobrador o
    reintegro de caja, sin reversa automática.
  - `NUEVO_PRESTAMO` sin `EfectoProvisional` revertido (créditos legacy
    anteriores al mecanismo provisional): restaurarlo reactivaría el
    crédito sin re-descontar el stock que la reversión ya devolvió.

  En todos los casos el `comentarios` del rechazo se conserva en la
  aprobación restaurada y la decisión queda auditada
  (`APROBACION_CONFIRMADA`/`APROBACION_REVERTIDA`).

### Creación de solicitudes de aprobación auditada

`common/auditoria-solicitud.ts` (`auditarSolicitudAprobacion`) escribe
`SOLICITUD_APROBACION_CREADA` dentro de la misma transacción que crea la
`Aprobacion` (o con el cliente transaccional del llamador): solicitante,
rol, tipo, motivo (extraído de `datosSolicitud`) y entidad afectada.
Guarda idempotente por `accion + entidadId`: un reintento no duplica.
Aplicada en los 12 puntos de creación (préstamos, clientes, gastos,
transferencias, reprogramaciones, bases, reportes, reconciliación de
pendientes). Frase en `actividad-legible.ts`; la entidad `Aprobacion` se
muestra como "Solicitud TIPO" en el módulo.

### Edición de créditos cerrados y cuotas con historial

- **Corrección documental** (notas/observaciones): ya permitida en
  `PATCH /loans/:id` para cualquier estado — `motivoBloqueoPlan` solo
  bloquea campos financieros— y auditada como `ACTUALIZAR_PRESTAMO`. En
  el modal de edición el campo notas queda habilitado para admin aunque
  el crédito esté cerrado.
- **Reapertura autorizada**: `PATCH /loans/:id/reabrir-cerrado`
  (ADMIN/SUPER_ADMINISTRADOR, motivo ≥10) devuelve un crédito PAGADO o
  INCUMPLIDO a ACTIVO/EN_MORA según sus cuotas (`estadoDePlanEditado`),
  con `FOR UPDATE` + control de versión y auditoría
  `REABRIR_CREDITO_CERRADO` en la misma transacción. No mueve dinero:
  pagos, cuotas, saldos y asientos quedan intactos; la corrección
  financiera se hace después con `editarPlanAdministrativo`
  (simulación + huella + motivo + autorización de ajustes). PERDIDA usa
  `restoreLoan` (revierte castigo y stock). Frontend: el modal de edición
  muestra el bloque "Reabrir crédito" con motivo obligatorio.
- **Cuota con historial**: `PATCH /loans/:id/cuotas/:cuotaId` ya no
  exige cuota "limpia": corrige `fechaVencimiento` de cualquier cuota
  conservando identidad, `DetallePago`, prórroga y cargo de mora. Las
  cuotas PAGADA/PARCIAL/PRORROGADA conservan su estado; el estado de las
  demás se recalcula con la fecha efectiva (la prórroga manda). Créditos
  PAGADO/INCUMPLIDO admiten la corrección documental; PERDIDA requiere
  restauración previa. Fechas `AAAA-MM-DD` se interpretan como día
  Bogotá (`-05:00`), corrigiendo el off-by-one.
- **Corrección directa de la obligación de una cuota** (decisión
  empresarial, alternativa B): cuando el error está en la cuota y no en
  el pago, Admin/SUPER_ADMIN corrigen `montoCapital`/`montoInteres`/
  `montoInteresMora` de una cuota aunque tenga abonos legítimos, dentro
  del mismo editor administrativo (`correccionesCuotas` +
  `tratamientoExcedente` en `plan-administrativo`, simular→huella→
  confirmar). El `Pago`, sus `DetallePago`, comprobante y fecha efectiva
  quedan intactos; solo cambia la obligación. No se puede combinar con
  cambios de monto/precio/inicial/tasa/amortización/plazo en la misma
  operación. Motor puro en `correccion-cuota-obligacion.ts`;
  trazabilidad por fila en `ajustes_cuota` (migración
  `20261214000000_ajuste_cuota_excedente`). Si el importe corregido queda
  por debajo de lo abonado, el excedente se trata con UNA de:
  `VENCIDAS` (cascada a obligaciones exigibles/vencidas del mismo
  crédito, la más antigua primero), `CAPITAL` (pre-pago a capital con la
  regla del abono extraordinario: condona el interés no corrido y
  recalcula `interesCondonado`), `SALDO_FAVOR` (pasivo 2.4 cuando el
  crédito queda liquidado) o `DEVOLUCION` (egreso de caja real en la caja
  que recibió el pago, resuelta vía `detallePago`→`pago`→`transaccion`).
  Nunca se traslada a otro crédito automáticamente ni se crea un pago
  ficticio; el `Pago` original se conserva. La corrección exige motivo +
  `autorizaAjusteCartera` + huella; cuando el crédito está contabilizado
  genera ajuste de cartera (`1.3.1`/`2.3`) por la diferencia de capital y
  asientos de excedente (`2.4` o cuenta de caja). La reversión del pago
  sigue existiendo para cuando el error está en el pago, no en la cuota.
- **Fecha del abono histórico**: el mismo endpoint acepta `nuevaFechaPago`
  opcional junto a (o en lugar de) `nuevaFechaVencimiento`. Solo aplica a
  cuotas con `fechaPago` y **sin `DetallePago`** (cartera importada); una
  cuota con pago real se rechaza y su fecha se corrige en
  `PATCH /payments/:id/fecha`. No puede ser futura; auditada en el mismo
  `CORREGIR_FECHA_CUOTA` con fecha anterior/posterior. En el expediente
  el campo aparece solo en créditos `cargaHistoricaEn`.
- **Fecha efectiva de desembolso y cuota inicial**: las `Transaccion`
  `PRESTAMO` (EGRESO) y `CUOTA_INICIAL` (INGRESO) se persisten con
  `fechaTransaccion = prestamo.fechaInicio` (vía `fechaEfectivaDesembolso`),
  tanto en el impacto provisional como en el post-aprobación. El asiento
  (`JournalEntry`) conserva `createdAt` como fecha de registro y gana
  `fechaContable` (nullable) con la fecha efectiva de la operación:
  `PAGO`→`Pago.fechaPago`, `DESEMBOLSO`/`VENTA_ARTICULO`→`Prestamo.fechaInicio`,
  `GASTO`→`Gasto.fechaGasto`; el resto queda NULL. Los lectores del libro
  (`ledger/movimientos`, resumen financiero, saldo-en-rango, exportación
  contable, dashboard de cobros) filtran y agrupan por
  `COALESCE(fechaContable, createdAt)` — helper `rangoFechaLibro` en
  `src/accounting/fecha-contable.ts`. Una operación del 30-nov registrada
  el 1-dic cae en noviembre en caja, transacciones y libro por igual.
- **Vencimiento general**: `fechaFin` se recalcula como el máximo
  `fechaVencimiento` de las cuotas tras cada corrección individual (el
  número de cuota no siempre coincide con el orden cronológico).
- **"Eventos hoy" en Auditorías**: `findAllPaginated` cuenta con los
  límites del día operativo Bogotá (`getBogotaStartEndOfDay`) sobre todo
  el historial; el indicador y el listado usan la misma fuente.
