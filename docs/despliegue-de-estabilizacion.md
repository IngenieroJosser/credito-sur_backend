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

Comprobar que el archivo no está vacío y guardar su tamaño. Con Neon, además,
anotar el nombre de la rama y la marca de tiempo para poder usar su
recuperación a un punto en el tiempo.

---

## 3. El orden del despliegue

Backend primero, frontend después. Los dos cambios de contrato de esta tanda
van en ese sentido:

| Cambio | Si el backend va primero | Si el frontend va primero |
|---|---|---|
| `GET /clients/ids-autorizados` (nuevo) | el frontend viejo no lo pide: nada pasa | el frontend nuevo recibe **404** y la poda se omite sola, con su motivo en el log |
| La política de descarga por rol (solo frontend) | sin efecto | sin efecto en el servidor |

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
   0,5 CPU son 33). Si el *health check* de Render tiene un plazo más corto que
   eso, hay que ampliarlo o el servicio se reiniciará en bucle creyendo que no
   arrancó.
3. **Comprobar en `/health`** que la memoria arranca donde debe: heap en torno a
   100 MB y el contenedor por debajo de 300 de 512 MB.
4. **Empujar el frontend** (Vercel compila solo).
5. **Comprobaciones posteriores**, en la sección 5.

---

## 4. Volver atrás

### 4.1 La aplicación

Backend: en Render, *Rollback* al despliegue anterior, o empujar una reversión.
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
  proceso, pero sigue tardando unos 4 segundos en el peor caso medido.
