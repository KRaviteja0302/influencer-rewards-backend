# syntax=docker/dockerfile:1.7
# ── 1. deps: install all dependencies (native bcrypt, prisma engines) ─────────
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund

# ── 2. build: compile TypeScript, generate Prisma client ─────────────────────
FROM deps AS build
WORKDIR /app
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx prisma generate && npm run build

# ── 3. prod-deps: production node_modules only ───────────────────────────────
FROM deps AS prod-deps
WORKDIR /app
# keep the prisma CLI (needed for `migrate deploy` at container start) and tsx (seed)
RUN npm prune --omit=dev --no-audit --no-fund \
    && npm install --no-save --no-audit --no-fund prisma@6 tsx@4 \
    && npx prisma generate

# ── 4. runtime ───────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=4000 \
    UPLOAD_DIR=/app/uploads
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/uploads && chown -R node:node /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node src/utils/phone.ts ./src/utils/phone.ts
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
# Apply pending migrations, seed defaults (idempotent: reward rules, config,
# super admin from SEED_ADMIN_*), then start the API. A seed problem is logged
# but never blocks the server from starting.
CMD ["sh", "-c", "npx prisma migrate deploy && (npx tsx prisma/seed.ts || echo 'WARNING: seed failed, see log above') && node dist/server.js"]
