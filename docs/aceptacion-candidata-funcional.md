# CrediSur: entrega para aceptación funcional

## Alcance

La aceptación usa Render Free para el backend, Vercel para el frontend,
Neon Free para PostgreSQL mediante la integración gestionada desde Vercel
y Cloudinary para archivos. Confirmar que Render apunta al mismo recurso
antes de promover. Los datos importados se usan para pruebas y no equivalen
a la cartera definitiva. La migración al VPS es una actividad posterior.
No se exige que Render Free soporte el escenario de crecimiento. La evidencia
de capacidad anterior se conserva para dimensionar el VPS; no se repitió.

Esta entrega no incorpora migraciones de aplicación ni escrituras de
corrección en la base existente. Las dos copias locales se iniciaron con las
59 migraciones aplicadas. No se modifica `Pago.rutaId`, no se habilita
XLSX de respaldo y no se tocan los asientos de la base desplegada.

## Evidencia funcional local

| Verificación | Resultado |
|---|---|
| API y PostgreSQL, cursor de clientes | 143 en 2 páginas, 201 con marca idéntica en 3 y 5.101 con marca idéntica en 52; sin IDs repetidos. |
| Escrituras después del corte | Una modificación y una baja lógica recuperadas en la ventana siguiente. |
| Chromium, corte entre páginas | 100 clientes guardados al corte; reanudación con el mismo cursor hasta completar los 1.020 autorizados. |
| Chromium, reasignación con marcas anteriores al cursor | El receptor recuperó 28 clientes, 28 créditos y 592 cuotas por lotes selectivos; el emisor perdió la copia de la ruta. |
| Chromium, cuota sin cambio de marca del préstamo | Una petición offline de cuotas, solo para el préstamo afectado. |
| Cambio de cuenta y cola financiera | Se limpió la cartera previa sin eliminar el pago pendiente; ambas cuentas conservaron sus operaciones pendientes en la reasignación. |
| Ocho E2E de la candidata | 8/8 en 33,9 s; sin cambiar la expectativa original de dos lotes. |
| API de lectura, exportación y socket | 12 lecturas autenticadas; se comprobaron Excel y PDF, registro de WebSocket autenticado y rechazo del anónimo. |
| Backend completo | 134 suites, 1.322 pruebas y 2 optativas no activadas en la suite general; build de producción aprobado. |
| PostgreSQL optativo, cuotas y cierres | 6 pruebas de dos suites con PostgreSQL activo, incluidas las dos optativas anteriores. |
| Frontend completo | 142 suites, 8.922 pruebas; build de producción aprobado. |

Las lecturas de inventario, cartera, pagos, ventas y notificaciones no
equivalen a completar todas las operaciones en la interfaz de aceptación:
la validación empresarial sigue siendo una actividad posterior.

Etiqueta local anotada: `rc/2026-12-04-funcional`. Código etiquetado:

- Backend: `6150c625bf305c3724706c64242b7680eb0bc57e`.
- Frontend: `b827ba3f78f74b7ab7539ef6e49b2993b656647b`.

## Configuración del despliegue

En el servicio autorizado de Render, usar este **Start Command** si el
servicio es nativo, o este **Docker Command** si usa la imagen de la
candidata. La validación ocurre antes de la generación y las migraciones.
El proceso persistente es Node.js, con `exec` para recibir señales:

```sh
sh -c 'node scripts/validar-entorno.js && node scripts/ensure-prisma-client.js && node scripts/migrate-deploy.js && exec node dist/main.js'
```

- Build del backend: `npm run build` en Node.js 22; el Dockerfile también
  puede construir el artefacto. En Vercel usar `npm run build` con la raíz
  del frontend y las variables de aceptación en el momento de compilar.
- Backend: `NODE_ENV=production`; conservar el `PORT` asignado por Render.
  `DATABASE_URL` de la base de aceptación, `JWT_SECRET` y `SETUP_SECRET`
  del gestor de secretos (los dos últimos de 32 caracteres o más).
- Conservar `ARGON2_MAX_CONCURRENTE=1`, `ARGON2_COLA_MAXIMA=10`,
  `ARGON2_ESPERA_MAXIMA_MS=45000` y `DATABASE_POOL_MAX=3`.
  No activar `BACKUP_XLSX_EXPERIMENTAL`. No cambiar la configuración TLS.
