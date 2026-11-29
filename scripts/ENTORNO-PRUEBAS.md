# Entorno de pruebas de rendimiento — Credisur

## Por qué PostgreSQL local no arranca

El servicio `postgresql-x64-18` está instalado pero requiere permisos de
administrador para iniciarse desde PowerShell normal.

## Comandos para habilitar el entorno

Abrir PowerShell **como administrador** y ejecutar:

```powershell
# 1. Iniciar el servicio PostgreSQL
Start-Service -Name "postgresql-x64-18"

# 2. Crear la base de datos aislada (nunca usar credito_sur de producción)
& "C:\Program Files\PostgreSQL\18\bin\psql.exe" -U postgres -c "CREATE DATABASE credito_sur_test;"

# 3. Configurar variable de entorno para los scripts
$env:DATABASE_URL = "postgresql://postgres:TU_CONTRASEÑA@127.0.0.1:5432/credito_sur_test?schema=public"

# 4. Aplicar el schema (sin migraciones de producción)
cd "c:\Users\ACER\Desktop\Creditos del Sur\credito-sur_backend"
npx prisma db push --schema src/prisma/schema.prisma

# 5. Crear datos sintéticos (escenario 1: 143 clientes, 139 créditos)
npx ts-node --transpile-only scripts/generar-datos-sinteticos.ts --clientes=143 --creditos=139

# 6. Medir rendimiento
npx ts-node --transpile-only scripts/medir-rendimiento.ts
```

## Escenarios de prueba según el mandato

| Escenario | Clientes | Créditos | Cuotas est. |
|-----------|----------|----------|-------------|
| Actual    | 143      | 139      | 2.938       |
| Mediano   | 1.000    | 2.000    | 48.000      |
| Grande    | 5.000    | 10.000   | 240.000     |
| Muy grande| 10.000   | 20.000   | 480.000     |

```powershell
# Escenario mediano
npx ts-node --transpile-only scripts/generar-datos-sinteticos.ts --clientes=1000 --creditos=2000

# Limpiar entre escenarios
& "C:\Program Files\PostgreSQL\18\bin\psql.exe" -U postgres -c "DROP DATABASE credito_sur_test; CREATE DATABASE credito_sur_test;"
npx prisma db push --schema src/prisma/schema.prisma
```

## Límite de 512 MB (Render Free)

Para simular el límite de Render, iniciar Node con:

```powershell
$env:NODE_OPTIONS = "--max-old-space-size=512"
npx ts-node --transpile-only scripts/medir-rendimiento.ts
```

## Pruebas de integración con PostgreSQL real

```powershell
# Las pruebas de integración que usan base real (no mocks) están en:
npx jest --testPathPattern="expediente-historico.aislada" --forceExit

# Requieren DATABASE_URL apuntando a fase3_pruebas (ver .env)
```

## Resultado esperado (antes de las optimizaciones)

Con el proceso de mora sobre 143 clientes sin cursor y sin updateMany:
- RSS durante mora: ~300-400 MB (todos los clientes + relaciones en RAM)
- Queries del Paso 2: N updates individuales (N = préstamos con mora)
- Queries del Paso 4: 1 findMany + por cliente: 1 update + notifyApprovers

## Resultado esperado (después de las optimizaciones)

- RSS durante mora: ~50-80 MB (lotes de 50 clientes, se libera entre lotes)
- Queries del Paso 2: 1 updateMany
- Queries del Paso 4: por lote de 50: 1 findMany + updates individuales solo si cambió nivel

Estas proyecciones se verificarán con `medir-rendimiento.ts` contra la base aislada.
