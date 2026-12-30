# syntax=docker/dockerfile:1
# ClawQL MCP server — Streamable HTTP by default. Bundled OpenAPI/Discovery under /app/providers.
# D1: derived Omnigraph GraphQL (introspection.json / schema.graphql) is not committed and is
# not pregenerated in this image — first GraphQL execute may pay live introspection; REST search/execute
# use OpenAPI only. Regenerate locally with `npm run pregenerate-graphql` if you need the cache files.
#
# Host runtime ladder (product):
#   celld (preferred isolate deploy) → Bun (default host MCP, this image) → Node (legacy minority)
#
# Build (repo root):
#   docker build -f docker/Dockerfile --target runtime -t clawql-mcp .
#   docker build -f docker/Dockerfile --target runtime-node -t clawql-mcp:node .   # minority escape
# Run:  docker run --rm -p 8080:8080 clawql-mcp

# Pin builder by digest (audit 7.05). Tag 25-bookworm-slim @ hub.docker.com.
FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS builder
WORKDIR /app
# Pull Bookworm security updates before npm ci (golden-image Trivy gate).
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY packages/clawql-merkle/package.json ./packages/clawql-merkle/
COPY packages/clawql-providers/package.json ./packages/clawql-providers/
COPY packages/clawql-gdp/package.json ./packages/clawql-gdp/
COPY packages/clawql-audit/package.json ./packages/clawql-audit/
COPY packages/clawql-agents/package.json ./packages/clawql-agents/
COPY packages/clawql-core/package.json ./packages/clawql-core/
COPY packages/clawql-auth/package.json ./packages/clawql-auth/
COPY packages/clawql-api/package.json ./packages/clawql-api/
COPY packages/clawql-memory/package.json ./packages/clawql-memory/
COPY packages/clawql-ontology/package.json ./packages/clawql-ontology/
COPY packages/clawql-web/package.json ./packages/clawql-web/
COPY packages/clawql-chatgpt-extensions/package.json ./packages/clawql-chatgpt-extensions/
COPY packages/clawql-documents/package.json ./packages/clawql-documents/
COPY packages/clawql-automation/package.json ./packages/clawql-automation/
COPY packages/clawql-mcp-events/package.json ./packages/clawql-mcp-events/
COPY packages/clawql-sandbox/package.json ./packages/clawql-sandbox/
COPY packages/clawql-supabase/package.json ./packages/clawql-supabase/
COPY packages/clawql-data/package.json ./packages/clawql-data/
COPY packages/clawql-analytics/package.json ./packages/clawql-analytics/
COPY packages/clawql-observability/package.json ./packages/clawql-observability/
COPY packages/clawql-tee/package.json ./packages/clawql-tee/
COPY packages/clawql-network/package.json ./packages/clawql-network/
COPY packages/clawql-harness/package.json ./packages/clawql-harness/
COPY packages/clawql-inference/package.json ./packages/clawql-inference/
COPY packages/clawql-payments/package.json ./packages/clawql-payments/
COPY packages/clawql-release/package.json ./packages/clawql-release/
COPY packages/mcp-grpc-transport/package.json ./packages/mcp-grpc-transport/
COPY packages/mcp-api-adapter/package.json ./packages/mcp-api-adapter/
COPY packages/clawql-ouroboros/package.json ./packages/clawql-ouroboros/
COPY packages/clawql-operator/package.json ./packages/clawql-operator/
COPY packages/panguard-mcp-bridge/package.json ./packages/panguard-mcp-bridge/
# `workspace:*` deps (e.g. clawql-ouroboros) need every workspace package.json present before `npm ci`.
# `prepare` runs `tsc` before src/ exists — skip lifecycle scripts until deps are installed.
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
COPY packages ./packages
COPY scripts ./scripts
COPY vitest.e2e.config.ts ./vitest.e2e.config.ts
RUN npm run build \
  && grep -qF 'server.tool("cache"' dist/mcp/tools.js \
  && grep -qF 'server.tool("audit"' dist/mcp/tools.js

COPY providers ./providers
COPY bin ./bin

# D1 step 2b consumer path: pack + extract so runtime stages copy the
# digest-pinned tree (treeSha256), not a raw git COPY that bypasses the lock.
RUN npm run providers:pack-artifact \
  && mkdir -p /opt/clawql-providers-extract \
  && tar -xzf artifacts/clawql-providers-sources.tgz -C /opt/clawql-providers-extract \
  && CLAWQL_PROVIDERS_ROOT=/opt/clawql-providers-extract npm run providers:verify-lock

# Writable Obsidian vault mount (memory tools); nonroot must own the tree.
RUN mkdir -p /vault && chown 65532:65532 /vault

# Prod image deps (vitest pruned). wire-tests keeps the unpruned builder tree.
FROM builder AS builder-prod
RUN npm prune --omit=dev

