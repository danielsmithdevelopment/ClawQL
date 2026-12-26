# syntax=docker/dockerfile:1
# ClawQL dashboard — Next.js UI (Provider secrets, Agent Chat, custom sources).
#
# Build from repo root (needs clawql-api / clawql-auth / clawql-payments workspace packages):
#   docker build -f apps/dashboard/Dockerfile -t clawql-dashboard .
#
# Webpack resolves clawql-api from packages/clawql-api/dist and walks Node resolution
# upward. Some deps (@smithy/protocol-http) are nested under packages/clawql-api;
# others (@smithy/core, effect) hoist to /app/node_modules. Both trees are required.

FROM node:22-alpine AS clawql-builder
WORKDIR /app
RUN apk upgrade --no-cache
COPY package.json package-lock.json ./
COPY packages/clawql-merkle/package.json packages/clawql-merkle/
COPY packages/clawql-providers/package.json packages/clawql-providers/
COPY packages/clawql-gdp/package.json packages/clawql-gdp/
COPY packages/clawql-audit/package.json packages/clawql-audit/
COPY packages/clawql-agents/package.json packages/clawql-agents/
COPY packages/clawql-core/package.json packages/clawql-core/
COPY packages/clawql-auth/package.json packages/clawql-auth/
COPY packages/clawql-api/package.json packages/clawql-api/
COPY packages/clawql-sandbox/package.json packages/clawql-sandbox/
COPY packages/clawql-network/package.json packages/clawql-network/
COPY packages/clawql-supabase/package.json packages/clawql-supabase/
COPY packages/clawql-memory/package.json packages/clawql-memory/
COPY packages/clawql-payments/package.json packages/clawql-payments/
COPY packages/clawql-mcp-events/package.json packages/clawql-mcp-events/
COPY packages/clawql-inference/package.json packages/clawql-inference/
# clawql-api DTS needs clawql-providers; clawql-payments DTS needs supabase + memory
# clawql-inference (T14) needs clawql-mcp-events
RUN npm ci --ignore-scripts -w clawql-merkle -w clawql-providers -w clawql-gdp -w clawql-core -w clawql-audit -w clawql-auth -w clawql-api -w clawql-sandbox -w clawql-agents -w clawql-network -w clawql-supabase -w clawql-memory -w clawql-payments -w clawql-mcp-events -w clawql-inference
COPY tsconfig.json ./
COPY packages/clawql-merkle packages/clawql-merkle
COPY packages/clawql-providers packages/clawql-providers
COPY packages/clawql-gdp packages/clawql-gdp
COPY packages/clawql-core packages/clawql-core
COPY packages/clawql-audit packages/clawql-audit
COPY packages/clawql-auth packages/clawql-auth
COPY packages/clawql-api packages/clawql-api
COPY packages/clawql-sandbox packages/clawql-sandbox
COPY packages/clawql-agents packages/clawql-agents
COPY packages/clawql-network packages/clawql-network
COPY packages/clawql-supabase packages/clawql-supabase
COPY packages/clawql-memory packages/clawql-memory
COPY packages/clawql-payments packages/clawql-payments
COPY packages/clawql-mcp-events packages/clawql-mcp-events
COPY packages/clawql-inference packages/clawql-inference
RUN npm run build -w clawql-merkle -w clawql-providers -w clawql-gdp -w clawql-core -w clawql-audit -w clawql-auth -w clawql-api -w clawql-sandbox -w clawql-agents -w clawql-network -w clawql-supabase -w clawql-memory -w clawql-payments -w clawql-mcp-events -w clawql-inference

