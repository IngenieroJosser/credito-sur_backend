# Informe de refactorización estructural

Diciembre de 2026. Ramas `refactor/estructura-2026-12` en los dos repositorios.
**Nada publicado: no hay push ni despliegue.**

El diagnóstico y el orden de intervención están en
[`diagnostico-estructural-2026-12.md`](./diagnostico-estructural-2026-12.md);
este documento recoge lo ejecutado, lo medido y lo que queda.

---

## 1. Estado de los repositorios

Las versiones desplegadas que se reportaron coinciden con `origin/main`:

| Repositorio | SHA reportado                              | `origin/main` | Coincide |
| ----------- | ------------------------------------------ | ------------- | -------- |
| backend     | `6150c625bf305c3724706c64242b7680eb0bc57e` | `6150c62`     | sí       |
| frontend    | `b05e2a1ef9c5c4fb6b074934743e052767492ca3` | `b05e2a1e`    | sí       |

La rama local `main` del backend estaba 6 commits por detrás de `origin/main` y
se adelantó sin reescribir nada, porque era estrictamente un ancestro. La rama
de refactorización se creó por encima de dos commits que no estaban publicados
en ninguna parte —la documentación de aceptación y el arreglo de respaldos— para
no dejarlos huérfanos.

Los dos árboles de trabajo están limpios.

---

## 2. Commits

**Backend** (`refactor/estructura-2026-12`, sobre `origin/main`):

| SHA                  | Qué                                                                            |
| -------------------- | ------------------------------------------------------------------------------ |
| `b0a1d33`            | documentación de aceptación y rollback _(venía de antes de esta intervención)_ |
| `a9a185d`            | el respaldo vale por su volcado; el Excel se para antes de matar el proceso    |
| `e6fa9c0`            | un volcado no es respaldo hasta que se restaura                                |
| `444c38a`            | diagnóstico estructural y orden de intervención                                |
| `aed6969`            | caracterización de la salida de los reportes                                   |
| `e91ceaa`            | una sola búsqueda del logo; el reporte de gastos vuelve a llevarlo             |
| `955ae6c`            | formateadores y marca de agua fuera de las dos plantillas que más repetían     |
| `21f0e84`            | lint del backend sin hallazgos reales                                          |
| `07a6f44`            | inventario pasa a la maquinaria compartida                                     |
| `3ea80c6`            | informe de la intervención                                                     |
| `c6d8450`            | paleta ARGB, borde y estilo de encabezado a la maquinaria compartida           |
| `1cc8d73`            | la suite completa pasa con el contenedor aislado en pie                        |
| `0bfe391`            | una sola definición de los colores del PDF                                     |
| `19e5c01`, `2868358` | caracterización de la proyección de la jornada                                 |
| `8498bd6`            | la proyección de la jornada sale de `routes.service`                           |
| `71cffdf`            | las estadísticas del listado salen de `routes.service`                         |
| `43cb7cf`            | la exportación de la hoja de ruta sale de `routes.service`                     |

**Frontend** (`refactor/estructura-2026-12`, sobre `origin/main`):

| SHA        | Qué                                                                          |
| ---------- | ---------------------------------------------------------------------------- |
| `78beedc9` | lint del frontend en cero                                                    |
| `698e3bfe` | registro de que admin y supervisor calculan el recaudo por caminos distintos |
| `dd47525c` | las dos metas operativas, reproducidas caso por caso                         |
| `e1d0426c` | la leyenda de la lista de ruta, en un solo sitio                             |

Cada commit es independiente y reversible. Ninguno mezcla reorganización con
funcionalidad nueva.

---

## 3. Métricas, antes y después

Misma metodología en las dos pasadas; está descrita en el apartado 6 del
diagnóstico.

### Backend

| Indicador                              |    Antes |     Después |                      Variación |
| -------------------------------------- | -------: | ----------: | -----------------------------: |
| Archivos de producción                 |      273 |         274 |                             +1 |
| Líneas de producción                   |   85.575 |      85.548 |                            −27 |
| Archivos de pruebas                    |      136 |         138 |                             +2 |
| Líneas de pruebas                      |   40.670 |      41.219 |                           +549 |
| Archivos de producción > 800 líneas    |       20 |          20 |                              0 |
| Duplicación (ventana de 14 líneas)     |  14,87 % | **13,55 %** |                       −1,32 pp |
| Líneas duplicadas                      |    7.532 |   **6.860** |                           −672 |
| Bloques repetidos                      |      177 |     **153** |                            −24 |
| Dependencias circulares                |        4 |           4 | 0 _(cifra corregida, ver §11)_ |
| Errores de TypeScript                  |        0 |           0 |                              0 |
| Hallazgos de ESLint que no son formato |       19 |       **0** |                            −19 |
| Avisos de ESLint                       |        9 |       **0** |                             −9 |
| Errores de formato de ESLint           |    3.921 |       3.931 | +10 _(no se tocan, ver abajo)_ |
| `any` en producción                    |        2 |           2 |                              0 |
| Suites de pruebas                      |      134 |         136 |                             +2 |
| Pruebas                                |    1.324 |       1.343 |                            +19 |
| Compilación de producción              | correcta |    correcta |                              — |

### Frontend

| Indicador                 |       Antes |         Después |            Variación |
| ------------------------- | ----------: | --------------: | -------------------: |
| Líneas de producción      |     120.879 |         120.883 |                   +4 |
| Duplicación               |      7,93 % |          7,93 % |                    0 |
| Dependencias circulares   |          34 |              34 | 0 _(corregida, §11)_ |
| Errores de TypeScript     |           0 |               0 |                    0 |
| Errores de ESLint         |           2 |           **0** |                   −2 |
| Avisos de ESLint          |           3 |           **0** |                   −3 |
| Suites / pruebas          | 143 / 8.933 |     143 / 8.933 |                    0 |
| Compilación de producción |    correcta | correcta (55 s) |                    — |

### Lo que estas cifras no dicen

- **La duplicación bajó menos de lo que se quitó.** La ventana de medición son
  14 líneas significativas, y los tres formateadores que se sacaron de
  `inventario.template.ts` ocupan cinco líneas cada uno: dejaron de estar
  repetidos y el porcentaje no se movió. La medida es conservadora por
  construcción y tampoco detecta duplicados con los nombres cambiados, así que
  la duplicación real es igual o mayor que la que informa.
- **Los 10 errores de formato de más** son del archivo nuevo y de las pruebas
  nuevas, escritos en LF en un repositorio que mezcla finales de línea. No se
  corrigen por lo mismo que no se corrigen los 3.921 de partida.
- **Las líneas de producción bajan 27 y los archivos suben 1.** No es el
  objetivo ni la medida de nada: el valor del cambio está en que trece copias de
  una función pasaron a una, y una de esas copias estaba rota.

---

## 4. Lo que se ejecutó

### 4.1 Una sola búsqueda del logo, y un reporte que la tenía mal

`getLogoPath` estaba copiada en las **trece** plantillas de exportación, en tres
variantes. Doce buscaban el logo en `dist/assets` y luego en `src/assets`, que
es donde está. La decimotercera —la del reporte de gastos— buscaba en
`public/logo.png`, `public/logo.jpg` y `assets/logo.png`, y **ninguna de esas
carpetas existe en este repositorio**: el único `logo.png` del árbol está en
`src/assets`, con su copia compilada en `dist/assets`.

