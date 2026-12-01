# ============================================================
# Dockerfile multietapa — Credisur backend
# Reproduce el límite de 512 MB de Render Free en local.
# Node.js 22 (LTS vigente, compatible con el runtime de Render).
# ============================================================

# ── Etapa 1: build ─────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

# pnpm vía corepack (mismo gestor que el proyecto)
RUN corepack enable

# Dependencias primero (capa cacheada).
# --ignore-scripts evita que el postinstall (ensure-prisma-client.js) corra
# antes de que el código fuente esté disponible.
COPY package.json pnpm-lock.yaml* .npmrc ./
COPY scripts/ ./scripts/
RUN pnpm install --frozen-lockfile --ignore-scripts

# Código fuente completo (necesario para Prisma generate y nest build)
COPY . .

# Ahora sí: generate del cliente y build de NestJS.
# DATABASE_URL dummy solo para que Prisma CLI no falle al leer la config;
# durante el build no se establece ninguna conexión real a la base de datos.
RUN DATABASE_URL="postgresql://dummy:dummy@localhost:5432/dummy" node scripts/ensure-prisma-client.js
RUN npx nest build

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
