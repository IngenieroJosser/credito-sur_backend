# Verificación del catálogo contable (26 → 32 cuentas)

Revisión y comprobación, sin cambiar reglas contables ni ampliar el catálogo,
como pide el mandato. Todo lo que sigue está medido sobre el entorno aislado
(`credisur_e2e_fase4`, 26 cuentas, el «antes» real; `credisur_copia`, 32, el
«después») y sobre el HEAD de `refactor/estructura-2026-12`. Nada se ejecutó
contra la base desplegada.

## §0 Dos atributos del mandato no existen en el modelo

La tabla física es `cuentas_contables` y tiene **seis columnas**:

```
code | name | type | nature | description | isActive
```

No hay columna de **cuenta padre** ni bandera de **cuenta agrupadora / que
permite movimientos directos**. La jerarquía es implícita en el código con
puntos (`1.2.1.E` cuelga de `1.2.1`, que cuelga de `1.2`, que cuelga de `1`) y
nada en la base ni en el servicio distingue una hoja de una agrupadora. Por eso
las dos columnas que el §1 pide se contestan abajo como **medición de uso**
(cuántas líneas tiene cada cuenta y desde dónde se escribe), no como atributo
declarado: no hay atributo que leer.

Consecuencia práctica, y es un hallazgo: **nada impide hoy asentar sobre una
agrupadora**, y de hecho ocurre (ver §6).

## §1 Inventario de las 32 cuentas

Medido con `select` sobre `cuentas_contables` y sobre `asientos_lineas` de
`credisur_copia`, más el recuento de literales de código en el backend
(`grep` sobre `src`, excluyendo pruebas) y en el frontend.

`N` = líneas de asiento que existen hoy en el entorno aislado.
`refs` = veces que el código del backend escribe ese literal.
`front` = aparece en el frontend (selector, etiqueta o cálculo).

