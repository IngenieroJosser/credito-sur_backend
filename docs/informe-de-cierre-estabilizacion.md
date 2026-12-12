# Informe de cierre — versión de estabilización

Fecha: 2026-12-03. Hora de Bogotá.

Estado: **nada publicado**. 28 commits en el backend y 23 en el frontend, los 51
en `main` local. No se ha hecho `push` ni se ha desplegado, y no se ha tocado
producción en ningún momento. Todas las mediciones de este informe salen de
bases sintéticas locales (`credito_sur_test`, `fase3_pruebas`) o de contenedores
de prueba con los límites de Render.

Este documento recoge los doce puntos del encargo de cierre: qué quedó hecho,
qué se midió, qué se decidió **no** hacer y por qué, y qué necesita una decisión
que no es mía.

---

## Resumen en una página

**Lo que estaba roto y ya no lo está:**

|                            | antes                                                        | ahora                                                           |
| -------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------- |
| `GET /routes`              | mataba el contenedor (`exit=137 oom=true`), incluso con 3 GB | 8 peticiones seguidas, todas 200, RSS plano en 270 MB           |
| proceso de mora a medias   | decía «Fin» y se quedaba callado                             | registra ERROR con el paso, el motivo y lo que sí se hizo       |
| candado del respaldo       | se quedaba trabado para siempre                              | caduca a la hora y la fila trabada se cierra con su motivo      |
| E2E apuntando a producción | nada lo comprobaba                                           | corta al cargar la configuración, antes de que exista un runner |

**Lo que se midió y se decidió NO hacer:** recortar columnas del préstamo en
`/routes` (−608 ms, pero sobre una pantalla de dinero), quitar los `Decimal` de
las cuotas (−618 ms, lo mismo), recortar columnas de clientes (no cambia nada:
89 vs 97 ms), y la corrección masiva de formato. El detalle está en
`deuda-tecnica-despues-del-despliegue.md`.

**Lo que sigue roto a propósito, documentado:** el respaldo en Excel agota el
heap con la cartera entera. Un respaldo que se cae es malo; uno que se guarda
con la mitad de las filas es peor, y reescribirlo en streaming es un trabajo
propio.

**Lo que necesita una decisión tuya:** cómo se presenta el costo de artículos
vendidos (cuenta `5.1`), y la autorización del relleno histórico de
`Pago.rutaId`. Ninguna de las dos la tomo yo.

---

## 1. Arranque y migraciones

Las migraciones corrían **antes** de validar el entorno, así que un despliegue
sin una variable crítica dejaba la base migrada y el servicio muerto: el peor
orden posible, porque deja el sistema a medio camino sin nadie que lo sepa.
Arreglado y con prueba; el arranque se midió con los límites de Render.

No se aplicó ninguna migración sobre producción, como pedías.

## 2. `GET /routes` y la memoria

**La causa no era la que yo creía al principio, y lo digo porque cambia dónde
hay que mirar la próxima vez.** Atribuí el OOM al `include` anidado de tres
niveles y reescribí la consulta a cuatro consultas planas. El contenedor
siguió muriendo: a 512 MB y también a 3 GB.

Lo que lo mataba era un `new Intl.DateTimeFormat` construido **dentro** de
`toBogotaDayKey`, llamado desde el comparador de un `sort` sobre las cuotas de
cada crédito: unas 100.000 veces por ruta. Medido con 100.000 llamadas:

    construido en cada llamada    7.176 ms    RSS +1.569 MB   heap +20 MB
    reutilizado                     105 ms    RSS     +0 MB   heap  +5 MB

68 veces más lento, y **la memoria no está en el heap de JS**: es de ICU. No la
ve `heapUsed`, no la recoge el recolector de basura, y subir
`--max-old-space-size` no podía arreglarlo —lo cual explica por qué no lo
arreglaba—. El síntoma exacto: RSS en 2.436 MB con el heap en 266 y `external`
en 8.

