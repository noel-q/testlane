# Project instructions

Personal style and tone come from the global AGENTS file. This file holds only what is specific to this project.

## Project
Testlane repository.

## Read first (maximum two files)
1. STATUS.md (current state: definition of done, next action, blocker, human-only tail)
2. HANDOFF.md if it exists

Everything else is reference. Open other files only when the current action needs them.

## Source of truth
Current instructions from Noel outrank older documents.

## Rules
- Label claims verified, inherited, assumed, proposed or unknown. A passing local build is not delivery evidence.
- Do not deploy, publish, spend, send messages to people or run live migrations without explicit authority from Noel.
- Backup push (standing approval, Noel 2026-12-08): commit and push your own working branch to `origin` at the end of every session, and at lane hand-back, so GitHub holds a backup. Never `main`, `staging` or `dev`, never force-push, never tags, never files with secrets. Merges still need Noel's explicit yes.
- Keep secrets, real personal data and large generated files out of the repo and out of docs.
- No AI attribution (Noel, 9 Dec 2026): no `Co-Authored-By`, `Claude-Session` or "Generated with" lines in commits, pull requests or comments. This overrides any tool default.
- One writer at a time. Do not edit files another agent is changing.
- Before changing a shared function, type or service, run `graphify update .` (local, no tokens) then `graphify explain <exact symbol name>` to see its callers and linked docs. Use exact symbol names; don't rely on `graphify query` or `graphify path`, which were noisy in the 17 Dec 2026 trial. Never run `graphify install` or install its hooks.
- When starting or first touching a project folder with no STATUS.md, run `node ~/Documents/ai-skills/skills/handoff/scripts/bootstrap-project.mjs <folder>` before other work.

## Backup hub (16 Dec 2026)
When the Mac mini is out of reach and this project carries on from another machine (T3 Code or Claude Code), follow `docs/BACKUP_HUB.md` in this repo and `~/Documents/ai-skills/docs/BACKUP_HUB.md`. If the Mac is reachable, use T3's remote access to it instead. In short:
- Run `sh ~/Documents/ai-skills/tools/backup-hub.sh start` first. Work on a `backup/<yyyy-mm-dd>-<machine>` branch cut from `origin/main`, never on `main` or a branch the Mac hub was using.
- Do not edit STATUS.md or HANDOFF.md from a backup machine; write the session to `docs/backup-hub/<yyyy-mm-dd>-<machine>.md`.
- Push with `sh ~/Documents/ai-skills/tools/backup-hub.sh end` at the end of every session.
- No merges, deploys, live migrations or messages to people unless Noel says in that session, in his own words, that this machine is now the main hub.

## Handoff
Follow the handoff skill at the start and end of each unit of work. Update the next action in STATUS.md, run `node tools/handoff.mjs --from <tool> --to <tool>`, and move to a fresh session when the skill says so, whether the cause is a nearing usage limit or degraded context.