| Código | Nombre | Tipo | Naturaleza | N | refs | front | Qué la mueve |
|---|---|---|---|---|---|---|---|
| 1 | ACTIVOS | ACTIVO | DEBITORA | 0 | 0 | no | nada: raíz |
| 1.1 | Caja Principal | ACTIVO | DEBITORA | 0 | 9 | sí | solo como prefijo de consulta |
| 1.1.1 | Caja Oficina Central | ACTIVO | DEBITORA | 145 | 59 | sí | pagos de oficina, desembolsos, base, cuota inicial |
| 1.1.2 | Cuentas Bancarias | ACTIVO | DEBITORA | 0 | 22 | no | base y desembolso cuando la caja es `CAJA-BANCO` |
| 1.2 | Cajas de Ruta | ACTIVO | DEBITORA | 0 | 7 | no | solo como prefijo de consulta |
| 1.2.1 | Caja Ruta General | ACTIVO | DEBITORA | 1 | 38 | sí | **gasto, consolidación, arqueo y base: asientan en la PADRE** |
| 1.2.1.E | Caja Ruta — Efectivo | ACTIVO | DEBITORA | 180 | 4 | sí | `registrarPago` con método EFECTIVO |
| 1.2.1.T | Caja Ruta — Transferencia | ACTIVO | DEBITORA | 0 | 3 | no | `registrarPago` con método TRANSFERENCIA |
| 1.3 | Cartera de Préstamos | ACTIVO | DEBITORA | 0 | 1 | no | nada |
| 1.3.1 | Cartera Vigente | ACTIVO | DEBITORA | 306 | 24 | sí | desembolso, venta de artículo, capital de cada pago, castigo, ajuste |
| 1.3.2 | Cartera en Mora | ACTIVO | DEBITORA | 0 | **0** | no | **nada: hoja muerta** |
| 1.4 | Cuentas Cobrar Cobradores | ACTIVO | DEBITORA | 0 | 6 | sí | solo como prefijo |
| 1.4.1 | Deuda Cobrador General | ACTIVO | DEBITORA | 0 | 15 | sí | faltante de arqueo, base del cobrador, abono a deuda |
| 1.5 | Inventario de Articulos | ACTIVO | DEBITORA | 2 | 17 | sí | alta de producto, venta de artículo, ajuste e importación de inventario |
| 1.6 | Gastos por Legalizar | ACTIVO | DEBITORA | 0 | **0** | no | **nada: solo existe en el catálogo** |
| 1.6.1 | Gastos por Legalizar | ACTIVO | DEBITORA | 1 | 8 | no | gasto provisional del cobrador, pendiente de legalizar |
| 2 | PATRIMONIO Y PASIVOS | PATRIMONIO | ACREEDORA | 0 | 10 | no | nada: raíz |
| 2.1 | Capital del Propietario | PATRIMONIO | ACREEDORA | 25 | 9 | sí | aporte de capital, apertura de inventario, importación |
| 2.2 | Utilidades Retenidas | PATRIMONIO | ACREEDORA | 0 | 2 | sí | retiro de utilidades |
| 2.3 | Utilidad del Periodo | PATRIMONIO | ACREEDORA | 0 | 2 | no | ajuste de cartera |
| 2.4 | Ajustes Pendientes | PASIVO | ACREEDORA | 0 | 6 | sí | sobrante de arqueo, ajuste positivo/negativo |
| 3 | INGRESOS | INGRESOS | ACREEDORA | 0 | 4 | no | nada: raíz |
| 3.1 | Ingresos por Intereses | INGRESOS | ACREEDORA | 135 | 9 | sí | interés de cada pago |
| 3.2 | Ingresos por Mora | INGRESOS | ACREEDORA | 0 | 4 | sí | mora cobrada en un pago |
| 3.3 | Otros Ingresos Oper. | INGRESOS | ACREEDORA | 1 | 15 | sí | ingreso manual, y **destino por omisión** de todo ingreso sin categoría |
| 3.4 | Ingresos por Articulos | INGRESOS | ACREEDORA | 1 | 22 | sí | venta de artículo (precio de venta completo) |
| 4 | GASTOS | GASTOS | DEBITORA | 0 | 3 | no | nada: raíz |
| 4.1 | Gastos de Ruta | GASTOS | DEBITORA | 0 | 8 | sí | gasto operativo; omisión cuando la caja es de RUTA |
| 4.2 | Gastos Administrativos | GASTOS | DEBITORA | 0 | 9 | sí | gasto administrativo; omisión cuando la caja no es de RUTA |
| 4.3 | Pérdidas Incobrables | GASTOS | DEBITORA | 0 | 2 | no | castigo de cartera |
| 5 | COSTOS | COSTOS | DEBITORA | 0 | **0** | no | **nada: solo existe en el catálogo** |
| 5.1 | Costo de Articulos Vendidos | COSTOS | DEBITORA | 1 | 18 | sí | costo del artículo en cada venta |

Los roles no se declaran por cuenta en ninguna parte: el permiso se aplica al
**endpoint** (gasto, ingreso, arqueo, aporte), no a la cuenta. No existe una
tabla ni un mapa `rol → cuentas`.

### Las seis añadidas, comprobadas por comparación real

No se dio por buena la lista del informe anterior: se extrajeron los códigos de
las dos bases y se compararon con `comm`.

```
credisur_e2e_fase4 : 26 cuentas
credisur_copia     : 32 cuentas
solo en la de 32   : 1.5  1.6  1.6.1  3.4  5  5.1
solo en la de 26   : (ninguna)
```

Las seis son exactamente **1.5, 1.6, 1.6.1, 3.4, 5, 5.1**, y **no se eliminó
ninguna**. Coincide con lo que decía el informe anterior, pero ahora está
medido.

¿Son necesarias? Medido una por una:

- **1.5 Inventario de Artículos** — **sí, imprescindible.** Sin ella el alta de
  un producto falla con `asientos_lineas_accountCode_fkey`. Reproducido: en la
  base de 26 cuentas, crear un artículo devuelve 400 («La operación apunta a un
  registro que no existe…», mensaje engañoso) y el log del servidor muestra la
  violación de clave ajena.
