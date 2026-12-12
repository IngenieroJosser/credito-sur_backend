# Despliegue de la versión de estabilización

Procedimiento para subir los cambios de esta tanda, y cómo volver atrás si hace
falta. Escrito para quien ejecute el despliegue, que puede no ser quien escribió
el código.

**Nada de esto se ha ejecutado.** Los commits están en `main` local, sin
empujar, en los dos repositorios.

---

## 1. Lo primero: esto ya no es solo código

El rollback de las tandas anteriores se podía describir como «volver al commit
anterior». **Esta ya no.** Hay una migración nueva:

    src/prisma/migrations/20261202000000_indice_cursor_delta_offline/

Su contenido completo son dos líneas:

```sql
CREATE INDEX IF NOT EXISTS "Cliente_actualizadoEn_idx" ON "Cliente"("actualizadoEn");
CREATE INDEX IF NOT EXISTS "Prestamo_actualizadoEn_idx" ON "Prestamo"("actualizadoEn");
```

**Es compatible hacia atrás.** Un índice es transparente para el código: la
instancia anterior sigue funcionando con los índices puestos, sin saber que
existen. Por eso el orden normal de Render —migrar y luego cambiar el código—
no abre ninguna ventana de incompatibilidad en este despliegue.

Lo que sí cambia es el rollback: si se vuelve al código anterior, **los índices
se quedan**. No hay que quitarlos (no estorban, y quitarlos devolvería la
lentitud del cursor del delta: medido, `Prestamo` pasa de 2,83 ms a 0,38 ms con
el índice).

---

## 2. Respaldo antes de empezar

Aunque la migración sea aditiva, el respaldo va igual, porque el
`migrate deploy` escribe en `_prisma_migrations` y porque el arranque corre
`resolve-route-activation-migration.js`, que marca una migración como revertida
para volver a aplicarla.

```bash
pg_dump "$DATABASE_URL" --format=custom --file=credisur-antes-de-estabilizacion.dump
```

Comprobar que el archivo no está vacío y guardar su tamaño. Si el proveedor
activo ofrece recuperación a un punto en el tiempo, registrar el origen y
la hora de corte. Esa opción no sustituye comprobar el volcado mediante una
restauración en un destino aislado autorizado.

---

## 3. El orden del despliegue

Backend primero, frontend después. Los dos cambios de contrato de esta tanda
van en ese sentido:

| Cambio                                          | Si el backend va primero                | Si el frontend va primero                                                         |
| ----------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------- |
| `GET /clients/ids-autorizados` (nuevo)          | el frontend viejo no lo pide: nada pasa | el frontend nuevo recibe **404** y la poda se omite sola, con su motivo en el log |
| La política de descarga por rol (solo frontend) | sin efecto                              | sin efecto en el servidor                                                         |

O sea que el peor caso de equivocarse en el orden es que la poda no se ejecute
durante unos minutos, que es el comportamiento de hoy. **No hay ventana
destructiva.**

1. **Verificar la configuración del servicio en Render.** Con el cambio de
   arranque de esta tanda, un despliegue al que le falte una variable crítica ya
   no migra la base: se detiene antes. Comprobar que estén `DATABASE_URL`,
   `JWT_SECRET` y `SETUP_SECRET` (los tres con 32 caracteres o más los dos
   últimos). Las de Argon2 **no hay que ponerlas**: sus valores por omisión son
   exactamente los exigidos —concurrencia 1, cola 10, espera 45.000 ms—.
2. **Empujar el backend** y esperar a que `/health` conteste. A 0,1 CPU el
   arranque tarda, medido, **unos 200 segundos** hasta la primera respuesta (a
   0,5 CPU son 33). Si el _health check_ de Render tiene un plazo más corto que
   eso, hay que ampliarlo o el servicio se reiniciará en bucle creyendo que no
   arrancó.
3. **Comprobar en `/health`** que la memoria arranca donde debe: heap en torno a
   100 MB y el contenedor por debajo de 300 de 512 MB.
4. **Empujar el frontend** (Vercel compila solo).
5. **Comprobaciones posteriores**, en la sección 5.

---

## 4. Volver atrás

### 4.1 La aplicación

Backend: en Render, _Rollback_ al despliegue anterior, o empujar una reversión.
Frontend: en Vercel, promover el despliegue anterior.

### 4.2 La base de datos

**No hay nada que revertir.** Los dos índices se quedan y no estorban al código
viejo. `_prisma_migrations` queda con una fila más, que el código anterior
ignora.

### 4.3 Lo que NO se revierte

Esto es explícito porque es donde un rollback apresurado hace daño:

- **El cupo de concurrencia de Argon2.** Volver a cuatro operaciones
  concurrentes reproduce el consumo crítico de memoria que tiró el servicio. Si
  hay que revertir código, revertir **sin** tocar esa configuración.
- **El alcance del delta de sincronización.** La corrección que impide que el
  incremental devuelva la cartera entera de la empresa es de aislamiento de
  datos, no de rendimiento.
- **La validación de entorno antes de migrar.** Revertirla devuelve el orden que
  deja la base migrada con el servicio muerto.

### 4.4 Candidata a entrega prioritaria

Si hiciera falta soltar una sola cosa, es el **alcance del delta** (backend,
`4b5f8c1`): es la corrección de aislamiento más grave de la tanda, no cambia
ningún contrato y el frontend viejo funciona igual con ella puesta. Se puede
desplegar sola.

---

## 5. Comprobaciones después de desplegar

Con un usuario de prueba, no con datos de producción:

