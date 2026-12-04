import fs from 'node:fs'
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import type { NextConfig } from 'next'

const monorepoRoot = path.resolve(__dirname, '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

// WI-190: the public API (src/lib/api/public-api-routes.json) also answers under /api/v1. Read, not imported, so this
// file needs no JSON-module setting; a broken file fails the build. Each :param matches only a 26-character id, so an
// alias never reaches a static sibling such as /api/runs/summaries or /api/bulk-jobs/active.
const publicApiRoutes = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'src/lib/api/public-api-routes.json'), 'utf8'),
) as { path: string }[]
const publicApiPaths = [...new Set(publicApiRoutes.map((route) => route.path))]

const nextConfig: NextConfig = {
  transpilePackages: ['@testlane/db'],
  // Deployment guide (internal notes): produces a self-contained
  // .next/standalone server bundle (node_modules pruned to only what's actually
  // used) so the production Docker image doesn't need a full pnpm install.
  output: 'standalone',
  // Pinned so worktrees nested inside the repo (.claude/worktrees/*) trace from their own root, not the outer checkout's lockfile.
  outputFileTracingRoot: monorepoRoot,
  // WI-15: the health route bundles the migration journal (@testlane/db/schema-version); file tracing would also copy
  // the JSON into the image, which must not carry drizzle/ (the bundled copy is the one the route reads).
  outputFileTracingExcludes: { '/api/health': ['../../packages/db/drizzle/**'] },
  // PRJA-4345: the milestone report's PDF fonts (Noto Sans), read from disk at render time by whichever route's drain
  // runs the job, so every route carries them (one copy in the standalone output, at the repo-relative path).
  outputFileTracingIncludes: { '/**': ['../../packages/db/services/milestone-report/fonts/*'] },
  // Optional: serve built JS/CSS from a CDN (e.g. S3 + CloudFront) instead of
  // the app server itself. Unset by default — local/single-VM builds are
  // unaffected. Set at build time (Dockerfile's CDN_ASSET_PREFIX build-arg);
  // baked into the build, can't be changed at container-run time.
  assetPrefix: process.env.CDN_ASSET_PREFIX || undefined,
  // Branch `eslint-hooks`: `pnpm build` is the only gate (testlane-shared.mdc §2).
  // `next build` runs ESLint by default whenever a config is discoverable
  // (next/dist/build/index.js: shouldLint = !ignoreESLint && runLint, runLint
  // hardcoded true), so landing eslint.config.mjs would wire the linter into
  // the build. Run it deliberately: pnpm --filter @testlane/web exec eslint src
  eslint: { ignoreDuringBuilds: true },
  // N-BUG-35: nothing uses next/image, so the /_next/image optimiser (the RCE advisories' entry point) stays off.
  images: { unoptimized: true },
  // WI-35 / E1: the admin page is the Audit Trail; the old URL keeps working. Temporary (307) and
  // relative, so it never sticks in a browser cache and stays on this host behind the tunnel.
  // BUG-232: My Profile and My Account left /admin for /account. Redirected here, not in pages
  // under /admin, so they apply before the Admin gate and an Editor's old link doesn't land on
  // /admin-forbidden.
  // WI-190: /api/v1/<path> serves the route file at /api/<path>, for the paths in public-api-routes.json only.
  async rewrites() {
    return publicApiPaths.map((apiPath) => ({
      source: '/api/v1' + apiPath.slice('/api'.length).replace(/:([A-Za-z]+)/g, ':$1([0-9A-Za-z]{26})'),
      destination: apiPath,
    }))
  },
  // N-BUG-37: the browser security headers, on every response (pages, API routes, static files). Fixed strings, so build
  // time is fine. The page Content-Security-Policy is set in src/middleware.ts instead: it names the attachment bucket's
  // origin, which only the running task knows (S3_* are task environment), and it must not sit beside the attachment
  // route's own SVG sandbox policy. HSTS is one week with no includeSubDomains while Dev's TLS front is hand-wired;
  // browsers ignore it on plain-HTTP responses (lanes). Fullscreen stays allowed: the video players use it.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
          },
          { key: 'Strict-Transport-Security', value: 'max-age=604800' },
        ],
      },
    ]
  },
  async redirects() {
    return [
      { source: '/admin/audit-log', destination: '/admin/audit-trail', permanent: false },
      { source: '/admin/profile', destination: '/account/profile', permanent: false },
      { source: '/admin/account', destination: '/account/settings', permanent: false },
    ]
  },
}

export default nextConfig
