# Backend API — Render/Railway build target (root directory / build context: backend)
#
# Why this file changed:
#   * There was no backend/package-lock.json, so `npm ci` always failed with
#     EUSAGE ("can only install with an existing package-lock.json") and the
#     fallback `npm install` resolved whatever the newest matching versions
#     happened to be that day — including @supabase/supabase-js releases that
#     now require Node >= 22 while this image was node:20-slim.
#   * The lockfile is now committed (backend/package-lock.json, standalone for
#     this Docker context). Regenerate it after dependency changes with:
#         cd backend && npm install --package-lock-only --workspaces=false
#     (--workspaces=false matters: the repo root is an npm workspace, and
#     without it npm silently rewrites the ROOT lockfile instead.)
#   * Multi-stage build: devDependencies (typescript, @types/*) are only in
#     the builder stage. The old single-stage flow installed typescript with
#     --no-save mid-build and pruned afterwards, which was fragile.
#
# Render notes:
#   * Render sets PORT itself (default 10000) and the app reads it
#     (backend/src/config/env.ts). EXPOSE/HEALTHCHECK must not hardcode 8080.
#   * See render.yaml at the repo root / docs/deployment.md for env vars.
#     The API refuses to boot in production without SUPABASE_URL,
#     SUPABASE_SERVICE_ROLE_KEY, JWT_SECRET (>=16 chars), WORKER_TOKEN
#     (>=16 chars) and CREDENTIAL_ENCRYPTION_KEY (base64 of exactly 32 bytes).

# ---- Build stage ------------------------------------------------------------
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
# --include=dev: install typescript + @types even if NODE_ENV=production
# leaks in from the build environment.
RUN npm ci --include=dev

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- Runtime stage ----------------------------------------------------------
FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD-SHELL node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