Con el formateador izado a nivel de módulo: 8 peticiones seguidas, todas 200,
RSS plano en 270 MB, cgroup 238/512, pico 241 MB, cero reinicios.

La reescritura a consultas planas se quedó —es más barata y tiene prueba de
paridad— pero **no era la causa**: costaba +31 MB por ruta, no 1.050.

Queda una latencia de ≈10,4 s por petición a 0,5 CPU, desglosada en
`despliegue-de-estabilizacion.md` §7. Los dos recortes siguientes están medidos
y **no** se hicieron: son caminos de dinero, y un `select` convierte en
`undefined` la columna que no declara, que en una pantalla de dinero se la come
un `|| 0` sin que nada falle a la vista.

## 3. Capacidades offline

Se conservaron todas. El delta (`GET /clients?desde=`) tiene dos vocabularios,
«cambió» y «se borró», y **ninguno de los dos sabe decir «ya no te toca»**: un
cliente reasignado a otra ruta sale del alcance del cobrador anterior, deja de
aparecer en su delta y nunca se borra, así que su nombre, dirección, teléfono y
deuda se quedan en ese teléfono indefinidamente. El servidor tampoco puede
avisarlo: al cambiar el cobrador de una ruta, las filas pasan a apuntar al
nuevo y del anterior no queda rastro.

La única comprobación fiable es al revés: el aparato pregunta qué le
corresponde y poda el resto. Las guardas son la mitad que importa y cada una
tiene su prueba: con copia parcial no se poda, si no se pudo pedir la lista no
se borra a ciegas, una respuesta con un total que no cuadra se rechaza, y la
cola de pagos sin enviar no se toca nunca. Una lista vacía sí es una orden
válida.

No se hace descarga completa desde 1970 cuando hay copia local válida y cursor
consistente.

## 4. Seguridad

**WebSockets: sin hallazgos.** Hay JWT en el handshake, el usuario tiene que
estar `ACTIVO`, `register` rechaza un `userId` que no sea el suyo, y los
mensajes llevan solo identificadores y nombres de acción; las pantallas vuelven
a pedir los datos por la API, que sí filtra por rol.

**Registros de acceso: no hay evidencia de uso indebido, y tampoco de lo
contrario.** `registros_auditoria` guarda solo acciones de escritura;
`Usuario.ultimoIngreso` es una sola marca que se sobrescribe. No hay historial
de inicios de sesión ni registro de lecturas. El defecto de aislamiento del
delta era una **lectura**, así que no pudo dejar rastro: con lo que hay no se
puede afirmar que hubo filtración ni que no la hubo. Si eso importa, lo que
falta es registrar lecturas y conservar los inicios de sesión; es un trabajo
aparte y lo dejo propuesto, no hecho.

**Respaldos: cuatro defectos medidos, tres arreglados.**

1. `pg_dump` no existía en la imagen Alpine (el respaldo nunca podía correr).
2. El `BACKUP_DIR` por omisión no era escribible.
3. `ensureDir` estaba **fuera** del `try`, así que cuando fallaba dejaba la
   fila en `EN_PROCESO` para siempre y ningún respaldo posterior podía
   arrancar. Lo viví: tuve que borrar la fila a mano dos veces durante las
   mediciones. Ahora el candado caduca a la hora y la fila trabada se cierra
   como `FALLIDO` diciendo por qué.
4. El camino del Excel agota el heap con la cartera entera: `exit=139`,
   `oom=false`, a los 23 s, con 309 de 512 MB. **Este no se arregló**, a
   propósito y documentado.

## 5. `Pago.rutaId`

La columna se añadió sin rellenar: **91 filas de 64.091**. Filtrar pagos por
ella esconde el dinero de los días viejos; para acotar van `fechaOperativa` o
`cobradorId`.

