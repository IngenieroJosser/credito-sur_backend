# ============================================================
# Dockerfile multietapa — Credisur backend
# Reproduce el límite de 512 MB de Render Free en local.
# Node.js 22 (LTS vigente, compatible con el runtime de Render).
# ============================================================

# ── Etapa 1: build ─────────────────────────────────────────
# Se usa el dist precompilado localmente para garantizar compatibilidad
# con el tsconfig del proyecto (NodeNext sin extensiones explícitas).
# El build en el contenedor alpino con tsc/nest omite archivos sin
# decoradores NestJS debido a diferencias en la resolución de módulos.
FROM node:22-alpine AS builder

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml* .npmrc ./
COPY scripts/ ./scripts/
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .

RUN DATABASE_URL="postgresql://dummy:dummy@localhost:5432/dummy" node scripts/ensure-prisma-client.js
# --incremental false evita que el estado del .tsbuildinfo previo produzca
# un dist vacío al compilar en un entorno limpio sin historial de compilación.
RUN node ./node_modules/typescript/bin/tsc -p tsconfig.build.json --incremental false

# ── Etapa 2: producción ─────────────────────────────────────
FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production

# Usuario no privilegiado
# OpenSSL para Prisma: sin el avisa en cada arranque de que no detecta libssl.
# OpenSSL para Prisma; postgresql-client para que EXISTA pg_dump.
#
# Sin `pg_dump` en la imagen, la funcion de respaldo no es que falle: no puede
# ni empezar, y el respaldo es el mecanismo del que depende poder desplegar
# cualquier otra cosa. Medido en node:22-alpine (3.24.4): el paquete trae
# pg_dump 18.7, y el servidor de produccion corre 18.6 -el cliente tiene que
# ser igual o mas nuevo que el servidor, o pg_dump se niega-.
RUN apk add --no-cache openssl ca-certificates postgresql-client

RUN addgroup -S credisur && adduser -S credisur -G credisur

# Copiar node_modules completo del builder (ya incluye .prisma generado)
# y los artefactos de build
# node_modules con dueño el usuario sin privilegios.
#
# Sin el `--chown`, la carpeta es de root y `prisma migrate deploy` corta con
# "Can't write to .../@prisma/engines please make sure you install prisma with
# the right permissions": la CLI de Prisma comprueba el motor de migraciones y
# necesita poder escribir ahi. El build corre con `--ignore-scripts`, asi que
# el motor no queda descargado y la CLI lo resuelve en el arranque.
#
# Es la segunda mitad del mismo fallo que el `prisma.config.ts` que falta: con
# las dos cosas, el contenedor moria tras tres intentos de migrar.
COPY --from=builder --chown=credisur:credisur /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/src/prisma/migrations ./src/prisma/migrations
COPY --from=builder /app/src/prisma/schema.prisma ./src/prisma/schema.prisma
# La configuracion de Prisma 7. Sin ella, `prisma migrate deploy` corta con
# "The datasource.url property is required in your Prisma config file": la CLI
# de Prisma 7 ya no lee DATABASE_URL del entorno por su cuenta, la lee de aqui.
# Faltaba, y la imagen no arrancaba -el contenedor moria tras tres intentos de
# migrar-. En Render no se notaba porque alla se arranca desde el repo, donde
# el archivo si esta.
COPY prisma.config.ts ./
COPY package.json ./

# La carpeta de respaldos, escribible por el usuario sin privilegios.
#
# `BACKUP_DIR` cae por omision en `<cwd>/backups`, o sea `/app/backups`, y
# `/app` es de root mientras el proceso corre como `credisur`. Medido:
# `POST /backup/run` devolvia 500 con «EACCES: permission denied, mkdir
# '/app/backups'» antes de empezar, y de paso dejaba la fila del respaldo en
# `EN_PROCESO`, que bloqueaba todos los intentos siguientes.
RUN mkdir -p /app/backups && chown credisur:credisur /app/backups

USER credisur

# El arranque corre migraciones y luego el servidor directamente con node
CMD ["sh", "-c", "node scripts/validar-entorno.js && node scripts/ensure-prisma-client.js && node scripts/migrate-deploy.js && node dist/main.js"]
