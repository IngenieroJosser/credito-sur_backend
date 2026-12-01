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
RUN npx tsc -p tsconfig.build.json --incremental false

# ── Etapa 2: producción ─────────────────────────────────────
FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production

# Usuario no privilegiado
RUN addgroup -S credisur && adduser -S credisur -G credisur

# Copiar node_modules completo del builder (ya incluye .prisma generado)
# y los artefactos de build
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/src/prisma/migrations ./src/prisma/migrations
COPY --from=builder /app/src/prisma/schema.prisma ./src/prisma/schema.prisma
COPY package.json ./

USER credisur

# El arranque corre migraciones y luego el servidor directamente con node
CMD ["sh", "-c", "node scripts/ensure-prisma-client.js && node scripts/migrate-deploy.js && node dist/main.js"]