- Aceptación: separar credenciales y destinos de correo y push de la
  operación real. `CORS_ORIGINS` con el origen exacto de Vercel; en
  frontend, `NEXT_PUBLIC_BASE_URL` con el origen exacto de Render.
  Mantener las claves públicas de push de aceptación si se usa ese canal.
  Si cambia el origen de frontend, verificar además el origen admitido
  por el gateway de Socket.IO, que tiene su propia configuración.
- `CREDISUR_ENTORNO=pruebas` únicamente en un entorno privado dedicado a
  pruebas autorizado; no autoriza E2E contra una base desplegada. Las E2E
  de esta entrega se ejecutan únicamente contra los fixtures locales.

## Respaldo previo y restauración

Antes de promover, el responsable debe registrar los SHA actualmente
desplegados, confirmar el proveedor y la base que usa el backend, y revisar
el estado de Prisma con `pnpm exec prisma migrate status` por la conexión
directa autorizada. Si falta una migración o hay una fallida, detenerse y
revisarla antes de arrancar.

Con una ventana sin escrituras de aceptación y un usuario autorizado, usar
un cliente del mismo major de PostgreSQL o posterior. Inyectar las
credenciales con el gestor y el mecanismo de autenticación de PostgreSQL;
no ponerlas en la línea de comandos. `PGHOST`, `PGUSER` y `PGDATABASE` deben
apuntar a la base autorizada. `DESTINO_AISLADO` debe ser otra base vacía y
privada, nunca la original.

```sh
umask 077
pg_dump -Fc --no-password -f previo.dump
pg_restore --list previo.dump
sha256sum previo.dump
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --no-password -d "$DESTINO_AISLADO" previo.dump
```

Cifrar el respaldo según la política de la empresa y conservarlo fuera
del disco efímero. Verificar el hash antes de restaurar y conciliar
clientes, créditos, cuotas, pagos, cajas, asientos y sumas débito/crédito.
Se probó la restauración local: 143 clientes, 139 créditos, 2.938 cuotas,
1.112 pagos y 1.114 asientos. El respaldo de la base desplegada **no se
ha tomado** y sigue siendo requisito previo a la promoción.

## Orden de publicación y rollback

1. Con autorización explícita, promover backend primero, comprobar
   `/api-credisur/health`, login y el frontend anterior. Los parámetros
   nuevos son optativos; el delta anterior conserva su respuesta.
2. Promover frontend después. Verificar que el backend confirma la
   ventana, comprobar recepción y retirada de rutas, y el estado de
   operaciones pendientes. El frontend nuevo no avanza un cursor si
   el backend no confirma su contrato.
3. Ante una regresión, detener pruebas de escritura y volver primero al
   frontend anterior; comprobar que los navegadores ya sirven esa versión
   antes de revertir el backend. No borrar IndexedDB ni descartar pagos
   pendientes como método de rollback. Usar los SHA registrados, no una
   reversión indiscriminada de `main`.
4. No restaurar la base original para revertir código. Si hubiera daño
   demostrado, restaurar en otra base y conciliar las escrituras desde el
   respaldo antes de cualquier repunte autorizado. Esta candidata no
   necesita un rollback de esquema.

## Garantías y límites

- Los cursores comparan `actualizadoEn,id` y mantienen un corte del
  servidor y un solapamiento de 60 s entre ventanas. No constituyen
  una instantánea de base de datos mantenida entre peticiones.
- Recuperar IDs recién autorizados no depende de su fecha de modificación.
  Cada lectura está acotada por el rol y la ruta que el backend autoriza
  en ese momento; los IDs enviados por el dispositivo no otorgan acceso.
- La comprobación de cuotas usa una huella del contenido: detecta
  altas, bajas y cambios incluso sin actualizar el crédito. No escribe
  revisiones en la contabilidad ni toma nuevos bloqueos en las ventas
  o los pagos. Las cuotas pendientes se descargan por lotes y se
  confirman en la copia local.
- Los encabezados de cliente y crédito que ya estaban autorizados aún
  dependen de su marca de modificación. Una escritura que se haga
  visible más de 60 s después de su marca, o una segunda versión del
  mismo encabezado con exactamente la misma marca, no tiene garantía
  de recuperación inmediata. No se añadió CDC ni secuencia monotónica
  global; son trabajos para después de la aceptación.
  Las importaciones admiten transacciones de hasta 600 s; no solapar
  importaciones largas con ejercicios de cobranza offline en aceptación.
- Chromium permite serializar la actualización de cartera entre
  pestañas. Sin Web Locks, IndexedDB protege sesión y cursor en la
  escritura, pero pueden duplicarse peticiones o requerirse otro ciclo.