FROM node:22-alpine AS deps
WORKDIR /app/dashboard
RUN apk upgrade --no-cache
COPY apps/dashboard/package.json apps/dashboard/package-lock.json ./
# package.json only — avoid overlaying workspace node_modules before dashboard npm ci
COPY --from=clawql-builder /app/packages/clawql-merkle/package.json /app/packages/clawql-merkle/package.json
COPY --from=clawql-builder /app/packages/clawql-merkle/dist /app/packages/clawql-merkle/dist
COPY --from=clawql-builder /app/packages/clawql-providers/package.json /app/packages/clawql-providers/package.json
COPY --from=clawql-builder /app/packages/clawql-providers/dist /app/packages/clawql-providers/dist
COPY --from=clawql-builder /app/packages/clawql-gdp/package.json /app/packages/clawql-gdp/package.json
COPY --from=clawql-builder /app/packages/clawql-gdp/dist /app/packages/clawql-gdp/dist
COPY --from=clawql-builder /app/packages/clawql-core/package.json /app/packages/clawql-core/package.json
COPY --from=clawql-builder /app/packages/clawql-core/dist /app/packages/clawql-core/dist
COPY --from=clawql-builder /app/packages/clawql-audit/package.json /app/packages/clawql-audit/package.json
COPY --from=clawql-builder /app/packages/clawql-audit/dist /app/packages/clawql-audit/dist
COPY --from=clawql-builder /app/packages/clawql-auth/package.json /app/packages/clawql-auth/package.json
COPY --from=clawql-builder /app/packages/clawql-auth/dist /app/packages/clawql-auth/dist
COPY --from=clawql-builder /app/packages/clawql-api/package.json /app/packages/clawql-api/package.json
COPY --from=clawql-builder /app/packages/clawql-api/dist /app/packages/clawql-api/dist
COPY --from=clawql-builder /app/packages/clawql-sandbox/package.json /app/packages/clawql-sandbox/package.json
COPY --from=clawql-builder /app/packages/clawql-sandbox/dist /app/packages/clawql-sandbox/dist
COPY --from=clawql-builder /app/packages/clawql-agents/package.json /app/packages/clawql-agents/package.json
COPY --from=clawql-builder /app/packages/clawql-agents/dist /app/packages/clawql-agents/dist
COPY --from=clawql-builder /app/packages/clawql-network/package.json /app/packages/clawql-network/package.json
COPY --from=clawql-builder /app/packages/clawql-network/dist /app/packages/clawql-network/dist
COPY --from=clawql-builder /app/packages/clawql-supabase/package.json /app/packages/clawql-supabase/package.json
COPY --from=clawql-builder /app/packages/clawql-supabase/dist /app/packages/clawql-supabase/dist
COPY --from=clawql-builder /app/packages/clawql-memory/package.json /app/packages/clawql-memory/package.json
COPY --from=clawql-builder /app/packages/clawql-memory/dist /app/packages/clawql-memory/dist
COPY --from=clawql-builder /app/packages/clawql-payments/package.json /app/packages/clawql-payments/package.json
COPY --from=clawql-builder /app/packages/clawql-payments/dist /app/packages/clawql-payments/dist
COPY --from=clawql-builder /app/packages/clawql-mcp-events/package.json /app/packages/clawql-mcp-events/package.json
COPY --from=clawql-builder /app/packages/clawql-mcp-events/dist /app/packages/clawql-mcp-events/dist
COPY --from=clawql-builder /app/packages/clawql-inference/package.json /app/packages/clawql-inference/package.json
COPY --from=clawql-builder /app/packages/clawql-inference/dist /app/packages/clawql-inference/dist
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app/dashboard
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/dashboard/node_modules ./node_modules
# Full workspace package trees (nested node_modules) + hoisted /app/node_modules.
COPY --from=clawql-builder /app/packages /app/packages
COPY --from=clawql-builder /app/node_modules /app/node_modules
COPY apps/dashboard/ .
# Compile god-mode harness out of production images — never ship /api/e2e/*.
# Arrange/fault routes stay in the git tree for local Playwright (CLAWQL_E2E_HARNESS=1).
RUN rm -rf src/app/api/e2e \
  && test ! -d src/app/api/e2e \
  && echo "stripped /api/e2e from production build"
# prebuild generators walk up to `/app` (`.env.example` copied there).
COPY .env.example /app/.env.example
COPY package.json /app/package.json
COPY scripts/kubernetes/provider-vault-key-catalog.ts /app/scripts/kubernetes/provider-vault-key-catalog.ts
COPY src/provider-vault/catalog.ts /app/src/provider-vault/catalog.ts
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
# Start Next via `node` so we can drop the global npm toolchain. Stock/global npm still
# ships undici<=6.28.0 and brace-expansion<=5.0.9 (Trivy HIGH CVE-2026-19534 /
# CVE-2026-102276/102278) even after `npm install -g npm@11` / npm@12.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
  && rm -rf /usr/lib/node_modules/npm /usr/bin/npm /usr/bin/npx \
  && npm --version >/dev/null 2>&1 && exit 1 || true
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Default loopback for self-hosted / docker run (audit 8.04). Kubernetes chart sets HOSTNAME=0.0.0.0.
ENV HOSTNAME=127.0.0.1
ENV PORT=3040
COPY --from=builder /app/dashboard/package*.json ./
COPY --from=builder /app/dashboard/node_modules ./node_modules
COPY --from=builder /app/dashboard/.next ./.next
COPY --from=builder /app/dashboard/public ./public
COPY --from=builder /app/dashboard/next.config.mjs ./next.config.mjs
COPY --from=builder /app/packages /packages
COPY --from=builder /app/node_modules /node_modules
# Non-root runtime (T21d). Runtime data (orgs, memory uploads, agent journals) lives in
# `/app/.clawql` via `$CLAWQL_HOME`. Next also writes `.next/cache` under `/app`.
ENV CLAWQL_HOME=/app/.clawql
RUN mkdir -p "${CLAWQL_HOME}" /app/.next/cache \
  && chown -R 1000:1000 "${CLAWQL_HOME}" /app/.next
USER 1000:1000
EXPOSE 3040
CMD ["sh", "-c", "exec node node_modules/next/dist/bin/next start -H \"${HOSTNAME:-127.0.0.1}\" -p \"${PORT:-3040}\""]