Devolvía `null` siempre, así que el reporte de gastos era el único que se
imprimía sin logo y sin marca de agua. Se ve en el tamaño del PDF: **3.657 bytes
frente a los 2 MB** de los demás, que es el peso de la imagen incrustada. Nadie
lo vio porque la función se llamaba igual en los trece sitios.

Ahora hay una sola `rutaDelLogoCorporativo` en `maquinaria-export.ts`, y el
reporte de gastos imprime la marca igual que los otros doce.

### 4.2 La maquinaria compartida de las exportaciones

En el mismo módulo quedan los formateadores de fecha e importe y el relleno de
celda de ExcelJS, que estaban escritos a mano e idénticos en tres plantillas
(`fmtCOP` solo se diferenciaba en el nombre del parámetro), y la marca de agua,
que estaba en trece con cinco variantes.

Las diferencias reales pasan **por parámetro, no por copia**: el contrato de
crédito de artículo dibuja la marca al 5 % de opacidad y 280 px en vez de 8 % y
300 px, y eso no es un descuido suyo —es un contrato que se firma, no un
listado—.

Migradas las tres plantillas que tienen caracterización: reporte de gastos,
historial de pagos e inventario.

### 4.3 El lint, utilizable otra vez

El backend tenía 19 hallazgos reales enterrados bajo 3.921 avisos de formato,
que hacen el informe ilegible. Ahora son 0, con 0 avisos.

En producción eran cinco. Dos merecen mención porque se comprobaron antes de
llamarlos defecto:

- `dinero.util.ts` hacía `String(valor)` sobre un `unknown`, que imprime
  «[object Object]» en el mensaje que lee la persona. La guarda ya estaba
  centralizada en `textoDeValor`, y el comentario de esa función dice que
  recogió siete sitios: este era el octavo que se quedó fuera.
- `loans.controller.ts` comparaba el enum del tipo de préstamo contra el literal
  `'ARTICULO'`. **La guarda de Punto de Venta funciona**:
  `TipoPrestamoDto.ARTICULO` vale exactamente `'ARTICULO'`. No era un agujero de
  permisos; es un aviso de tipado. El cambio no altera ningún resultado hoy y
  deja la guarda a prueba de que alguien renombre el enum.

Los otros tres eran imports y una variable que no se leían, incluido un contador
de lotes en `mora.service.ts` que solo se incrementaba.

En pruebas eran catorce. Dos casos donde la regla estorbaba y la prueba no:

- el literal `1e309` de `dinero.util.spec.ts` pierde precisión **a propósito**:
  ese desborde a `Infinity` ES el caso que la prueba cubre. Lleva un `disable`
  con el motivo escrito, en vez de cambiar la prueba.
- los arreglos automáticos se hicieron con `--fix-type problem,suggestion`
  justamente para excluir los de formato, que son de tipo `layout`.

En el frontend eran 2 errores —imports sin usar, uno en un componente de 2.341
líneas— y 3 avisos, los tres en `coverage/`, que es salida generada y ahora está
excluida del lint.

---

## 5. Cómo se verificó que el comportamiento no cambió

Este es el punto del que depende todo lo demás, porque los reportes son lo que
cartera imprime.

Antes de mover una línea se congeló lo que las plantillas generan hoy, en
`la-exportacion-sale-igual.spec.ts`:

- **Excel**: el libro se vuelve a leer con ExcelJS y se recorre celda a celda,
  anotando valor, relleno, color y tamaño de letra, negrita y formato de número.
  Comparar los bytes del `.xlsx` no serviría: el ZIP lleva la hora de cada
  entrada.
- **PDF**: los bytes sí valen, después de borrar `/CreationDate`, `/ModDate` y
  `/ID`, que es lo único que cambia entre dos corridas.
- **El reloj se congela.** Las plantillas imprimen «Generado: fecha y hora», así
  que sin eso la huella cambia entre dos corridas y la prueba no vale nada. Se
  congela solo `Date`; los temporizadores siguen siendo reales porque PDFKit
  escribe su flujo con ellos.

La prueba está **comprobada al revés**: con un solo dígito cambiado en un color
se cae por los dos caminos, el del PDF y el del Excel.

Resultado de la verificación: de las seis huellas congeladas, **cinco no se
movieron ni un byte**. La única que cambió es la del PDF de gastos, de 3.657 a
2.008.166 bytes, porque ahora lleva el logo que le faltaba. El cambio está
anotado en la propia prueba con el motivo.

---

## 5 bis. Segunda tanda: el reparto de `routes.service.ts`

### Lo que se movió, y por qué ese criterio

`routes.service.ts` tenía 6.744 líneas de producción y 58 métodos. El criterio
no fue el tamaño: se midió, método por método, **cuáles no abren transacción ni
tocan la base de datos**, porque fragmentar una transacción es justo lo que no
se puede hacer. Los diez `$transaction` del archivo siguen enteros donde
estaban; ninguno de los tres bloques movidos tenía uno.

| Qué                                        | Líneas | A dónde                                             | Dependencias que tenía                               |
| ------------------------------------------ | -----: | --------------------------------------------------- | ---------------------------------------------------- |
| `proyectarVisitas` + 7 ayudantes + 2 tipos |  1.547 | `proyeccion-visitas.ts`                             | ninguna: función pura de `(rutaId, fechaKey, datos)` |
| `getStatistics`                            |    108 | `estadisticas-listado.ts` _(módulo que ya existía)_ | solo Prisma                                          |
| `exportarRuta`                             |    330 | `exportar-ruta.ts`                                  | Prisma y una comprobación de permisos                |

Los tres contratos públicos se conservan como delegación, así que ni los
llamadores ni las pruebas que los espían notan el cambio. **La autorización no
se movió**: `assertCollectorOwnRoute` se queda en el servicio, que sigue siendo
la autoridad sobre quién puede ver qué ruta; la función extraída recibe un
`rutaId` ya autorizado y no sabe quién pregunta.

De los siete ayudantes de la proyección solo se exportan tres. Los otros cuatro
se contaron primero como compartidos —el recuento ingenuo decía 3, 1, 2 y 1
usos— y al medirlo resultó que **todos esos usos estaban dentro del bloque
movido**, así que se quedan privados del módulo en vez de ensanchar su interfaz.

### Caracterización antes de mover

Dos de los tres bloques no tenían **ninguna** prueba. Se escribieron antes de
tocar nada, y las tres se comprobaron al revés metiendo el defecto a mano:

| Prueba                                   | Qué fija                                                                                                                           | Comprobada al revés con                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `la-proyeccion-de-la-jornada-sale-igual` | la forma del resultado, las 11 cifras de dinero, qué clientes quedan en la ruta y una huella del resto                             | sumar **un peso** a la meta: caen 2 de 4                                              |
| `las-estadisticas-del-listado`           | las 8 cifras, la exclusión de los pagos de cierre pendiente, el `_sum` en vez de `_max`, la división por cero, el 0 que no es nulo | cambiar `CIERRE_PENDIENTE` por otro valor: cae 1 y solo esa                           |
| `la-exportacion-de-la-ruta-sale-igual`   | la huella del Excel celda por celda (84 celdas) y la del PDF con sus 2.008.396 bytes                                               | _(la huella es el control; el reloj se congela y los temporizadores se dejan reales)_ |