# ---------------------------------------------------------------------------
# Bun binary source (glibc). oven/bun distroless is base-nossl (no CA) — we
# copy only the bun binary into distroless/cc-debian13 so HTTPS + libstdc++ work
# (DuckDB `@duckdb/node-bindings` needs libstdc++.so.6; plain base-debian13 lacks it).
# Pin: oven/bun:1.4 → 1.4.3 (bump with CI Bun matrix / measured defaults).
# Digest bump: 2026-10-21
FROM oven/bun@sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598 AS bun-bin

# OpenSSL overlay until gcr.io/distroless/*-debian13 rebuilds with DSA-6682
# (libssl3t64 3.5.10-1~deb13u1 — CVE-2026-107494 / CVE-2026-124709). Distroless
# :latest still ships 3.5.9-1~deb13u1 as of 2026-12-04; do not .trivyignore — fix exists.
# Pin debian:trixie-slim for reproducible apt content; buildx multi-arch resolves libs per TARGETARCH.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS debian-ssl-fix
RUN set -eux; \
  apt-get update; \
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libssl3t64; \
  ver="$(dpkg-query -W -f='${Version}' libssl3t64)"; \
  echo "libssl3t64=${ver}"; \
  echo "${ver}" | grep -E '^3\.5\.10'; \
  libdir="$(dirname "$(dpkg -L libssl3t64 | grep -E '/libssl\.so\.3$' | head -n1)")"; \
  mkdir -p "/ssl-overlay${libdir}" /ssl-overlay/var/lib/dpkg/status.d; \
  cp -a "${libdir}/libssl.so.3" "${libdir}/libcrypto.so.3" "/ssl-overlay${libdir}/"; \
  dpkg-query -s libssl3t64 | sed '/^Status:/d;/^Conffiles:/,$d' \
    > /ssl-overlay/var/lib/dpkg/status.d/libssl3t64; \
  if [ -f /var/lib/dpkg/info/libssl3t64.md5sums ]; then \
    cp -a /var/lib/dpkg/info/libssl3t64.md5sums /ssl-overlay/var/lib/dpkg/status.d/libssl3t64.md5sums; \
  fi; \
  rm -rf /var/lib/apt/lists/*

# Default host MCP runtime: Bun --smol on Distroless cc (CA + glibc + libstdc++, no shell).
# Digest bump: debian 13 cc (2026-10-21 pull).
# Pin refreshed 2026-11-27: zlib1g / libzstd1 +deb13u1 (CVE-2026-85091 / CVE-2026-124851).
# Pin refreshed 2026-12-30: libc6 2.41-12+deb13u6 (CVE-2026-136270).
FROM gcr.io/distroless/cc-debian13@sha256:d3060f1f46d2e4b2e11b5dfc1244df4402ec9f3e3cc2ecca5eae6bd1ee76890a AS runtime
WORKDIR /app

ENV NODE_ENV=production
# Prefer bundled files on disk; avoids surprise network fetches when a spec is missing.
ENV CLAWQL_BUNDLED_OFFLINE=1
# Writable mount for memory_* tools; override at runtime if your orchestrator mounts elsewhere.
ENV CLAWQL_OBSIDIAN_VAULT_PATH=/vault
# Ephemeral containers: disable Bun transpiler cache (matches oven/bun distroless default).
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
# Inside the container bind all interfaces so published ports reach the process;
# host compose should still publish as 127.0.0.1:… for local demos.
ENV MCP_HOST=0.0.0.0
# Optional at runtime (not baked in): CLAWQL_SANDBOX_BRIDGE_URL, CLAWQL_CLOUDFLARE_SANDBOX_API_TOKEN for sandbox_exec.

# Replace distroless OpenSSL + dpkg status.d fragment so Trivy sees 3.5.10.
COPY --from=debian-ssl-fix /ssl-overlay/ /
COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun
COPY --from=builder-prod --chown=nonroot:nonroot /app/node_modules ./node_modules
# Workspace deps are symlinked from `node_modules` → `packages/*`; copy all built package trees.
COPY --from=builder-prod --chown=nonroot:nonroot /app/packages ./packages
COPY --from=builder-prod --chown=nonroot:nonroot /app/dist ./dist
COPY --from=builder-prod --chown=nonroot:nonroot /app/bin ./bin
COPY --from=builder-prod --chown=nonroot:nonroot /opt/clawql-providers-extract/providers ./providers
COPY --from=builder-prod --chown=nonroot:nonroot /app/package.json ./package.json
COPY --from=builder-prod --chown=nonroot:nonroot /vault /vault

USER nonroot:nonroot

# Default container mode: remote MCP over Streamable HTTP (/mcp) under Bun --smol.
# Use `dist/server.js` if you specifically need stdio transport.
ENTRYPOINT ["/usr/local/bin/bun", "--smol"]
CMD ["dist/server-http.js"]

# ---------------------------------------------------------------------------
# Minority escape: Node distroless (legacy host). Build with --target runtime-node.
# Digest bump: debian 13.7 base clears libssl3t64 CVE-2026-75804 / CVE-2026-84782
# (prior pin had 3.5.7-1~deb13u2; latest scans clean HIGH/CRITICAL as of 2026-10-06).
# Same DSA-6682 overlay as `runtime` until nodejs24-debian13 rebuilds.
FROM gcr.io/distroless/nodejs24-debian13@sha256:235cae47d37e0ba4ab70a723ed0bfd4f619c04d16d4226371d5d0c71a52f9211 AS runtime-node
WORKDIR /app

ENV NODE_ENV=production
ENV CLAWQL_BUNDLED_OFFLINE=1
ENV CLAWQL_OBSIDIAN_VAULT_PATH=/vault
ENV MCP_HOST=0.0.0.0

COPY --from=debian-ssl-fix /ssl-overlay/ /
COPY --from=builder-prod --chown=nonroot:nonroot /app/node_modules ./node_modules
COPY --from=builder-prod --chown=nonroot:nonroot /app/packages ./packages
COPY --from=builder-prod --chown=nonroot:nonroot /app/dist ./dist
COPY --from=builder-prod --chown=nonroot:nonroot /app/bin ./bin
COPY --from=builder-prod --chown=nonroot:nonroot /opt/clawql-providers-extract/providers ./providers
COPY --from=builder-prod --chown=nonroot:nonroot /app/package.json ./package.json
COPY --from=builder-prod --chown=nonroot:nonroot /vault /vault

USER nonroot:nonroot

CMD ["dist/server-http.js"]

# ---------------------------------------------------------------------------
# Local dev: Bun host + static Docker CLI (mount host /var/run/docker.sock;
# CLAWQL_SANDBOX_BACKEND=docker). Not the GHCR publish target.
# Build: docker build -f docker/Dockerfile --target runtime-with-docker-cli -t clawql-mcp:local .
FROM oven/bun@sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598 AS runtime-with-docker-cli
ARG DOCKER_STATIC_VERSION=27.4.1
# SHA-256 of docker-<version>.tgz (audit 7.05).
ARG DOCKER_STATIC_SHA256_X86_64=9dc39fa726db525f22bd6861308a09f6c31a14de3e512ba1576a329b833798f5
ARG DOCKER_STATIC_SHA256_AARCH64=4c3a49213419cac4abf4c12b601490d37b0768dcd1bc87c4a8be88a07900f774
WORKDIR /app
USER root
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && ARCH="$(dpkg --print-architecture)" \
  && case "$ARCH" in \
       amd64) DARCH=x86_64; EXPECT="${DOCKER_STATIC_SHA256_X86_64}" ;; \
       arm64) DARCH=aarch64; EXPECT="${DOCKER_STATIC_SHA256_AARCH64}" ;; \
       *) echo "unsupported arch: $ARCH" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://download.docker.com/linux/static/stable/${DARCH}/docker-${DOCKER_STATIC_VERSION}.tgz" \
       -o /tmp/docker.tgz \
  && echo "${EXPECT}  /tmp/docker.tgz" | sha256sum -c - \
  && tar xz --strip-components=1 -C /usr/local/bin -f /tmp/docker.tgz docker/docker \
  && rm -f /tmp/docker.tgz \
  && chmod +x /usr/local/bin/docker
ENV NODE_ENV=production
ENV CLAWQL_BUNDLED_OFFLINE=1
ENV CLAWQL_OBSIDIAN_VAULT_PATH=/vault
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
ENV MCP_HOST=0.0.0.0
COPY --from=builder-prod /app/node_modules ./node_modules
COPY --from=builder-prod /app/packages ./packages
COPY --from=builder-prod /app/dist ./dist
COPY --from=builder-prod /app/bin ./bin
COPY --from=builder-prod /opt/clawql-providers-extract/providers ./providers
COPY --from=builder-prod /app/package.json ./package.json
RUN mkdir -p /vault && chmod 1777 /vault
USER root
ENTRYPOINT ["/usr/local/bin/bun", "--smol"]
CMD ["dist/server-http.js"]

# ---------------------------------------------------------------------------
# D5: in-cluster regulated wire suite (vitest + scripts/security). Outside
# Kyverno imageReferences — tag clawql-wire-tests:ci and kind load.
# Build: docker build -f docker/Dockerfile --target wire-tests -t clawql-wire-tests:ci .
FROM builder AS wire-tests
WORKDIR /app
ENV NODE_ENV=test
ENV CLAWQL_WIRE_TARGET=remote
# Keep vitest + jose from the unpruned builder tree.
USER root
CMD ["npx", "vitest", "run", "--config", "vitest.e2e.config.ts", "scripts/security/regulated-wire.e2e.test.ts", "--reporter=default", "--reporter=junit", "--outputFile.junit=/tmp/wire-junit.xml"]