1. `GET /health` → 200, y la memoria donde dice la sección 3.
2. Entrar con cada rol y abrir su pantalla principal. Lo que se vigila es que
   **ninguna lista salga vacía**: la política de descarga por rol cambió qué se
   baja al entrar, y el síntoma de haberla puesto mal es exactamente eso.
3. Entrar como cobrador y comprobar que su ruta tiene clientes **sin señal**
   (modo avión tras cargar). Es el camino que la política de descarga no debe
   haber roto.
4. `GET /clients/ids-autorizados` como cobrador → solo ids de su ruta. Como
   administrador → todos.
5. Abrir el listado de rutas y comparar la meta y el recaudo de una ruta con los
   del detalle de esa misma ruta: tienen que coincidir.
6. Revisar el log del backend buscando `Poda omitida`. Que aparezca con motivo
   es correcto; que aparezca **sin** motivo, no.

---

## 6. Lo que este despliegue NO incluye

- **El relleno histórico de `Pago.rutaId`.** Sigue sin autorizar y sin ejecutar.
  Ver `relleno-ruta-id-de-pagos.md`.
- **Los 3.667 avisos de formato** del backend, todos anteriores a esta tanda.
- **El segundo paso de rendimiento de `GET /routes`.** El endpoint ya no tira el
  proceso —ver la sección 7—, pero sigue tardando unos **10 segundos** a 0,1 CPU
  con la cartera de prueba atada a sus rutas. El reparto está medido y el
  siguiente paso está identificado; no se hizo en esta tanda porque toca el
  camino de una pantalla de dinero.

---

## 7. `GET /routes`: qué se arregló y qué queda

Esto va aparte porque es el cambio con más medición detrás y porque la
explicación que se daba antes era **equivocada**.

### 7.1 Lo que de verdad lo mataba

No era el heap de JavaScript. En el contenedor, con una sola petición:

    RSS       1.351 -> 2.436 MB
    heapUsed    195 ->   266 MB
    external      8 ->     8 MB
    contenedor  exit=137 oom=true

El heap se queda quieto porque la memoria **no está en el heap**: es de ICU, o
sea nativa. `toBogotaDayKey`, en `src/routes/ruta-operational-rules.ts`,
construía un `new Intl.DateTimeFormat(...)` dentro de la función, y se la llama
desde el comparador de un `sort` sobre las cuotas de cada crédito: unas 100.000
veces por ruta del listado.

Medido con 100.000 llamadas:

    construido en cada llamada    7.176 ms    RSS +1.569 MB
    reutilizado                     105 ms    RSS     +0 MB

**Por eso `--max-old-space-size` nunca cambió nada:** el heap nunca fue el
problema. Es también el motivo por el que las métricas de memoria del servicio
se veían sanas mientras el proceso moría.

### 7.2 Antes y después, con los límites de Render

Contenedor de 512 MB y 0,5 CPU, base sintética con los créditos atados a la ruta
de su cliente (5 rutas, 1.000 clientes y 1.600 créditos por ruta, 12.480 cuotas
por ruta hasta hoy):

|                       | antes                                 | después         |
| --------------------- | ------------------------------------- | --------------- |
| petición 1            | el proceso muere, `exit=137 oom=true` | HTTP 200        |
| 8 peticiones seguidas | —                                     | 8 × HTTP 200    |
| RSS                   | 2.436 MB y subiendo                   | plano en 270 MB |
| cgroup                | 2.398 / 3.072 MB                      | 238 / 512 MB    |
| avisos de heap        | 0 (no era el heap)                    | 0               |

### 7.3 Lo que queda, medido

Una petición tarda ~10,4 s a 0,5 CPU. El reparto, cronometrado dentro del
proceso:

    carga de datos        8,1 s
    proyección            2,1 s

Y dentro de la carga, por ruta:

    asignaciones          ~100 ms
    clientes + créditos   ~450 ms
    cuotas              ~1.250 ms
    unión en JS              8 ms

El SQL de esas consultas son 17-28 ms cada una (`explain analyze`), así que el
resto es materialización en el cliente. Medido dentro del contenedor, consulta
por consulta:

|                                      | tiempo   | nota               |
| ------------------------------------ | -------- | ------------------ |
| cuotas, 8 columnas                   | 1.021 ms | 12.480 filas       |
| cuotas, sin las 2 columnas `Decimal` | 403 ms   | **−618 ms**        |
| créditos, las 45 columnas            | 798 ms   | 1.600 filas        |
| créditos, 12 columnas                | 190 ms   | **−608 ms**        |
| clientes, todas las columnas         | 89 ms    |                    |
| clientes, 8 columnas                 | 97 ms    | **no cambia nada** |

O sea: ~6 de los 10,4 segundos están en materializar columnas que el listado no
usa, y la mitad de eso son objetos `Decimal`. **Recortar las columnas de
clientes no sirve de nada** y no se hizo.

**Por qué no se hizo el recorte de créditos:** un `select` convierte en
`undefined` cualquier columna no declarada, y la proyección del listado calcula
la meta, el recaudo y la mora. Una columna que falte la absorbe un `|| 0` sin
que nada falle —ya ha pasado en este proyecto— y eso sale en pantalla como
dinero. Hay que rastrear antes cada campo de `prestamo` que leen
`proyectarVisitas`, `moraDelListado`, `isObligacionOperativaRuta`,
`getEstadoRevisionOperacion` y `computePendienteOperativoPrestamo`, y la prueba
de paridad (`src/routes/paridad-plano-vs-anidado.spec.ts`) tiene que ejercitar
los campos recortados para que sirva de red.