### Las dos cifras que empeoraron, y por qué no se deshacen

|                                           |   Antes |             Después |
| ----------------------------------------- | ------: | ------------------: |
| `routes.service.ts`                       |   6.744 |   **4.706** (−30 %) |
| Archivos de producción sobre 1.500 líneas |      12 |              **13** |
| Líneas de producción (backend)            |  85.575 |   **85.768** (+193) |
| Duplicación por ventana de 14 líneas      | 14,87 % |         **13,84 %** |
| Líneas de prueba                          |  40.670 | **41.894** (+1.224) |

Las dos que suben son reales y hay que leerlas juntas con lo demás:

- **De 12 a 13 archivos sobre 1.500 líneas**: el nuevo
  `proyeccion-visitas.ts` tiene 1.665. No es un archivo nuevo de código nuevo,
  es un trozo que estaba dentro de otro de 6.744; el archivo más grande del
  módulo de rutas bajó un 30 % y ahora es el tercero del repositorio, no el
  primero. Partirlo más por quedar debajo del umbral sería dividir por el
  número, que es justo lo que no se pide.
- **+193 líneas de producción**: las delegaciones, los comentarios que explican
  por qué cada bloque era separable y los bloques de `import` del módulo nuevo.
  La reducción de líneas no era el objetivo.

Y una tercera, de la primera tanda: la duplicación bajó de 14,87 % a 13,55 %
con la maquinaria de exportaciones y volvió a subir a 13,84 % al centralizar la
paleta del PDF, porque **diez plantillas comparten ahora el mismo bloque de
doce líneas de `destructuring`**. La duplicación de _valores_ —194 literales de
color, 41 valores distintos, en trece archivos— desapareció; la de _líneas_
subió 0,3 puntos. El objetivo era una definición del color, no menos líneas.

### Lo que no se tocó de `routes.service.ts`, y por qué

Quedan 4.706 líneas. El siguiente candidato por tamaño es `findOne`, 803
líneas, y no se movió porque además de Prisma depende de `getDailyVisits` y de
dos comprobaciones de permiso: sacarlo obliga a pasarle la proyección como
parámetro, y eso es una capa de indirección que hay que justificar con algo más
que el recuento de líneas. Los nueve métodos que abren transacción
—`cerrarJornadaRegularizada`, `activarRutaHoy`, `create`, `update`,
`assignClient`, `moveClient`, `updateClientOrder`, `moveLoan`,
`removeClient`— se dejan enteros a propósito.

### Frontend: la leyenda de la lista de ruta

`VistaCobrador.tsx` (4.489 líneas) y `SupervisorCobroView.tsx` tenían la
leyenda de colores escrita a mano, y **comprobado línea por línea antes de
unificarlas: las 22 líneas significativas eran idénticas**. Ahora es un
componente, y las etiquetas, los puntos y el tinte del chip salen de
`lib/display-labels.ts`, el único sitio con permiso para decidir qué tono le
toca a cada nivel. Antes la leyenda podía desdecir a los puntos de la lista que
explica.

El resto de `VistaCobrador.tsx` **no se tocó**, y el motivo es una medición:
ninguna prueba lo renderiza. Hay seis que lo vigilan escaneando su código
fuente, dos de ellas nombrando su ruta exacta, así que mover JSX fuera las
deja mirando a un archivo que ya no tiene lo que buscan —el fallo de «centinela
que pasa por no mirar», ya pagado aquí—. Sus 52 `useState`, 12 `useEffect` y 20
`useCallback` en una sola función piden cobertura de render antes de repartirse,
no después.

---

## 5 ter. Tercera tanda: la pantalla del cobrador, con pruebas que la ejecutan

### El punto de partida, medido

`VistaCobrador.tsx` es donde el cobrador mueve el dinero, y **ninguna prueba la
renderizaba**. Las que la nombraban leían su código fuente con `readFileSync` y
buscaban texto: eso detecta que una regla está escrita, no que funcione, y falla
cuando la regla cambia de archivo —pasó en esta misma sesión con una centinela
del backend—. Sin pruebas que la ejecuten, reorganizar 4.489 líneas es apostar.

### El arnés: dónde se corta, y las cuatro cosas que hubo que medir

`__tests__/components/dashboards/vista-cobrador/arnes.tsx` dobla **la frontera
con el mundo** —servicios, `offlineStore`, socket, router, avisos— y deja correr
de verdad todo lo de `lib/`, que es lógica del producto. Si se doblara también,
la prueba comprobaría los dobles.

El doble de cada servicio es un `Proxy` que inventa el método que le pidan.
Enumerarlos a mano no valía: la pantalla llama a diecisiete, pero los **hooks**
que monta llaman a más —`useCierrePendienteRuta` pide
`rutasService.getCierrePendiente`—, y un método que falta no da un error claro:
se cae dentro del `catch` del hook, la pantalla pinta «no se pudo conectar con
el servidor» y la prueba parece medir el producto cuando mide el doble.

Cuatro cosas no se deducían leyendo el código, y van escritas en el arnés:

| Lo que había que saber                                                                                                         | Cómo se vio                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| La respuesta del día trae `visitas` **y** `obligaciones`, y la pantalla lee solo `obligaciones` (`rutas-core.ts:1343`)         | con un doble que mandaba solo `visitas`, la lista salía vacía                                |
| El monto de la cuota no viene en la raíz: viene en `prestamo.cuotaObjetivo`                                                    | la fila salía en `$ 0`                                                                       |
| Sin cuotas vivas, el enriquecido concluye que el crédito no debe nada y marca la fila **PAGADA**, que la lista del día esconde | la pantalla salía sin clientes                                                               |
| `rutaOperable` incluye `!esDomingoBogota()`                                                                                    | con el reloj real, la suite entera cambiaría de resultado los domingos; se congela un martes |

Lo que el doble del socket enseñó aparte: la primera versión registraba el
manejador y nunca lo daba de baja, así que la prueba de desmontaje **acusaba al
producto** de dejar suscripciones vivas cuando lo que seguía vivo era el doble.
Reescrito como hook con `useEffect` y limpieza, el producto pasa.

### Lo que cubren las 61 pruebas

| Zona                                                        | Pruebas |
| ----------------------------------------------------------- | ------- |
| Apertura, carga y errores de carga                          | 10      |
| Registrar pago y abono, validaciones de dinero, doble envío | 12      |
| Buscar, filtrar y cerrar la jornada                         | 8       |
| Sin conexión y arranque en frío                             | 6       |
| Sesión, rol, eventos de tiempo real y limpieza al desmontar | 13      |
| La pestaña «Mis clientes»                                   | 6       |
| Área táctil sobre el DOM                                    | 4       |

Ninguna es de instantánea ni de búsqueda de texto en el componente.

### Lo que las pruebas encontraron

**En un PAGO no hay validación de monto: hay campo que no se deja.** El campo
llega relleno con la cuota exacta y es `readOnly`; teclear otra cifra no la
cambia. Las reglas de dinero viven en el **ABONO**, que sí se edita: mínimo de
$1.000 y tope del saldo del crédito.