- **3.4 Ingresos por Artículos** y **5.1 Costo de Artículos Vendidos** — **sí.**
  Son el par ingreso/costo de la venta a crédito de mercancía. Sin separarlas,
  el precio de venta entero entraría a `3.3` y el margen no existiría.
- **1.6.1 Gastos por Legalizar** — **sí.** Es la cuenta puente del gasto que el
  cobrador registra en la calle y aún no tiene soporte. Es además la única
  cuenta cuyo `isActive` se comprueba en el código.
- **1.6 Gastos por Legalizar** (padre) — **no hace falta como está.** Cero
  referencias, cero movimientos, **mismo nombre que su hija** (duplicado
  conceptual) y clasificada **ACTIVO** mientras se llama «Gastos».
- **5 COSTOS** (raíz) — **no hace falta como está.** Cero referencias y cero
  movimientos; existe por simetría con 1, 2, 3 y 4, que tampoco se usan salvo
  como prefijo.

Clasificación coherente salvo dos casos: **1.6** (nombre «Gastos», tipo
ACTIVO — defendible como cuenta puente, pero el nombre miente) y **2.4**
(`type = PASIVO` dentro del bloque 2 rotulado «PATRIMONIO Y PASIVOS»; es
correcto, pero rompe la regla «el primer dígito manda» que usan las consultas
por prefijo).

## §2 Matriz de afectación por operación

Leída de `src/accounting/ledger.service.ts`, `src/approvals/approvals.service.ts`,
`src/importaciones/importaciones.service.ts` e `src/inventory/inventory.service.ts`.
No se inventó ninguna operación: cada fila corresponde a un `referenceType` que
existe en el esquema y a una función que lo escribe.

| Operación | Dónde | Debe | Haber | Importe |
|---|---|---|---|---|
| Pago de cuota | `registrarPago` | `1.2.1.E` o `1.2.1.T` según **método de pago** | `1.3.1` capital · `3.1` interés · `3.2` mora | total = capital+interés+mora |
| Desembolso de crédito en efectivo | `registrarDesembolso` | `1.3.1` | `1.1.1` o `1.1.2` | monto desembolsado |
| Venta de artículo a crédito | `registrarVentaArticulo` | caja (cuota inicial) · `1.3.1` (financiado) · `5.1` (costo) | `3.4` (precio de venta) · `1.5` (costo) | inicial + financiado = precio |
| Gasto (legalizado) | `registrarGasto` | cuenta de gasto del parámetro (`4.1`/`4.2`/…) | **`1.2.1`** | monto |
| Gasto provisional del cobrador | `accounting.service` | `1.6.1` | `1.2.1` | monto |
| Entrega de base a la ruta | `approvals.service` | `1.2.1` | `1.1.1` o `1.1.2` | monto aprobado |
| Entrega de recaudo (consolidación) | `registrarConsolidacion` | caja destino | `1.2.1` | monto consolidado |
| Arqueo con sobrante | `registrarArqueoDescuadre` | `1.2.1` | `2.4` | diferencia |
| Arqueo con faltante | `registrarArqueoDescuadre` | `1.4.1` | `1.2.1` | diferencia |
| Abono a deuda del cobrador | `registrarAbonoDeuda` | caja | `1.4.1` | abonado |
| Castigo de cartera | `registrarBajaCartera` | `4.3` | `1.3.1` | saldo castigado |
| Ajuste de cartera | `registrarAjusteCartera` | `1.3.1` | `2.3` | ajuste |
| Aporte de capital | `CUENTA_POR_CATEGORIA` | caja | `2.1` | aportado |
| Retiro de utilidades | `CUENTA_POR_CATEGORIA` | `2.2` | caja | retirado |
| Ingreso/egreso manual sin categoría | omisión | `4.1` si la caja es de RUTA, `4.2` si no | — | monto |
| Ingreso manual sin categoría | omisión | caja | **`3.3`** | monto |
| Inventario de apertura / alta de producto | `inventory.service` | `1.5` | `2.1` | unidades × costo |
| Ajuste de inventario (entrada) | `inventory.service` | `1.5` | `2.1` | unidades × costo |
| Ajuste de inventario (salida) | `inventory.service` | `2.1` | `1.5` | unidades × costo |
| Importación histórica (`HISTORICA` + `descontarCaja=NO`) | `importaciones.service` | **ninguna** | **ninguna** | — |
| Importación operativa de efectivo | `importaciones.service` | `1.3.1` | caja de oficina | monto |
| Importación operativa de artículo | `importaciones.service` | igual que la venta de artículo | igual | precio |
| Reversa / anulación | `reversarAsientos` | el asiento espejo del original | espejo | igual al original |

