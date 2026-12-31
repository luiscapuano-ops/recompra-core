# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Validação TypeScript estrita (strict: true) e build de produção
# ==============================================================================
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY tsconfig.json vite.config.ts index.html server.ts ./
COPY src ./src

RUN npm run lint && npm run build

# ==============================================================================
# Stage 2: Runtime mínimo de produção para Google Cloud Run (Node 22 ESM)
# ==============================================================================
FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV FIREBASE_PROJECT_ID=zinc-shard-226315
ENV FIREBASE_DATABASE_ID=ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/server.ts ./server.ts
COPY --from=builder --chown=node:node /app/src ./src

USER node

EXPOSE 3000

CMD ["npm", "run", "start"]
