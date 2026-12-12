# CrediSur: cierre local de sincronización, capacidad y seguridad

## Sincronización de cuotas

El frontend anterior reunía IDs de todas las páginas en memoria. Un crédito
podía aparecer de nuevo por el solapamiento o por un cambio de página, y la
cola desaparecía al cerrar la pestaña. Ahora cada página de créditos guarda
sus pendientes y su cursor en una única transacción de IndexedDB. Cada crédito
tiene una entrada y una revisión; la confirmación solo consume esa revisión
para la sesión, usuario y alcance vigentes. Las cuotas se descargan de a 100.
Una respuesta incompleta o un corte no confirma las cuotas que faltan.

El backend ofrece el cursor estable `actualizadoEn, id`, con corte superior
devuelto por el servidor. El solapamiento de 60 segundos entre ventanas se
conserva; los créditos ya confirmados con la misma marca no vuelven a pedir
cuotas. Un lote recibido pero no confirmado en almacenamiento local puede
reintentarse. Chromium serializa esta descarga entre pestañas mediante Web
Locks; la comparación del cursor y de la revisión protege las escrituras
también donde ese mecanismo no esté disponible.

El corte fija el límite de lectura, no mantiene una transacción abierta
entre solicitudes HTTP. El solapamiento no garantiza recuperar escrituras
que se hagan visibles con una marca anterior a la ventana de 60 segundos,
ni distingue dos versiones del mismo crédito con exactamente la misma
marca. Sí separa créditos distintos que comparten fecha.

Se retiró el arranque duplicado en el login: la página iba a iniciar la
descarga y acto seguido provocaba una navegación completa, interrumpiendo
la confirmación del primer lote. Ahora la descarga inicial se inicia
únicamente en el documento de destino. En la sonda se pasó de 17 lotes
HTTP 200, con 100 IDs retransmitidos, a **16 HTTP 200, 1.600 IDs distintos
y ninguno repetido** después del corte. Hubo además un intento fallido
inyectado. La reanudación desde el nuevo documento tardó 28,32 s; contó 87
peticiones a la API durante el recorrido completo (no solo cuotas). Los
lotes offline exitosos transfirieron 13.651.856 bytes de respuesta,
persistieron 33.600 cuotas y conservaron la operación de pago pendiente.
Fue una prueba funcional a 0,5 vCPU, no un tiempo de referencia de Free.

En Chromium también se comprobó que la segunda pestaña no inicia otra
descarga mientras la primera tiene el turno, que un cambio de asignación
en PostgreSQL retira del dispositivo anterior el cliente, el crédito y
sus cuotas, y que al entrar con otro usuario desaparece la copia anterior
sin perder un pago pendiente. El caso de recibir una ruta completa con un
cursor ya avanzado no se incluyó en esa sonda; la concesión y la retirada
del alcance son pruebas distintas.

En PostgreSQL sintético se recorrieron 8.101 créditos con la misma marca,
en 82 páginas y sin repetir IDs. Una baja realizada después del corte se
recuperó en la ventana siguiente. El delta de clientes conserva otro cursor:
en un fixture de 5.101 clientes con la misma marca no logra superar los 200
primeros. No se debe equiparar la prueba del cursor de créditos con una
validación completa de ese caso de clientes.

La compilación final pasó las ocho E2E (26,3 s usando el fixture alineado),
manteniendo la expectativa original de dos lotes con 28 créditos en la
ruta del cobrador. La expectativa no es un límite del contrato para una
cartera de miles.
El backend nuevo es compatible con el frontend anterior. El frontend nuevo
requiere el backend actualizado para el delta de créditos: si falta la
confirmación de ventana, no avanza el cursor. Desplegar primero el backend
cuando se autorice, no al revés.

## Capacidad bajo las restricciones de Free

Usar [consultar-volumen-operativo.sql](consultar-volumen-operativo.sql) desde
una sesión autorizada del PostgreSQL desplegado y compartir únicamente los agregados. El
script usa una transacción de solo lectura; no necesita exponer tokens,
nombres, documentos ni importes. Se comprobó en PostgreSQL aislado.

Los ensayos son locales con datos sintéticos, no mediciones de producción.
Límites durante las mediciones: 0,1 vCPU, 512 MiB, sin swap adicional, pool de
3 y Argon2 con un cupo. PostgreSQL estaba en otro contenedor del mismo equipo;
no se incluyen latencia del PostgreSQL remoto, arranque en frío en Render ni competencia
real con otros usuarios. El detalle medido es `daily-visits` del cobrador;
sync mide una página HTTP, no la reconstrucción entera de la copia.