Operaciones que el mandato enumera y **que el sistema no contempla como asiento
propio**, así que no tienen fila: *venta de contado* (pasa por `crearPrestamo`,
y por eso el dinero no entra a caja — ya está anotado como deuda conocida),
*compra de mercancía* (entra como ajuste de inventario contra `2.1`, no contra
un pasivo con proveedor), *cierre de caja* (no genera asiento; el asiento lo
genera el arqueo si hay descuadre) y *devolución* (no existe operación de
devolución; lo más cercano es la reversa).

## §3 Lo que el usuario elige, y con qué explicación

El único lugar donde alguien elige algo con consecuencia contable es la
**categoría del movimiento**, en `lib/contable/categorias-movimiento.ts`. Son
seis, y cada una trae etiqueta en lenguaje llano, cuenta destino, nombre de la
cuenta y una frase de efecto:

| Opción | Cuenta | Explicación disponible |
|---|---|---|
| Aporte de capital | 2.1 | sí, con efecto |
| Gasto operativo | 4.1 | sí |
| Gasto administrativo | 4.2 | sí |
| Otros ingresos | 3.3 | sí, **y con aviso destacado** |
| Ajuste positivo | 2.4 | sí |
| Ajuste negativo | 2.4 | sí |

`mensajeEfectoMovimiento` compone «Sumará/Restará … Se registra en la cuenta
X — Nombre» más el efecto, así que la persona ve la cuenta sin tener que
elegirla. Eso cumple el §4 en su parte importante: **el usuario no escoge debe
ni haber en ninguna pantalla**. No existe ningún selector de cuenta contable en
todo el frontend; se comprobó buscando literales de código de cuenta en los
componentes (los que hay son cálculos y etiquetas, no opciones).

Lo que **falta** explicación:

- Tres nombres de cuenta escritos a mano en el frontend ya **no coinciden** con
  el catálogo canónico: 2.2, 3.3 y 4.1. La persona lee un nombre y el asiento
  lleva otro.
- Los selectores de **caja origen/destino** (base, consolidación, gasto) y el
  de **tipo de operación** muestran solo el nombre de la caja. No dicen qué
  pasa con el dinero ni cuándo no aplica.
- No hay ninguna explicación de qué significan **1.6.1**, **3.4** ni **5.1**
  para quien no sea contador, porque ninguna aparece en pantalla con su nombre.

**Capturas: no entregadas.** El servidor de frontend está parado y levantarlo
con `build` + `start` para fotografiar las pantallas de contabilidad es trabajo
aparte; queda pendiente explícitamente.

## §4 Reconocimiento automático de cuentas

Comprobado:

- **Un pago no se contabiliza entero como ingreso.** Medido en el asiento real:
  30.000 cobrados se parten en `1.3.1` 25.000 (capital, recuperación de activo)
  y `3.1` 5.000 (interés, ingreso). Solo el interés y la mora son ingreso.
- **El aporte de capital no entra como ingreso operativo**: `2.1`, patrimonio.
- **Las transferencias entre cajas no generan ingreso ni gasto ficticios**:
  base y consolidación mueven dos cuentas de activo (`1.2.1` ↔ `1.1.1`).
- **El costo de mercancía se distingue del gasto operativo**: `5.1` (COSTOS)
  frente a `4.1`/`4.2` (GASTOS).
- **El crédito de artículo afecta las cuatro puntas**: cartera, inventario,
  costo e ingreso, en un solo asiento cuadrado (verificado, §7).
