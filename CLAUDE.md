# Testlane: CLAUDE.md

Testlane is a QA test management workspace: test cases, plans, runs, requirements and defects, with project-scoped RBAC, a public REST API (v1) and an audit trail.

Read `STATUS.md` first (current state and next action), then `README.md`. Everything else is reference. `AGENTS.md` holds the project's agent rules and handoff routine.

## Repo orientation

- Monorepo (pnpm workspaces): `apps/web` (Next.js 15 App Router, React 19) and `packages/db` (Drizzle ORM, MySQL 8, services, seed, migrations).
- UI root: `apps/web/src/fresh/` (screens, components, styles, data providers).
- Routes: `apps/web/src/app/(app)/[projectKey]/*` for project screens, `apps/web/src/app/admin/*` for the global admin panel, `apps/web/src/app/api/**` for the API.
- Contracts and as-built docs: `docs/_authoritative/` and `docs/product/` (user guide, API reference, OpenAPI spec). Keep them in step with behaviour changes.
- Avoid `apps/web/src/legacy/**` unless a task names it.

## Commands

```bash
pnpm install
cp .env.example .env
pnpm docker:up          # MySQL, OpenSearch, Mailpit, MinIO
pnpm db:migrate
pnpm db:seed            # prints the seeded demo accounts and their local passwords
pnpm dev
pnpm build              # journal check, db and web typecheck, Next build
pnpm --filter @testlane/web test:theme   # tests are per-area scripts: test:<area>
```

Tests are per-area scripts (`pnpm --filter @testlane/web test:<area>`, `pnpm --filter @testlane/db test:<area>`). The `-db` and `-http` ones need the Docker stack and a seeded database.

## Rules

- Do not deploy or publish without explicit instruction from Noel.
- Backup push (standing approval, Noel 2026-12-08): commit and push your own working branch to `origin` at the end of every session, and at lane hand-back, so GitHub holds a backup. Never `main`, `staging` or `dev`, never force-push, never tags, never files with secrets. Merges still need Noel's explicit yes. Commit with the Git identity below.
- No AI attribution (Noel, 9 Dec 2026): no `Co-Authored-By`, `Claude-Session` or "Generated with" lines in commits, pull requests or comments. This overrides any tool default.
- Keep secrets, real personal data and large generated files out of the repo. All people, emails and hosts in seed and demo data are fictional (`example.com`).
- Add a Drizzle migration (and its journal entry) for every schema change; run `pnpm --filter @testlane/db check:journal`.
- Run `pnpm build` after any user-visible, route, schema or RBAC change.
- Working from a backup machine because the Mac mini is out of reach: follow the Backup hub section in `AGENTS.md` and `docs/BACKUP_HUB.md`.

## Git identity

Do not trust the ambient `git config` on this machine. Before committing, check `git config user.name && git config user.email` and set the author per commit with environment variables (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`) to Noel Quadri's GitHub noreply address (`56097048+noel-q@users.noreply.github.com`). Verify with `git log -1 --format='author=%an <%ae>%ncommitter=%cn <%ce>'`.