**Sin señal la jornada queda «sin activar» y no se puede cobrar.**
`GET /routes/:id/activacion-hoy` se pide con `cacheTTL: 0`, así que sin red no
contesta y `rutaOperable` es falso: los botones de Pago y Abono no abren nada.
La ruta se ve, los clientes se ven, las cifras se ven —y no se puede cobrar—.
Queda grabado como está; qué hacer sin señal con la activación de la jornada es
una decisión de negocio.

**La protección por rol de esta pantalla es la navegación, no una guarda.** El
`setUserSession` corre antes de comprobar el rol y la carga de la ruta cuelga de
ese estado, así que el `router.replace` no la detiene: sale un
`GET /routes?cobradorId=…&limit=1`. No es una fuga —el `cobradorId` es el del
propio usuario y el backend sigue siendo la autoridad—, pero si alguien cambia
el redirector, la pantalla se queda sin ninguna comprobación de rol.

### La extracción: «Mis clientes» a su propio hook

`VistaCobrador.tsx` **4.489 → 4.183** líneas. El bloque sale entero a
`hooks/use-mis-creditos-asignados.ts` (330 líneas con su comentario).

El criterio no fue el tamaño. Se rastrearon las referencias del bloque al resto
del componente y son **tres**: `hoyBogotaKey`, `rutaActual` y sus dos propios
`set`. Es la pestaña que enseña todo lo asignado al cobrador, mire o no la ruta
de hoy: la responsabilidad ya estaba separada, solo compartía archivo.

Las seis pruebas de la pestaña se escribieron **después** del corte, así que por
sí solas no probaban nada. Se corrieron contra el código de antes —revirtiendo
el componente y quitando el hook— y pasaron las seis igual. Eso es lo que dice
que el comportamiento no cambió.

### Por qué no se extrajo nada más, con el dato delante

Se midieron las referencias de cada bloque grande al resto del componente:

| Bloque                        | Líneas | Referencias al componente |
| ----------------------------- | -----: | ------------------------: |
| `handleRegistrarPago`         |    373 |                        17 |
| `handleGuardarReprogramacion` |    160 |                        13 |
| `cargarDatosRuta`             |    621 |                        13 |
| `handlerFull` (socket)        |    177 |                        10 |
| `confirmarFinalizarRuta`      |     49 |                         6 |
| `handleCrearCredito`          |     73 |                         6 |

Sacar cualquiera de ellos obliga a pasarle entre seis y diecisiete cosas, lo que
es exactamente «trasladar la complejidad a otro archivo» con un parámetro por
cada estado. De los bloques con acoplamiento bajo, el mayor tiene 48 líneas: un
módulo nuevo para eso añade un `import` y no quita nada.

Las 4.183 líneas que quedan son la carga de la jornada, el cobro, la
reprogramación, el cierre y el render, todas atadas al mismo estado. **El
archivo sigue siendo grande porque lo que queda dentro lo justifica.**

### Dos inventarios fijados, que son hallazgos, no arreglos

**La tolerancia de un peso que se quitó en abril.** El commit `1208fe63`
(«mostrar cuota restante con pagos parciales», 18 de abril de 2026) cambió
`>= cuota - 1` por `>= cuota` en `shouldMarkVisitaAsPagado`, a propósito, para
que un abono parcial dejara de salir pagado. Esa decisión llegó a la regla
compartida y **a ningún otro sitio**: quedan seis sitios vivos en tres
pantallas.

| Pantalla                               | Líneas        |
| -------------------------------------- | ------------- |
| `SupervisorCobroView.tsx`              | 1714, 1743    |
| `app/admin/rutas/[id]/ruta-client.tsx` | 562           |
| `app/coordinador/rutas/[id]/page.tsx`  | 616, 624, 920 |

El detalle del coordinador ni siquiera usa la regla compartida: tiene su propia
copia dentro del componente. Medido: quien abona **49.999 de una cuota de
50.000** sale PAGADO para el coordinador y PENDIENTE para el cobrador y el
administrador, misma visita y mismo día. No se arregla ninguno, porque cambiarlos
mueve lo que ven tres pantallas que ninguna prueba renderiza todavía.

**Diez botones por debajo de 44 px.** La centinela de texto del área táctil
busca `<button` en tres zonas de código; medir sobre el DOM renderizado encontró
diez que no veía, porque viven en otros archivos: los cuatro de periodo
(36 px, `RutaKpiSection.tsx:31`) y los seis del menú flotante (32 px,
`FloatingActionMenu.tsx:133`), dos de ellos —«Registrar pago» y «Registrar
abono»— de dinero. Son componentes compartidos con otras pantallas, así que
agrandarlos mueve el diseño de todas.

Los dos inventarios están fijados con sus líneas y sus cifras: un séptimo sitio
o un onceavo botón hacen fallar la prueba, y arreglar uno obliga a bajar la
lista con el commit que lo explique.

### Las centinelas, clasificadas

| Centinela                              | Qué garantiza                         | Qué se hizo                                                                                                                   |
| -------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `area-tactil-del-cobrador`             | convención de implementación          | se queda; se le añadió el equivalente de comportamiento sobre el DOM, que cubre los archivos que su lista de zonas no alcanza |
| `lib/una-sola-regla-de-ruta`           | contrato estructural + comportamiento | ya tiene las dos mitades; no se toca                                                                                          |
| `la-leyenda-de-mora`                   | contrato estructural                  | se queda: impide que vuelva la copia en línea                                                                                 |
| `lo-pagado-se-decide-en-un-solo-sitio` | integridad financiera                 | nueva; comportamiento de la regla + inventario fijado                                                                         |
| `quien-cobro-se-dice`                  | comportamiento, leído de texto        | se reapuntó al archivo nuevo tras mover la regla en el backend; la regla se comprobó intacta antes                            |

Las otras tres que nombran `VistaCobrador` lo hacen **solo en comentarios**: no
leen el archivo y el reparto no las afecta.

### El cambio en `jest.config.ts`

`testMatch: ['**/?(*.)+(spec|test).[jt]s?(x)']`. Sin él, el ajuste por defecto
de `next/jest` toma como suite cualquier archivo bajo `__tests__/`, así que el
arnés compartido fallaba con «must contain at least one test» sin tener nada que
ver con el producto. Comprobado que no perdió ninguna suite: 145 antes, 152
después, y las siete de diferencia son las nuevas.

## 6. Lo que se decidió NO hacer, con el dato delante

Media intervención consiste en esto.

**No se corrige el formato.** 3.931 de los 3.940 errores de ESLint del backend
son `prettier/prettier`, y 2.400 de ellos son un retorno de carro de más o de
menos, porque el repositorio mezcla finales de línea (`core.autocrlf=true` sin
`.gitattributes`). En el frontend `prettier --check` reformatearía 488 archivos.
Corregirlo no cambia ningún resultado y rompería la lectura del historial para
el otro desarrollador. Lo que sí tenía coste era que el informe de lint fuera
ilegible, y eso se resolvió dejando los hallazgos reales en cero.