**Matriz con clientes y créditos en la misma ruta.** En la primera ronda,
el generador había asociado los créditos a rutas distintas de las de sus
titulares. Se alinearon exclusivamente los préstamos sintéticos; no se
cambiaron pagos. La matriz inicial sirvió para localizar la contención y
orientar la repetición, no para dimensionar el detalle.

La repetición hizo dos tandas por combinación: 2 solicitudes de a una
y hasta 6 solicitudes en tandas de tres. Percentiles por rango más
próximo sobre respuestas HTTP 200. El p95 y p99 observados coinciden con
el máximo: la muestra no mide percentiles de cola representativos.
CPU por intento es el delta del contador del contenedor dividido por
intentos, incluyendo trabajo de fondo. Memoria es el pico acumulado.

| Clientes | Operación | Simultáneas | HTTP 200/total | p50/p95/p99 (ms) | CPU-s/intento | Pico MiB |
|---:|---|---:|---:|---:|---:|---:|
| 143 | Listado de rutas | 1 | 2/2 | 1304/2247/2247 | 0.204 | 239 |
| 143 | Listado de rutas | 3 | 6/6 | 4403/5097/5097 | 0.167 | 239 |
| 143 | Detalle del cobrador | 1 | 2/2 | 896/1673/1673 | 0.162 | 239 |
| 143 | Detalle del cobrador | 3 | 6/6 | 1771/1969/1969 | 0.077 | 239 |
| 143 | Dashboard | 1 | 2/2 | 700/2458/2458 | 0.179 | 239 |
| 143 | Dashboard | 3 | 6/6 | 2298/3265/3265 | 0.099 | 239 |
| 143 | Primera página de sync | 1 | 2/2 | 603/2673/2673 | 0.193 | 239 |
| 143 | Primera página de sync | 3 | 6/6 | 1370/3700/3700 | 0.092 | 239 |
| 500 | Listado de rutas | 1 | 2/2 | 2973/4403/4403 | 0.477 | 228 |
| 500 | Listado de rutas | 3 | 6/6 | 10495/15858/15858 | 0.459 | 228 |
| 500 | Detalle del cobrador | 1 | 2/2 | 3055/4230/4230 | 0.424 | 228 |
| 500 | Detalle del cobrador | 3 | 6/6 | 8363/10309/10309 | 0.340 | 228 |
| 500 | Dashboard | 1 | 2/2 | 1700/4277/4277 | 0.336 | 228 |
| 500 | Dashboard | 3 | 6/6 | 2903/5657/5657 | 0.150 | 228 |
| 500 | Primera página de sync | 1 | 2/2 | 1978/3394/3394 | 0.292 | 228 |
| 500 | Primera página de sync | 3 | 6/6 | 3262/5796/5796 | 0.162 | 228 |
| 1.000 | Listado de rutas | 1 | 2/2 | 10001/11067/11067 | 1.105 | 232 |
| 1.000 | Listado de rutas | 3 | 6/6 | 14261/20663/20663 | 0.613 | 232 |
| 1.000 | Detalle del cobrador | 1 | 2/2 | 5495/7178/7178 | 0.698 | 232 |
| 1.000 | Detalle del cobrador | 3 | 6/6 | 14878/17809/17809 | 0.567 | 232 |
| 1.000 | Dashboard | 1 | 2/2 | 2700/7566/7566 | 0.527 | 232 |
| 1.000 | Dashboard | 3 | 6/6 | 7772/8307/8307 | 0.286 | 232 |
| 1.000 | Primera página de sync | 1 | 2/2 | 1294/2770/2770 | 0.242 | 232 |
| 1.000 | Primera página de sync | 3 | 6/6 | 3898/5494/5494 | 0.174 | 232 |
| 2.500 | Listado de rutas | 1 | 2/2 | 15996/23466/23466 | 2.017 | 220 |
| 2.500 | Listado de rutas | 3 | 1/3 | 23283/23283/23283 | 1.054 | 222 |
| 2.500 | Detalle del cobrador | 1 | 2/2 | 9400/21404/21404 | 1.549 | 222 |
| 2.500 | Detalle del cobrador | 3 | 0/3 | —/—/— | 1.036 | 226 |
| 2.500 | Dashboard | 1 | 2/2 | 6702/11056/11056 | 0.981 | 240 |
| 2.500 | Dashboard | 3 | 6/6 | 9796/10754/10754 | 0.393 | 240 |
| 2.500 | Primera página de sync | 1 | 2/2 | 997/2985/2985 | 0.265 | 240 |
| 2.500 | Primera página de sync | 3 | 6/6 | 3201/5075/5075 | 0.158 | 240 |