El relleno histórico **no se ha ejecutado**: no está autorizado. Y no se puede
hacer bien de forma automática, porque usar la ruta actual del cliente como
ruta histórica sería inventar: `asignaciones_rutas` solo tiene `activa` y un
`actualizadoEn` que se sobrescribe, así que no hay historia que consultar. El
procedimiento está en `relleno-ruta-id-de-pagos.md` y espera tu autorización.

## 6. Contabilidad — esto necesita una decisión tuya

Hay un desacuerdo real entre backend y frontend sobre la cuenta **`5.1`, Costo
de Artículos Vendidos**: en `credito_sur_test` son 80 líneas por 28.000.000; en
`fase3_pruebas`, 4 líneas.

- El backend, al calcular el impacto en resultados de cada movimiento, suma las
  cuentas `4.x` **y** las `5.x`.
- El frontend, en `esEgresoOperativoContable`, exige `startsWith('4.')`.

Así que el mismo costo aparece o no según por dónde se mire, y por dos
mecanismos distintos: si el asiento tiene línea de ingreso, el costo queda
escondido dentro del movimiento de la venta (el código de cuenta cae a `3.4`);
si no la tiene, el movimiento llega como `5.1` y el clasificador del frontend lo
descarta.

**Cómo debe presentarse un costo de ventas es una decisión del negocio, no
mía**, y sigue en pie que un costo contable no se convierte automáticamente en
una salida de efectivo. Lo dejo señalado con los números delante. Cuando me
digas cuál de las dos lecturas es la correcta, el arreglo es de una tarde.

No se modificó ningún asiento histórico.

El Historial de Ingresos se validó con los asientos disponibles en el entorno de
pruebas y esa evidencia se conserva. **No afirmo que el incidente original de
producción quede confirmado**: ese mismo escenario no se ha verificado.

## 7. Carga sostenida

Corrida limpia de **62,5 minutos** contra la imagen de `HEAD`, con los límites
de Render (512 MB, 0,5 CPU) y la base sintética atada:

- **3.634 de 3.634 peticiones correctas, cero fallos**, 0,97 req/s.
- Memoria en meseta: RSS 199 → 315 MB; heap 95-221; cgroup 151-329 de 512, pico 341. Sin reinicios y sin OOM.
- Pool de 3 conexiones con hasta 29 esperando y **ningún tiempo de espera
  agotado**.
- Retraso del bucle de eventos entre 37 y 248 ms.
- Argon2: 102 operaciones, **cero rechazos**, con cupo 1, cola 10 y espera
  máxima de 45.000 ms confirmados en `/health`.
- **Cero líneas de ERROR** en el registro.
- `/routes` a concurrencia 3: p50 17.575 ms, p95 29.791, p99 35.492.

El rendimiento **no** es comparable con la corrida anterior de 12.477
peticiones: aquella corrió sobre el juego de datos hueco, donde ningún crédito
estaba en la ruta de su cliente y el camino caro no se ejecutaba.

Los resultados de corridas interrumpidas por el entorno se descartaron y no se
usan como prueba.

## 8. Argon2

Se mantienen `ARGON2_MAX_CONCURRENTE=1`, `ARGON2_COLA_MAXIMA=10` y
`ARGON2_ESPERA_MAXIMA_MS=45000`, verificados en `/health` del contenedor que
corrió la prueba de carga. No se redujo ningún parámetro criptográfico y no se
volvió a cuatro operaciones concurrentes. La cola no se alargó: con 102
operaciones y cero rechazos, alargarla no habría cambiado ningún resultado.

## 9. Pruebas, compilación y entorno

|                           | resultado                                      |
| ------------------------- | ---------------------------------------------- |
| Backend, suite completa   | 129 suites, **1.298 pruebas**, 0 fallos, 310 s |
| Backend, `tsc --noEmit`   | limpio                                         |
| Backend, `npm run build`  | correcto                                       |
| Frontend, suite completa  | 138 suites, **8.881 pruebas**, 0 fallos, 13 s  |
| Frontend, `tsc --noEmit`  | limpio                                         |
| Frontend, `npm run build` | correcto                                       |