**No se persiguen las dependencias circulares ni el `any`.** Hay **4 ciclos en
el backend y 34 en el frontend** —la cifra de «cero» que decían las versiones
anteriores de este informe era falsa; por qué, en el §11—. No se tocan en esta
intervención: los cuatro del backend son el patrón `forwardRef` de NestJS entre
`NotificacionesService`, `NotificacionesGateway` y `RoutesService`, y los 34 del
frontend están casi todos en el subsistema offline, que es el que no se puede
mover sin tocar los contratos de sincronización. Y 2 `any` en 85.548 líneas de
producción del backend, 1 en 120.883 del frontend; los 51 del backend están en
pruebas y son los dobles tipados, que es su sitio.

**No se tocan `routes.service.ts` ni `VistaCobrador.tsx`.** 6.744 y 4.489 líneas,
y los dos mueven dinero. El reparto exige pruebas de caracterización delante, y
en `routes.service.ts` hay además que documentar dónde está el límite
transaccional antes de separar nada, porque el encargo prohíbe fragmentar
transacciones existentes. No se empieza a medias.

**No se unifican las dos pantallas de reportes operativos.** Ver el apartado
siguiente: hace falta una decisión de negocio.

---

## 7. Lo que necesita una decisión de negocio

### 7.1 El recaudo operativo se calcula por dos caminos

Las dos pantallas de reportes operativos del frontend —533 y 345 líneas, 58
bloques repetidos entre ellas— han divergido en lo que importa:

- la del **supervisor** imprime el recaudo, la meta y el porcentaje tal como los
  manda el servidor;
- la de **admin** recalcula la meta de cada ruta en el navegador con
  `computeOperationalMetaByRouteIdsForTimeFilter`, suma eso para las cifras
  grandes, y **toma el porcentaje del servidor**.

Dos consecuencias: las dos pantallas pueden mostrar recaudos distintos el mismo
día, y dentro de la de admin el «Recaudo Total» y el «% eficiencia» que van uno
al lado del otro salen de fuentes distintas, así que dividir una cifra por la
otra no da el porcentaje que se muestra.

No se ha cambiado nada. Unificarlas obliga a elegir una de las dos cifras, y esa
elección cambia lo que cartera lee en una pantalla de dinero. El análisis con
números de línea y cómo comprobarlo está en
`credito-sur_frontend/docs/dos-pantallas-dos-recaudos.md`.

### 7.2 La paleta de los reportes no es una sola paleta

Hay **183 declaraciones de color** repartidas en 13 plantillas, y el mismo
nombre de token tiene valores distintos en plantillas distintas. No es solo la
notación ARGB frente a hexadecimal, que describe el mismo color:

| token      | valor A                  | valor B                      |
| ---------- | ------------------------ | ---------------------------- |
| `GRIS_MED` | `#94A3B8` (9 plantillas) | `#718096` (4)                |
| `AZUL_MED` | `#2676AC` (7)            | `#2B7BB5` (4)                |
| `GRIS_TXT` | `#475569` (9)            | `#2D3748` (4)                |
| `NAR_DARK` | `#D95C0F` (5)            | `#D4600A` (2), `#C05A18` (1) |

Unificarlos cambiaría el aspecto impreso de algunos reportes, y el encargo
prohíbe el rediseño visual. Cuál de los dos grises es el corporativo es una
decisión de negocio. Mientras no la haya, la extracción de la paleta no se puede
completar.

---

## 8. Resultado de las pruebas

Corrida con la máquina sin otra carga y con el PostgreSQL aislado en pie, que
es lo que faltaba para que la medición valga:

|          | Suites | Pruebas | Pasan | Fallan | No se ejecutan |
| -------- | -----: | ------: | ----: | -----: | -------------: |
| Backend  |    136 |   1.343 | 1.341 |      0 |              0 |
| Frontend |    143 |   8.933 | 8.933 |      0 |              0 |

(2 pruebas omitidas en el backend, las mismas que antes de la intervención.)

Las dos suites que piden persistencia —
`importaciones/preparacion/importacion-historica.aislada.spec.ts` y
`expediente-historico.aislada.spec.ts`— **sí corrieron y pasan** (39 s cada
una) contra el contenedor aislado de `127.0.0.1:55483`. En las corridas
anteriores fallaban con «Can't reach database server» porque Docker estaba
apagado en esta máquina, no por el código. Ya no queda ese hueco.

El centinela de rendimiento `utils/fechas-sin-formateador-por-llamada.spec.ts`
pasa. En una corrida anterior falló, y la causa era mía: lancé la suite
completa mientras corrían dos compilaciones y otro jest, y el centinela mide
microsegundos por llamada. Las mediciones de rendimiento solo valen con la
máquina sola.

Compilación de producción correcta en los dos repositorios. TypeScript sin
errores en los dos, en modo completo.

---

## 9. Riesgos residuales

1. **El reporte de gastos ahora pesa 2 MB en PDF**, como los otros doce, porque
   incrusta el logo sin comprimir en cada página. Era así en los demás desde
   siempre; ahora también en este. Si ese peso es un problema para quien lo
   descarga, el arreglo es comprimir el logo una vez, no quitarlo de un reporte.
2. **La duplicación de las exportaciones sigue en 153 bloques.** El par de
   cabeza son todavía gastos e historial de pagos con 54, que es la maquinaria
   de PDF —encabezado de página, encabezado de tabla y pie— que no se extrajo
   porque depende de la paleta de cada reporte, y la paleta está esperando
   decisión.
3. **El respaldo sigue sin comprobarse restaurando.** Del trabajo anterior:
   `pg_dump` ya está en la imagen y el criterio de éxito ya exige el volcado,
   pero generar un volcado y restaurarlo en una base aislada comparando
   recuentos está pendiente. Un archivo generado no es un respaldo hasta que se
   comprueba que se restaura.

---

## 10. Si se continúa

En el orden del diagnóstico, lo siguiente con beneficio alto y riesgo
manejable:

1. Llevar la discrepancia del recaudo operativo a decisión, y después unificar
   las dos pantallas. Son 58 bloques y la unificación está bloqueada solo por
   eso.
2. Decidir la paleta corporativa y terminar la extracción de la maquinaria de
   PDF de las exportaciones. Quedan 153 bloques en ese directorio.
3. Caracterizar `routes.service.ts` y `VistaCobrador.tsx` **antes** de plantear
   su reparto, documentando primero dónde están los límites transaccionales.

## 11. Corrección: la cifra de dependencias circulares era falsa

### Qué decía, y qué es verdad

