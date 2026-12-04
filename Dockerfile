# Testlane — production image
#
# Two usable build targets from this one file:
#   docker build --target runner   -t testlane:latest    .   (default — the app server)
#   docker build --target builder  -t testlane:migrator  .   (full monorepo — run one-off
#                                                           `pnpm db:migrate` / `pnpm db:seed`
#                                                           commands against it; drizzle-kit is a
#                                                           devDependency, not traced into the
#                                                           pruned standalone runner image below)
#
# See internal notes for the full build/push/run runbook.

# BUG-308: Node 24.22.1 blocks the compromised eMudhra intermediate CA keys and carries the October 2026
# security fixes. Pinned by tag and multi-arch index digest; bump both deliberately, never float.
ARG NODE_VERSION=24.22.1-slim
ARG NODE_DIGEST=sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

# ---------------------------------------------------------------------------
# deps — install the full pnpm workspace once, cached across builds
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}@${NODE_DIGEST} AS deps
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/db/package.json packages/db/package.json
# BUG-541: pnpm patches (next@15.5.18 gzips route-handler responses); the frozen install fails without them.
COPY patches ./patches

RUN pnpm install --frozen-lockfile

# ---------------------------------------------------------------------------
# builder — full source + build output. Also the `migrator` target (has
# drizzle-kit + tsx + packages/db source, enough to run migrate/seed).
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}@${NODE_DIGEST} AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

COPY --from=deps /repo/node_modules /repo/node_modules
COPY --from=deps /repo/apps/web/node_modules /repo/apps/web/node_modules
COPY --from=deps /repo/packages/db/node_modules /repo/packages/db/node_modules
COPY . .

# Optional CDN for static assets (S3 + CloudFront path in the deployment
# guide) — unset for the single-VM path, assets are served by the app itself.
ARG CDN_ASSET_PREFIX=""
ENV CDN_ASSET_PREFIX=${CDN_ASSET_PREFIX}

# Build/version identifier, assembled in CI from package.json's version +
# CI_COMMIT_SHORT_SHA (testlane-shared.mdc §11). Empty for a plain local
# `docker build` — the app falls back to a "dev build" label (see FreshShell.tsx).
ARG APP_BUILD_VERSION=""
ENV NEXT_PUBLIC_APP_BUILD_VERSION=${APP_BUILD_VERSION}

# Real values are supplied at deploy time (docker run -e / compose env_file) —
# these are dummy build-time placeholders only. NEXTAUTH_SECRET/DATABASE_URL
# are read at runtime by the app, not baked into the build; they don't need
# to be real for `next build` to succeed, but next.config.ts's dotenv load
# expects the vars to at least be *set* (any value) or it can't resolve them.
ENV DATABASE_URL="mysql://build:build@127.0.0.1:3306/build" \
    NEXTAUTH_SECRET="build-time-placeholder-not-used-at-runtime" \
    NEXTAUTH_URL="http://localhost:3000" \
    NEXT_PUBLIC_APP_URL="http://localhost:3000"

# The journal check first, as the root `build` does, so a bad journal fails before any image is pushed (WI-78).
RUN pnpm --filter @testlane/db check:journal && pnpm --filter @testlane/web build

# ---------------------------------------------------------------------------
# runner — lean production image: standalone server + static assets only.
# No devDependencies, no drizzle-kit, no unrelated workspace source.
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}@${NODE_DIGEST} AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

RUN groupadd --system --gid 1001 nodejs \
  && useradd --system --uid 1001 --gid nodejs nextjs

# Next.js standalone output mirrors the monorepo path (apps/web/server.js),
# not a flat server.js — see internal notes for why.
COPY --from=builder --chown=nextjs:nodejs /repo/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=nextjs:nodejs /repo/apps/web/public ./apps/web/public

USER nextjs
EXPOSE 3000

CMD ["node", "apps/web/server.js"]