- **Los créditos históricos importados no crean caja ni inventario ficticios**:
  con `tipoCarga = HISTORICA` y `descontarCaja = NO` no se crea transacción, ni
  asiento, ni descuento de stock. Los efectos de caja e inventario existen solo
  para filas `OPERATIVA`, que es su propósito.
- **Las reversas conservan trazabilidad**: `reversarAsientos` escribe un asiento
  nuevo de tipo `AJUSTE` que apunta al original; no borra líneas. Ningún punto
  del código hace `delete` sobre `asientos_lineas`.
- **Los asientos cuadran**: `registrarAsiento` exige ≥2 líneas, prohíbe una
  línea con debe y haber a la vez, prohíbe la línea en cero, rechaza centavos
  y compara `totalDebitos.equals(totalCreditos)` con `Decimal`.

**Un defecto firme, medido:** `registrarPago` es el **único** ayudante que
deduce la cuenta de caja del **método de pago** en vez de recibirla como
parámetro:

```ts
const accountCodeCaja = params.metodoPago === 'TRANSFERENCIA' ? '1.2.1.T' : '1.2.1.E';
```

Resultado en el entorno aislado: **178 de las 180 líneas** de
`1.2.1.E «Caja Ruta — Efectivo»` corresponden en realidad a **CAJA-OFICINA**
(neto +19.262.000). Solo 2 son de una caja de ruta de verdad. El ayudante
correcto, `getAccountCodeCaja(caja)`, ya existe en `loans.service.ts` y en
`importaciones.service.ts`. **No se ha corregido**, porque el mandato prohíbe
tocar reglas contables todavía.

## §5 Restricciones

| Lo que el mandato pide | Estado medido |
|---|---|
| El usuario solo elige cuentas compatibles | Cumplido por construcción: no elige cuentas, elige categorías |
| Las agrupadoras no reciben movimientos directos | **No se cumple y no se puede comprobar**: no existe la bandera, y `1.2.1` (padre de `.E`/`.T`) recibe gasto, base, consolidación y arqueo |
| Cuenta inexistente rechazada por el backend | Solo por la **clave ajena** de la base. `registrarAsiento` no valida existencia, y el error que llega al usuario es «La operación apunta a un registro que no existe», que no nombra la cuenta |
| Cuenta inactiva rechazada | Solo en **un** sitio (`accounting.service.ts:973`) y solo para dos códigos fijos: `1.6.1` y `1.2.1`. Desactivar cualquier otra cuenta no impide asentar en ella |
| Imposible registrar un gasto como ingreso | Cumplido: la categoría fija el signo y la cuenta |
| Validación no solo en el frontend | Cumplido: cuadre, centavos y líneas se validan en el servidor |
| Permisos por rol | Cumplido a nivel de endpoint, no de cuenta |
| Sin referencias a cuentas fuera del catálogo | Cumplido en código de producción. La única aparición de un código inexistente (`3.5`) está en un fixture de `lib/contabilidad-ledger.test.ts`, a propósito, para probar el paso de códigos desconocidos |

## §6 Reportes e indicadores

Las consultas usan **prefijos**, no listas de códigos: `startsWith('3.')` para
ingresos, `'4.'` para egresos, `'5.'` para costo de ventas, `'1.1'`/`'1.2'`
para caja. Inventario de prefijos en el backend: `'1.1'`×3, `'1.2'`×3,
`'1.4'`×2, `'3.'`×1, `'3.3'`×1, `'3.4'`×1, `'1.5'`×1.

Eso tiene una ventaja y dos defectos medidos.

**La ventaja**: un prefijo absorbe la granularidad mixta. La consulta de
cobranza no regularizada une `1.1*` y `1.2*` sobre **líneas** con
`debitAmount > 0`, y como ningún asiento carga a la vez una padre y su hija por
el mismo dinero, **no hay doble conteo**. Comprobado: de las 633 líneas del
entorno aislado, ninguna cuenta padre y su hija aparecen en el mismo asiento.