Las versiones anteriores de este informe afirmaban **cero dependencias
circulares en los dos repositorios**, «medido sobre el grafo completo de
imports por componentes fuertemente conexos». Esa cifra no vale. Lo real,
medido con [skott](https://npmjs.com/package/skott):

|          | Archivos procesados | Ciclos |
| -------- | ------------------: | -----: |
| Backend  |                 433 |  **4** |
| Frontend |                 641 | **34** |

### Por qué el cero

El script propio (`mide-grafo.py`) construía las rutas de dos maneras distintas
sin darse cuenta. `os.walk` conserva la raíz **tal como se le pasó en la línea
de órdenes** —con barras normales, `C:/Users/.../credito-sur_backend`— y le pega
los tramos con la barra invertida de Windows. El resolvedor de imports, en
cambio, pasaba por `os.path.normpath`, que reescribe **toda** la ruta a barras
invertidas. Las dos cadenas apuntan al mismo archivo y no son iguales, así que
la comprobación `if resuelto in archivos` fallaba siempre.

El grafo acabó con **398 nodos y 0 aristas**. Tarjan sobre un grafo sin aristas
devuelve cero componentes de más de un nodo, y el script escribió «0 ciclos» con
toda naturalidad. Es la misma clase de fallo que ya costó una centinela en esta
sesión: **una medición que da el resultado bueno porque no está mirando nada**.

Lo que esto NO invalida: la cifra de duplicación. Ese cálculo trabaja sobre el
contenido leído durante el recorrido y no pasa por el resolvedor, así que el
13,84 % del backend y el 7,93 % del frontend siguen en pie.

### Los cuatro ciclos del backend

```
notificaciones.service.ts  ⇄  notificaciones.gateway.ts
notificaciones.gateway.ts  ⇄  routes.service.ts
routes.service.ts → notificaciones.service.ts → notificaciones.gateway.ts → routes.service.ts
notificaciones.module.ts   ⇄  routes.module.ts
```

Comprobados leyendo los archivos, no solo con la herramienta:
`notificaciones.service.ts:5` importa el gateway, `notificaciones.gateway.ts:17`
importa el servicio y su `:21` importa `RoutesService`, y
`routes.service.ts:20` y `:22` importan el gateway y el servicio.

Son el patrón `forwardRef` de NestJS, que es cómo el framework resuelve esto a
propósito. **No se tocan**: romperlos es rediseñar la mensajería en tiempo real,
no reorganizar código.

### Los 34 del frontend, y dónde se concentran

| Archivo                       | Ciclos en los que aparece |
| ----------------------------- | ------------------------: |
| `lib/auth/offlineAuth.ts`     |                        30 |
| `lib/offline/offlineDb.ts`    |                        29 |
| `lib/offline/syncManager.ts`  |                        24 |
| `lib/offline/offlineQueue.ts` |                        23 |
| `lib/offline/syncService.ts`  |                        23 |
| `lib/rutas-core.ts`           |                        21 |
| `services/rutas-service.ts`   |                        21 |
| `lib/offline/index.ts`        |                        13 |
| `lib/api/api.ts`              |                        12 |

El más corto es de dos archivos y es solo de tipos:
`types/domain.ts ⇄ lib/types/cobranza.ts`. El patrón de fondo es un anillo:
`api.ts → offlineAuth.ts → rutas-core.ts → rutas-service.ts → api.ts`, con el
barril `lib/offline/index.ts` cerrando varios más.

**No se tocan en esta intervención**, y la razón es la misma que gobierna todo
el encargo: el subsistema offline no se reorganiza sin tocar los contratos de
sincronización, que están explícitamente fuera de alcance. Pero ahora la cifra
está en el informe en vez de un cero inventado, y hay una herramienta que la
vuelve a dar en un comando.

### Las dos cifras no se contradicen: cuentan cosas distintas

Con el separador arreglado, el script propio da **2** en el backend y **2** en el
frontend, no 4 y 34. No es otro desacuerdo: skott enumera **ciclos distintos**
(caminos) y el script agrupa en **componentes fuertemente conexos** (nudos). Los
dos ven exactamente los mismos archivos.

|          | skott (ciclos) | script (nudos) | archivos implicados |
| -------- | -------------: | -------------: | ------------------- |
| Backend  |              4 |              2 | 5                   |
| Frontend |             34 |              2 | 18                  |

El nudo grande del frontend tiene **16 archivos** —`api.ts`, `offlineAuth.ts`,
`offlineDb.ts`, el barril `lib/offline/index.ts`, los mapeadores y la cola— y es
de donde salen los 34 caminos que lista skott. El otro es el par de tipos
`types/domain.ts ⇄ lib/types/cobranza.ts`. En el backend, los 4 caminos son el
triángulo de notificaciones (3 archivos) y el par de módulos (2).

La lectura útil es la del nudo: **no hay 34 problemas, hay uno de 16 archivos**,
y es el subsistema offline entero.

### Cómo volver a verlo

```sh
# el número y la lista, en texto
npx skott --displayMode=raw --showCircularDependencies

# el grafo, en el navegador
npx skott --displayMode=webapp
```

En el frontend conviene añadir `--ignorePattern="e2e/**"`. Las dos banderas no
se pueden combinar: `--showCircularDependencies` no es compatible con
`--displayMode=webapp`.

No se instaló nada: `npx` lo descarga y lo descarta. Se eligió skott sobre las
alternativas por tres razones medidas en este proyecto: trabaja a nivel de
**archivo** (no de paquete, que aquí sería inútil: son dos repos de un paquete
cada uno, sin `pnpm-workspace.yaml`, sin Nx y sin Turborepo), resuelve el alias
`@/` leyendo el `tsconfig.json`, y trae visor propio, así que no hay que montar
nada con Cytoscape o D3 para ver el grafo. Para vigilarlo en integración
continua la pieza adecuada sería `dependency-cruiser`, que además valida reglas;
no se ha añadido porque sería una dependencia nueva y eso necesita autorización.

---

## 5 quater. Cuarta tanda: dos reglas operativas con nueve y seis copias

El §5 del mandato pide «centralización de reglas operativas equivalentes» y
«eliminación de duplicidades que provoquen comportamientos contradictorios».
Lo que se hizo en esta tanda no es mover archivos: es **quitar copias de una
regla que ya no decían lo mismo**.

### La eficiencia de la jornada: 14 sitios, 5 techos y 5 cienes inventados

El origen único es `computeEficienciaRecaudo` en
`src/reports/meta-recaudo.ts` (backend) y `lib/eficiencia-de-recaudo.ts`
(frontend). La regla, que es la del mandato: **sin meta no hay porcentaje**
(devuelve `null`, se escribe «Sin meta»), y el porcentaje **no se recorta al
100 %**.

| | antes | después |
|---|---|---|
| sitios del frontend con su propia fórmula | 9 | 0 |
| sitios del backend con su propia fórmula | 5 | 0 |
| `Math.min(100, …)` sobre recaudo/meta | 5 | 0 |
| «si hay recaudo, 100 %» inventado | 5 | 0 |

Las contradicciones que esto cerró, no hipotéticas:

- **`routes.service.ts findOne` se contradecía a sí mismo**: sus dos ramas
  calculaban la eficiencia de dos maneras distintas para la misma ruta.
- **El listado y el detalle no coincidían**: `findAll` recortaba al 100 % y
  `findOne` no, así que la misma ruta salía con 100 % en la lista y con 137 %
  al abrirla.
- **`FinalizarRutaModal` pintaba una mentira**: sin meta mostraba «0 %
  Efectividad» en naranja, que se lee como «no cobró nada».
- **`RutaStatsCards` recibía la eficiencia y la recalculaba**, ignorando la que
  le llegaba.

El caso de referencia del mandato queda fijado como prueba: meta 730.000,
recaudo 100.000 → **13,6986 %**, sin recorte. Lo vigilan
`__tests__/la-eficiencia-no-se-recorta.test.ts` (9 pruebas, 299 archivos
barridos) y `src/reports/la-eficiencia-no-se-inventa.spec.ts` (4 pruebas, 316
archivos). Las dos centinelas están comprobadas al revés y llevan un piso
medido, porque una centinela que no mira nada pasa siempre.

**Lo que las decimales enseñaron.** Al quitar el techo de
`resolveRutaHoyKpiStats` fallaron dos pruebas (esperaban 36,5 y recibían
36,508050936575316). La pregunta no era cómo ajustar la aserción: el redondeo a
un decimal **es** un contrato, porque las pantallas imprimen ese campo tal
cual. Se restauró el redondeo y se quitó solo el techo. Las aserciones no se
tocaron. Por lo mismo se conservan las diferencias de presentación que son
deliberadas: `RutaStatsCards` con dos decimales y cortes 90/70, los reportes de
periodo con uno y cortes 80/60. Son cifras distintas, no una duplicación.

### El dinero escrito en un solo sitio

`formatCurrency` (`lib/utils.ts`) **trunca** y protege el cero negativo. Las
copias locales con `toLocaleString` redondean hacia arriba y escriben `-$ 0`,
`$ NaN` y `$ ∞`. Se unificaron las 4 copias que estaban sobre cifras de dinero
de verdad —entre ellas los tres totales del modal de utilidad del contable y la
previsualización del impacto en caja de una importación—. Lo fija
`__tests__/el-dinero-se-escribe-en-un-solo-sitio.test.ts` (7 pruebas, centinela
con piso 200 y comprobada al revés).

### Los tamaños reales sobre el HEAD de las ramas

El mandato pide verificarlos y conservar las extracciones previas. Verificados:

| archivo | líneas |
|---|---|
| `src/routes/routes.service.ts` | 4.540 |
| + `proyeccion-visitas.ts` | 1.670 |
| + `datos-visitas.ts` | 581 |
| + `ruta-operational-rules.ts` | 497 |
| + `exportar-ruta.ts` | 353 |
| + `estadisticas-listado.ts` | 202 |
| + `detalle-de-ruta-consulta.ts` | 200 |
| `components/dashboards/VistaCobrador.tsx` | 4.214 |

Las **7.000 líneas** que citaba el diagnóstico ya no están en un archivo: unas
3.500 viven en los seis módulos extraídos, todos presentes en la rama y con sus
propias pruebas. Las extracciones se conservan.

### Lo que se midió y se decidió NO hacer, con el dato delante

- **Extraer la validación de `handleRegistrarPago`.** Sus mensajes no existen
  en ningún otro sitio: no hay regla duplicada que unificar, así que solo
  movería líneas de un archivo a otro. El mandato lo prohíbe expresamente.
- **Cambiar los 10 formateadores de fecha que no son de Bogotá.** Los dos
  `formatDateUTC` nunca reciben una fecha que parsear, y ninguno de los 8
  sitios restantes recibe una fecha sin hora: `fechaPago` y `fechaRealPago`
  llegan como ISO completo con desplazamiento. Para un dispositivo colombiano
  **no cambia nada**. Límite: un dispositivo con reloj fuera de Colombia vería
  las horas corridas ahí.
- **Endurecer la rama «sin saldo» de `shouldMarkVisitaAsPagado`.** Inalcanzable
  desde sus cuatro llamadores, y el API nunca omite `montoPendiente`: 0 ausentes
  y 0 nulos en 100 créditos.

---

## 8. §7: validación integral (09-12-2026)

Todo sobre entornos aislados. **La base desplegada no se tocó**, no hay push,
ni fusión a `main`, ni despliegue.

### Pruebas unitarias

| | resultado |
|---|---|
| Backend, suite completa (`--maxWorkers=50%`) | **143 de 144 suites, 1.407 pruebas**, 2 omitidas, 1 fallo |
| Frontend, suite completa (`--maxWorkers=2`) | **166 suites, 9.170 pruebas**, 0 fallos |

El único fallo del backend es
`src/utils/fechas-sin-formateador-por-llamada.spec.ts`, que mide microsegundos
por llamada: con 8 trabajadores en paralelo el reloj de la máquina no da, y
**corrida sola pasa 6 de 6 en 0,79 s**. Es sensibilidad a la carga, no una
regresión; está anotado abajo entre las pruebas condicionadas.

### Pruebas de extremo a extremo

| suite | resultado |
|---|---|
| Dinero (`caos-dinero`, `pago-oficina`, `registrar-movimiento`, `saldo-de-caja-sin-bajar-el-libro`, `historial-contable`, `ruta-del-dia`, `jornada-simultanea`) | **18 de 18** |
| Sin señal (`sin-senal`, `sin-senal-varias-pestanas`, `el-pago-sin-senal-sube-al-volver`, `la-copia-sin-senal-esta-completa`, `la-jornada-activada-vale-sin-senal`) | **6 de 6** |

**Dos cosas que esta pasada enseñó, y las dos eran de la medición, no del
producto:**

1. **El `next start` viejo invalida la medición entera.** El servidor en marcha
   anunciaba `webpack-64ff34ee…js` y en disco estaba
   `webpack-e63a641c…js`: devolvía **500** en ese chunk, la página de login no
   renderizaba ni un campo y **todas** las suites fallaban en `entrarComo` con
   «waiting for getByPlaceholder». No era un fallo de login ni de hidratación.
   Se reinició el servidor contra el build en disco y pasó de 1 de 6 a 5 de 6.
2. **El service worker tarda unos segundos en tomar el control.** Medido con
   una sonda: en una pestaña recién abierta el registro existe de inmediato
   pero `navigator.serviceWorker.controller` sigue en `null`; a los 6 s está
   `activated` y al mando, y entonces la recarga sin red funciona.
   `sin-senal-varias-pestanas` cortaba la red antes de eso y moría con
   `net::ERR_INTERNET_DISCONNECTED` —un fallo distinto del que la prueba mide—.
   Le faltaba la precondición que su hermana
   `la-jornada-activada-vale-sin-senal` ya llevaba escrita. Añadida: 2 de 2, y
   **ninguna aserción se tocó**.

### Autorización y aislamiento de datos

Son dos preguntas distintas y la primera no contesta la segunda:

- **Autorización HTTP (quién puede llamar):** medido rol por rol en
  [`autorizacion-medida-rol-por-rol.md`](./autorizacion-medida-rol-por-rol.md)
  —1.904 peticiones, 238 endpoints × 7 roles— con **0 exposiciones**. En
  pruebas: `security/controller-guards.spec.ts` (7),
  `auth/guards/permisos.guard.spec.ts` (10), `auth/auth.controller.spec.ts` (2),
  todas sobre metadatos.
- **Contenido de la respuesta (qué trae cuando la llamada sí está
  autorizada):** medido el 09-12-2026 con los cinco roles del seed. El cobrador
  recibe 127 clientes contra los 153 del administrador y **0** fuera de los ids
  que el propio backend declara suyos; 0 pagos de otro cobrador; 0 créditos de
  un cliente ajeno. La tabla completa y su límite están en el mismo documento.

De esa medición salió **el único hueco real**: `GET /usuarios` recorta los
campos según el rol —12 para los roles de mando, 5 para COBRADOR, CONTADOR y
PUNTO_DE_VENTA— y ese recorte, escrito a propósito para no repartir los correos
de los superadministradores, **no tenía ninguna prueba**. Lo fija ahora
`src/users/el-directorio-no-reparte-correos.spec.ts` (14 pruebas), comprobado al
revés: con el recorte desactivado fallan 7 de 14 y las 4 de los roles de mando
siguen pasando.

### Compilación, tipos y lint

| | backend | frontend |
|---|---|---|
| `tsc --noEmit` | limpio | limpio |
| `eslint` en los archivos tocados | limpio | limpio |
| build de producción | `nest build` correcto | `npm run build` (`next build --webpack`) salida 0 |

`npx next build` a secas falla con un `WorkerError` de Turbopack: es fricción de
configuración previa a esta intervención, no un efecto de estos cambios. El
script del proyecto es el que hay que usar.

### Migraciones

Cerrado en [`migraciones-vs-db-push.md`](./migraciones-vs-db-push.md) con las
dos verificaciones: instalación desde cero (61 migraciones, 47 tablas, 32
cuentas, `migrate diff` **vacío**) y actualización sobre una copia aislada de una
base existente (importes, saldos, asientos y líneas idénticos al original
intacto; cuentas 26 → 32; `migrate diff` **vacío**). Queda escrito allí que el
historial de la copia fue **reconstruido** y no es una copia certificada del
historial real de Neon.

### Pruebas omitidas, y por qué

- `src/utils/fechas-sin-formateador-por-llamada.spec.ts` y
  `__tests__/lib/use-modal-dialog.test.tsx`: **sensibles a la carga**. Miden
  tiempos y renderizados con plazo; en paralelo con 8 trabajadores fallan por el
  reloj de la máquina. Pasan corridas con pocos trabajadores. No se relajó
  ningún umbral.
- Dos pruebas omitidas en la suite del backend (`skipped`), anteriores a esta
  intervención.
- **Pruebas de carga o de estrés contra el entorno desplegado**: prohibidas por
  el mandato, y el entorno tiene que seguir disponible para las pruebas de
  aceptación de cartera.
- **`db push` o cualquier escritura fuera de `credisur_e2e_fase4`**: la
  autorización no se extiende a Neon, a la base desplegada ni a `credito_sur`
  local.
- **El origen de los 6 asientos descuadrados** del juego de datos de prueba
  (180.000 en total) no se determinó: no es reproducible con el código actual
  —un pago real por el API produce un asiento cuadrado— y averiguarlo exigiría
  entrar en la base desplegada. Queda como hallazgo con su límite escrito, no
  como arreglo.

---

## 9. §8: cierre de la intervención (09-12-2026)

### Estado de los cuatro frentes autorizados, uno por uno

| frente | estado | lo que lo fija |
|---|---|---|
| **§1 Equivalencia online/offline** | cerrado, con la diferencia que queda medida y documentada | `lib/offline/reconstruir-jornada.ts` + `__tests__/lib/offline/reconstruir-jornada.test.ts`. De 3 tarjetas sin red contra 23-25 con red, a 45-46 contra las 44 obligaciones de `daily-visits`. La diferencia restante está escrita en `docs/la-jornada-sin-red-no-trae-a-todos.md`: con señal se ocultan las 17 ya cobradas hoy, y la copia local no puede datar un abono parcial porque el backend deja `fechaPago` en `null` mientras la cuota está PARCIAL. |
| **§2 Clasificación de abonos parciales** | cerrado | `clasificarCumplimientoDeLaObligacion` y `estadoDeVisitaSegunCumplimiento` en `lib/rutas-core.ts`; `__tests__/el-abono-parcial-no-es-cumplimiento.test.ts` (22 pruebas). Un abono de 5.000 sobre una cuota de 36.000 ya no deja al cliente «pagado» para la oficina mientras el cobrador lo ve pendiente. |
| **§3 Meta y eficiencia de recaudo** | cerrado | `src/reports/meta-recaudo.ts` manda. Caso de referencia del mandato fijado: meta 730.000 / recaudo 100.000 → **13,6986 %**, sin recorte al 100 %. 14 sitios unificados, 5 techos artificiales y 5 cienes inventados retirados, dos centinelas con piso medido y comprobadas al revés. |
| **§4 Solicitudes redundantes** | cerrado, con su efecto real dicho sin adornos | `Map` de GET en vuelo en `lib/api/api.ts`; `lib/api/dos-peticiones-iguales-a-la-vez.test.ts` (8 pruebas, 4 fallan sin el `Map`). Su efecto medido es de 1 a 2 peticiones por arranque en frío en dos pantallas. **No había una tormenta de peticiones redundantes que arreglar**, y así está escrito en `docs/las-peticiones-que-se-repiten.md`. La pasada final: 7 roles × 112 pantallas, **0 respuestas 429**. |

### Riesgos residuales que quedan en pie

1. **Entre pestañas sin Web Locks.** En un navegador sin `navigator.locks` el
   código cae al mutex de módulo, que no cubre varias pestañas: pueden salir
   **solicitudes redundantes**, no cobros duplicados. La segunda barrera es la
   idempotencia del backend —seis modelos con `idempotencyKey @unique` y la
   clave generada **una vez al encolar**, no al enviar—, así que todo reintento
   y toda pestaña mandan la misma clave. Por mandato expreso no se añade ningún
   mecanismo nuevo de bloqueo.
2. **Los 6 asientos descuadrados** del juego de datos de prueba (180.000). No
   reproducibles con el código actual, origen no determinado, invisibles a una
   consulta ingenua por los NULL y detectables con la propia reconciliación del
   producto, que ya usa `coalesce`. Hallazgo, no arreglo.
3. **La vía de reverso de `payments.service.ts`** escribe un asiento directo
   sin pasar por la validación de partida doble de `registrarAsiento`, y mapea
   `debitAmount: line.creditAmount || null`, que convierte un 0 legítimo en
   `null`. **No se tocó**: está fuera del alcance autorizado.
4. **Dos llaves foráneas `NOT VALID`** en la base desplegada, y el respaldo
   **no se ha probado restaurándolo**.
5. **Fechas en un dispositivo con reloj fuera de Colombia**: 8 sitios
   formatearían la hora corrida. Para un dispositivo colombiano no cambia nada,
   que es por lo que no se tocaron.
6. **El historial de migraciones de la copia de prueba fue reconstruido**, no es
   una copia certificada del historial real de Neon.
7. **~3.914 hallazgos de lint previos** en el backend, casi todos ruido de
   CRLF/`endOfLine` en 74 archivos. Ninguno en los archivos tocados.
8. **`e2e/sesion.ts`** arrastra la incoherencia de dominios del seed
   (`@creditosur.com` para administración, `@credisur.com` para el resto): no es
   un descuido de la prueba, pero confundirlos da un 401 que parece de
   contraseña.
9. **Siete contenedores de sondeo parados** de sesiones anteriores
   (`credisur-e2e`, `credisur-rc-01-local`, `credisur-quien`, `credisur-p14`,
   `credisur-dev`, `credisur-capacidad-free`, `credisur-rutas-rc-p0`). Ocupan
   disco; no se borran sin pedirlo.

### Lo que NO se hizo, por mandato

Nada de `push`, ni fusión a `main`, ni despliegue. No se tocó la base
desplegada, ni Neon, ni `credito_sur` local, ni la configuración de Render,
Vercel o Neon. No se corrieron pruebas de carga contra el entorno desplegado,
que sigue disponible para las pruebas de aceptación de cartera. La autorización
de `db push` se usó solo sobre `credisur_e2e_fase4`.
