# Testlane: backup hub setup

How to carry on Testlane from another machine through T3 Code when the Mac mini is out of reach. The shared rules are in `~/Documents/ai-skills/docs/BACKUP_HUB.md`; the machine setup (Claude Code, T3, skills, no-attribution settings) is section 2 there. This page adds only what is specific to Testlane.

## Facts
- Repo: `noel-q/testlane` (public). Mac path: `~/Documents/GitHub/testlane`; clone to the same path on the backup machine.
- Integration branch: `main`. Backup branches: `backup/<yyyy-mm-dd>-<machine>` from `origin/main`.
- Git identity, per repo: `git config user.name "Noel Quadri"` and `git config user.email "56097048+noel-q@users.noreply.github.com"` (see CLAUDE.md, Git identity).
- Public repo: everything pushed is public, so no private notes, briefs or secrets on any branch.

## First session on a new machine
```bash
git clone https://github.com/noel-q/testlane ~/Documents/GitHub/testlane
cd ~/Documents/GitHub/testlane
git config user.name "Noel Quadri"
git config user.email "56097048+noel-q@users.noreply.github.com"
git switch -c backup/$(date +%Y-%m-%d)-$(hostname -s) origin/main
sh ~/Documents/ai-skills/tools/backup-hub.sh start
pnpm install
cp .env.example .env
```
The full local stack (`pnpm docker:up`, `db:migrate`, `db:seed`) needs Docker Desktop and about 4 GB of RAM. Without Docker, `pnpm build` and the non-db, non-http `test:<area>` scripts still run.

## Works off the Mac
- Code, docs, the OpenAPI spec and contracts in `docs/`.
- `pnpm build` and unit-level `test:<area>` scripts; the `-db` and `-http` ones once Docker is up.

## Mac only (park it)
- Anything that needs the Mac's existing `relay-mysql` data volume or its local `.env` values: start from a fresh seed instead.
- iPhone simulator theme checks.
- The Project Organiser register and log.csv line.

## Ending a session
Write `docs/backup-hub/<yyyy-mm-dd>-<machine>.md` (done, verification, open questions, one next action, "log.csv line owed"), commit it on the backup branch, then `sh ~/Documents/ai-skills/tools/backup-hub.sh end`.