**Defecto 1 — granularidad mixta en la misma caja.** Los pagos asientan en la
hoja `1.2.1.E`; el gasto, la base, la consolidación y el arqueo asientan en la
**padre `1.2.1`**. Cualquier consulta que use el código exacto de la hoja
—no el prefijo— verá la mitad del movimiento de esa caja. Hoy no hay ninguna
consulta así, pero la primera que se escriba saldrá mal sin que nada falle.

**Defecto 2 — dos de las seis cuentas nuevas no salen en el historial de
egresos.** El panel contable pide los egresos con `accountPrefix: '4.'`
(`app/admin/contable/page.tsx:542`). Medido contra el entorno aislado:

```
prefijo 3. -> 137 movimientos
prefijo 4. ->   0 movimientos
prefijo 5. ->   1 movimiento
```

Hay 442.000 de **costo de artículos vendidos (5.1)** y 25.000 de **gasto por
legalizar (1.6.1)** en el periodo, y el «Historial de Egresos» muestra **cero**.
La tarjeta de utilidad sí los resta, porque el backend entrega
`costoDeVentas` y `gastosOperativos` por separado (`accounting.service.ts:1704`)
y el frontend los consume en `lib/contabilidad-clasificacion.ts`. Es decir: la
utilidad y la lista de egresos **no se pueden cuadrar entre sí**. El propio
encabezado de `lib/contabilidad-ledger.ts` ya documentaba esta divergencia; lo
que añade esta medición es que afecta justamente a cuentas nuevas.

Tercer detalle: el historial de **ingresos** excluye `3.4` a propósito
(`!accountCode.startsWith('3.4')`), así que la venta de artículo no aparece
como ingreso en esa lista aunque sí suma en la utilidad. Es intencional, pero
es la misma clase de descuadre entre tarjeta y lista.

Exportaciones a Excel y PDF: **no verificadas**. Queda pendiente.

## §7 Operaciones reales en el entorno aislado

Ejecutadas contra `credisur_copia` (32 cuentas) por la API, con el backend en
el puerto 3001 y `CREDISUR_ENTORNO=pruebas`. Nunca contra la base desplegada.

1. **Alta de producto** `AUD-NEV-001`, 10 unidades a 442.000 de costo →
   asiento de APERTURA `1.5` debe 4.420.000 / `2.1` haber 4.420.000. Cuadrado.
2. **Crédito de artículo** `ART-000001`: precio 1.000.000, inicial 200.000, 20
   cuotas semanales. `monto` guardado = **800.000** (precio − inicial, correcto)
   y 20 cuotas de **40.000** exactas que suman 800.000.
3. **Aprobación** → asiento VENTA_ARTICULO: `1.1.1` 200.000 + `1.3.1` 800.000 +
   `5.1` 442.000 al debe, contra `1.5` 442.000 + `3.4` 1.000.000 al haber.
   Debe = haber = 1.442.000. Stock 10 → 9. Caja 1.518.000 → 1.718.000.
4. **Pago de cuota** en oficina, 30.000 → `1.2.1.E` debe 30.000 contra `1.3.1`
   25.000 + `3.1` 5.000. Cuadrado. (Y es el defecto del §4: entró en la cuenta
   de ruta estando en oficina.)
5. **Gasto provisional** 25.000 → `1.6.1` debe / `1.2.1` haber, con
   `cajaDelta −25.000`. Cuadrado.

Cuatro de las seis cuentas nuevas (`1.5`, `1.6.1`, `3.4`, `5.1`) quedaron
ejercitadas de punta a punta. Las otras dos (`1.6`, `5`) no se pueden ejercitar:
no hay código que las escriba.

**Atomicidad ante error**: comprobada de forma indirecta y real. El alta de
producto sobre la base de 26 cuentas falla por clave ajena en `1.5` y **no deja
el producto creado**: la transacción se deshace entera. No se montó un caso de
fallo provocado a mitad de asiento.

**Movimientos duplicados**: no hay. Las cinco operaciones generaron un asiento
cada una, con `referenceId` propio.

## §8 Qué modifica `ON CONFLICT DO UPDATE`

La migración del catálogo termina así:

