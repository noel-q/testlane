<div align="center">
  <img src="./readme-banner.png" alt="Testlane — QA test management workspace" width="100%" />
</div>

<div align="center">

![noel-quadri](https://img.shields.io/badge/noel--quadri-apps--tools-0F6E56?style=flat-square&labelColor=0B3D2E)
![build](https://img.shields.io/badge/build-passing-4FB89F?style=flat-square&labelColor=0B3D2E)
![stack](https://img.shields.io/badge/stack-Next.js%20%7C%20Drizzle%20%7C%20MySQL-B5791E?style=flat-square&labelColor=1A1D20)

</div>

## Testlane

A QA test management workspace — test cases, test runs, test plans,
requirements, and defects, woven into one workflow instead of scattered
across a spreadsheet and a bug tracker.

Built as a full-stack, from-scratch project: a Next.js App Router frontend,
a real MySQL/Drizzle backend, role-based access control, and an audited admin
panel. Started as a frontend-only prototype over local storage, then rebuilt
module by module onto a real database and API layer.

---

## What it does

- **Test cases**: nested folders, tags, custom fields, rich text, step-level
  results, version history, copy and move between projects, a recycle bin, and
  bulk actions that work on "Select all" with server-side counts.
- **Test plans**: query-built plans that resolve as you build them.
- **Test runs**: keyboard-first execution (one keypress per Pass, Fail, Blocked
  or Skip), per-case assignees, sealed and reopened runs, scheduled runs, and
  run history on every case.
- **Requirements and defects**: traceability back to the cases and runs that
  cover them, with optional Jira linking.
- **Milestones and reports**: server-counted dashboards, saved and shareable
  reports, PDF and CSV exports, milestone reports.
- **Import and automation**: CSV import with column mapping, an import from a
  Testiny server, and CI results posted as JUnit, Playwright or JSON.
- **Public API (v1)**: API keys with access levels and project limits, rate
  limits, and an OpenAPI 3.1 spec in `docs/product/openapi-v1.yaml`.
- **Administration**: users, role definitions and permissions, project-scoped
  RBAC enforced at the service layer, organisations, mail settings, and an
  audit trail of who did what.
- **Themes**: a light theme and four dark themes.

How it got here, month by month, is in [`docs/TIMELINE.md`](docs/TIMELINE.md).
Release notes for 0.6.0 to 0.11.1 are in [`docs/release-notes/`](docs/release-notes/).

---

## What's still a work in progress

Testlane is at `0.12.0-beta`. The core workflow is real and runs on MySQL.
Some parts are deliberately thin in this public copy:

- **Single sign-on is a placeholder.** The CAS sign-in and the outbound
  provisioning queue (SQS) exist as code, are off unless `CAS_ENABLED` /
  `PROVISIONING_SYNC_ENABLED` are set, and have never been pointed at a real
  identity provider in this repository. The baseline SSO domain is the
  placeholder `example.com` (`packages/db/src/auth/sso-domain.ts`); set
  `SSO_DOMAINS` for a real one.
- **Help** pages are copied from a BookStack wiki. With no `BOOKSTACK_*`
  settings the Help screen shows its empty state.
- **The `/demo` page** has no video: the walkthrough recording is not published
  here.
- **Search** is plain MySQL queries. The OpenSearch container in
  `docker-compose.yml` is not used by the app.
- **Specs that need the Docker stack** (`-db` and `-http` scripts) are not run in
  CI here, and the build has only been checked on Node 22 in this refresh.

## Known limitations

- **Local demo accounts only.** `pnpm db:seed` creates fictional people on
  `example.com` and gives each a random local-only password, printed by the
  seed and saved to `packages/db/.seed-credentials.local.json` (git-ignored).
  A break-glass `demo@example.com` account uses `DEMO_USER_PASSWORD`, whose
  `.env.example` default is for local use only. Replace it anywhere else.
- **Not production hosting.** There is no production deployment recipe in this
  repository, and a real deployment needs its own secrets, SMTP, storage and
  identity provider.
- **Seed data is fictional.** Every person, email and host in the seed and the
  fixtures is invented (`example.com`, `example.test`).

## Tech stack

- **Frontend**: Next.js 15 App Router, React 19, authored CSS
- **Backend**: Next.js API routes, Drizzle ORM, MySQL 8
- **Auth**: NextAuth.js (credentials + JWT sessions), API tokens for the public API
- **Storage and mail (local)**: MinIO (S3 API) and Mailpit via Docker Compose
- **Tooling**: pnpm workspaces, Docker Compose, `node --test` and `tsx --test`

## Running it locally

Requirements: Node.js 24.22.1 or newer (see `.nvmrc`), pnpm 9, Docker Desktop,
and Git.

```bash
git clone https://github.com/noel-q/testlane.git
cd testlane
pnpm install
cp .env.example .env
pnpm docker:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Open `http://localhost:3000`. The app redirects to `/login`; the seed command
prints the demo account emails and their local passwords.

Build and checks:

```bash
pnpm build                              # journal check, typecheck, Next build
pnpm --filter @testlane/web test:theme  # unit tests are per-area scripts
pnpm api:validate                       # needs the database and a running server
```

## Case study

This project is documented with honest readiness signals (tests, docs, CI)
at [noel-q.dev](https://noel-q.dev/projects/testlane).

## Author

Built by **Noel Quadri** ([@noel-q](https://github.com/noel-q)) —
Solutions Engineer, Cloud & DevOps, London, UK.

[LinkedIn](https://www.linkedin.com/in/noelquadri2001) ·
[GitHub](https://github.com/noel-q)

## License

[MIT](./LICENSE) © 2026 Noel Quadri