De las pruebas del backend que necesitan PostgreSQL de verdad: las dos
`*.aislada.spec.ts` corren contra la base aislada y pasan; la de
`cierres-del-listado` está cerrada con `PROBAR_CIERRES_POSTGRES=1` y, abierta
contra el PostgreSQL local, pasa también. O sea: **ninguna prueba se saltaba en
silencio**. De paso, el `DATABASE_URL` de `.env.test` apuntaba a un puerto que
ya no existía; corregido (es un archivo local, fuera de git).

**Ninguna prueba E2E puede usar producción**, y aquí hay una corrección que me
toca: la guarda que escribí duplicaba una que ya existía en
`lib/backend-de-pruebas.ts`. Peor aún, la que ya existía tenía un defecto que me
bloqueó a mí mismo: leía solo `process.env`, así que con
`NEXT_PUBLIC_BASE_URL` en `.env.local` —la configuración que documenta el propio
repo— cortaba la suite entera diciendo «no hay variable configurada». El
`globalSetup` de Playwright corre en Node pelado y los archivos `.env` los carga
Next, en el proceso hijo. El mismo hueco dejaba pasar el único caso que ha
ocurrido de verdad: la URL de Render escrita en ese mismo archivo. Fallaba por
los dos lados.

Ahora hay **una sola regla**, la de `lib/backend-de-pruebas.ts`, que lee los
archivos `.env` en el orden de precedencia de Next y dice de qué archivo sale el
valor. La guarda de Playwright sigue existiendo porque aporta tres cosas que la
otra no cubría: comprueba también la URL de la app, vigila las cuatro variables
con que el navegador elige backend, y corta al cargar la configuración, antes de
que exista un runner.

**Una consecuencia que conviene que sepas:** la regla única permite la LAN de la
oficina (`192.168.x`, `10.x`, `172.16-31.x`), porque así estaba decidido y
escrito —el servidor de contingencia vive ahí—. Mi guarda la prohibía. Si
prefieres que las E2E tampoco corran contra la LAN, se cambia en un sitio
(`PERMITIDOS`) y vale para las dos.

Ninguna prueba se modificó para obtener un resultado verde.

## 10. Formato y lint

**3.618 marcas**, de las cuales 3.599 son de formato y unas 30 son reales. La
corrección masiva **no se hizo**, como pedías. Los archivos que toqué quedan
igual de limpios que estaban: los que ya avisaban en `HEAD` siguen avisando por
lo mismo de antes, no por lo que escribí.

Tampoco se empezó ninguna transformación hexagonal.

## 11. Versiones desplegadas

**No se pueden verificar desde aquí**, y esto es un límite, no una conclusión:

- Vercel responde 403 al proyecto (ámbito `erick-000s-projects`). Para
  comprobarlo haría falta que autorices el acceso al equipo.
- El backend de Créditos del Sur no está en el espacio de trabajo de Render al
  que llego, y no hay `render.yaml` en el repo.

Lo único que puedo afirmar con certeza es lo local: 28 commits de backend y 23
de frontend sin publicar, y ambos árboles de trabajo limpios.

## 12. Lo que queda, en orden

1. **Decisión tuya:** la presentación del costo de artículos vendidos (§6).
2. **Autorización tuya:** el relleno histórico de `Pago.rutaId` (§5).
3. **Autorización tuya:** `push` y despliegue. Nada se ha publicado.
4. El respaldo en Excel en streaming (§4.4), que es un trabajo propio.
5. Registrar lecturas e inicios de sesión, si quieres poder responder la
   pregunta de la §4 la próxima vez.
6. La deuda técnica ordenada por lo que obliga a arreglar la misma cosa dos o
   tres veces: `deuda-tecnica-despues-del-despliegue.md`.