```sql
ON CONFLICT ("code") DO UPDATE SET
  "name" = EXCLUDED."name", "type" = EXCLUDED."type", "nature" = EXCLUDED."nature",
  "description" = EXCLUDED."description", "isActive" = true;
```

Sobre una cuenta que ya existe **sobrescribiría** nombre, tipo, naturaleza,
descripción y la reactivaría. No toca `code`, que es la clave, ni nada fuera de
esta tabla.

Medido de verdad: se compararon las 26 cuentas preexistentes columna por
columna entre `credisur_e2e_fase4` y `credisur_copia`. **Son idénticas, atributo
por atributo.** La migración no cambió ningún nombre, tipo, naturaleza,
descripción ni estado existente, y los 633 asientos, importes y saldos están
intactos: `asientos_lineas` no se toca en ninguna migración del catálogo.

El riesgo real no es lo que hizo, sino lo que **haría**: si alguien renombra una
cuenta en la base desplegada y la migración vuelve a correr, el nombre vuelve al
del catálogo sin aviso. La fuente canónica es el repositorio, no la base.

## §9 Inconsistencias y correcciones propuestas (ninguna aplicada)

Ordenadas por consecuencia. **No se ha cambiado ninguna regla contable.**

1. **`registrarPago` elige la cuenta de caja por el método de pago.** 178 de 180
   líneas de «Caja Ruta — Efectivo» son de oficina. Propuesta: pasarle la caja y
   usar `getAccountCodeCaja(caja)`, que ya existe. Hay que decidir además qué
   hacer con las líneas ya escritas.
2. **El historial de egresos no ve `5.1` ni `1.6.1`.** Propuesta: pedir los
   egresos por `4.`, `5.` y `1.6` (o por naturaleza y tipo, no por prefijo), y
   cuadrar la lista con la tarjeta de utilidad.
3. **Granularidad mixta en `1.2.1`**: unos asientos en la padre, otros en las
   hojas. Propuesta: decidir cuál de las dos es la cuenta de movimiento y dejar
   la otra como agrupadora de verdad.
4. **`1.6` duplica el nombre de `1.6.1`** y está clasificada ACTIVO llamándose
   «Gastos». Propuesta: renombrarla a algo que diga que es la agrupadora, o
   retirarla.
5. **`5` y `1.3.2` no las usa nadie.** `1.3.2 «Cartera en Mora»` es una hoja
   muerta sin hijas. Propuesta: o se usan (la mora de cartera tiene sentido
   contable) o se retiran del catálogo.
6. **El comentario de `2.3` dice «Ajustes Contables» y el catálogo dice
   «Utilidad del Periodo».** Una de las dos cosas está mal.
7. **Tres nombres de cuenta divergen entre frontend y catálogo** (2.2, 3.3, 4.1).
   Propuesta: que el frontend lea el nombre del catálogo, no un literal.
8. **`isActive` se comprueba en un solo sitio y para dos códigos fijos.**
   Propuesta: comprobarlo en `registrarAsiento`, que es por donde pasa todo.
9. **El error de cuenta inexistente es engañoso**: «La operación apunta a un
   registro que no existe o que ya fue eliminado. Actualice la pantalla…» cuando
   lo que pasó es que falta una cuenta contable. Propuesta: nombrar la cuenta.
10. **Seis asientos descuadrados preexistentes** (sin la línea de caja, todos
    del 2026-12-09 entre 13:29 y 13:31, `origenGestion = OFICINA`, importes
    idénticos) siguen **sin reproducirse**: un pago nuevo de oficina genera el
    asiento correcto de tres líneas. No hay código que borre líneas y la clave
    ajena de `cajaId` es `ON DELETE SET NULL`, así que no fue una cascada.

## Pendiente, dicho explícitamente

- **Capturas de las interfaces** (§3 y §9): no hechas. Requieren levantar el
  frontend con `build` + `start`.
- **Exportaciones a Excel y PDF** (§6): no verificadas.
- **Atomicidad provocada a mitad de asiento** (§7): solo se comprobó el caso
  real de la clave ajena.
- Los siete contenedores Docker de sondeo siguen parados, esperando respuesta.