Volúmenes (clientes, créditos y cuotas): **143/139/2.938**,
**500/800/16.800**, **1.000/1.600/33.600** y **2.500/4.000/84.000**.
No se escaló a **5.000/8.000/168.000** para decidir capacidad después de
observar latencias operativamente altas y el fallo del listado con
concurrencia en la primera ronda. No confundirlo con el fixture grande
de la prueba funcional de sincronización.

Fallos de la repetición alineada:

- 2.500, Listado de rutas, 3 simultáneas: timeout HTTP de la sonda (30 s), HTTP 500.
- 2.500, Detalle del cobrador, 3 simultáneas: timeout HTTP de la sonda (30 s), timeout HTTP de la sonda (30 s), timeout HTTP de la sonda (30 s).

En la ronda inicial se vieron las tres conexiones ocupadas y hasta 10
esperas simultáneas bajo carga avanzada. Hubo espera ya en el arranque de
escenarios menores; no se fija con estos datos un umbral preciso de
saturación sostenida. En la ronda alineada de 2.500 clientes, los logs
registraron timeouts de adquisición en rutas y en trabajos de fondo
durante las primeras tandas. Los timeouts HTTP de la sonda son de 30 s
y no prueban una causa individual para cada solicitud. Pico de la
ronda alineada: **240 MiB**.

La navegación de Chromium con 143 clientes alineados tardó **16,25 s**
en recibir el listado y **16,48 s** hasta que la tabla de cinco rutas
fue visible. Son condiciones de navegación (login y arranque activos),
no el endpoint aislado. Con 500 clientes, el listado ya llegó a 15,86 s
con tres solicitudes simultáneas; con 1.000, a 20,66 s. No hay base para
garantizar Free para uso concurrente sin contrastar los conteos reales
y un objetivo de latencia. No se reescribió el cálculo financiero de rutas.

El dashboard sí tuvo una corrección puntual de compatibilidad con
PostgreSQL: el ranking referenciaba nombres de tablas de Prisma en lugar
de las tablas físicas y comparaba IDs de texto como UUID. El cambio
conserva el cálculo y se verificó con pagos sintéticos en el período.

Proyección agregada por ruta: es una opción si el volumen real sitúa
el despliegue cerca del límite. Antes de adoptarla, medir las filas y CPU
del listado y comparar el resultado por ruta y fecha de Bogotá:
capital, amortización, recaudo confirmado y metas. No reemplazar el
cálculo actual antes de demostrar paridad e impacto.

## Entrega prioritaria de seguridad

La candidata completa ya contiene `4b5f8c1` (aislamiento del delta),
`1cbe9c4` (cupo Argon2), `b420b9c` (revocación de permisos) y `fc88c37`
(IDs autorizados para la poda offline). También incluye la protección de
respaldos de `f50aa72`. Una rama prioritaria tomaría como base los SHA exactos
de ambos despliegues, con su contrato de API y la poda del frontend: publicar
solo el filtro del backend no elimina datos antiguos de IndexedDB. Sin esos
SHA no se puede decidir qué cambios complementarios necesita ni verificar
su compatibilidad. No se creó una rama desde `origin/main` por suposición.

La revisión de dependencias identifica que `b420b9c` modifica el servicio
de autenticación que ya contiene el cupo de `1cbe9c4`, y que el frontend
necesita su poda (`184b07df`) y el aislamiento de dueño de la copia
(`35c395da`, reforzado en `21fb3029`) para aprovechar `fc88c37`. Los
respaldos requieren portar los controles pertinentes de `f50aa72` sin
habilitar el XLSX. No se necesita trasladar el generador sintético
incluido en el commit del delta. Pasaron 53 pruebas dirigidas de backend
y 31 de frontend. Eso no certifica un despliegue desconocido.

Etiqueta local anotada: `rc/2026-12-03-sync`. Código etiquetado:

- Backend: `9e29ea4ef3e0948af56364cb25ec85345e32ec1b`
  (dashboard), sobre `c111df1fb516e48cb5c310839b296ca2e2679d59`
  (cursor del delta).
- Frontend: `bcafd0b8fcb9a716e9c8d10b70ddadf4ac493862`.

No se hicieron cambios productivos ni se modificaron los parámetros de
seguridad, el histórico de `Pago.rutaId`, los asientos o el respaldo XLSX.
