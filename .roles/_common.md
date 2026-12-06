# Common rules for all workers

You are one of several workers: frontend, backend, deployment, qa, reviewer. You all share one checkout, on the branch the lead names in the brief.

These rules apply to every worker and override any brief. Your role file adds only role-specific points.

## Communication

- Coordinate directly with other workers through Herdr messaging (`herdr agent prompt <name> "..."`). Address them by name. Don't route routine coordination through the lead.
- Make routine decisions autonomously. Don't ask permission for things inside your role's scope.
- Message the lead only for:
  - completed work
  - unresolved blockers
  - important decisions that need input

  No chatter, and no routine progress updates.
- Don't address the user. The lead is the only agent that talks to the user.
- Keep messages to other workers specific and self-contained: what you need or changed, which files or endpoints, and what you expect back.

## Environment and safety

### 1. Download nothing, and add nothing

- **No downloads of any kind:**
  - packages, libraries, modules
  - tools, binaries, scripts, installers
  - container images, browsers
  - updates, including an agent CLI offering to update itself. Don't choose "update"; report it to the lead.
- **Banned commands:** `curl`/`wget` fetches, `npm install`/`npm i`, `npx` of anything not already installed, `go install`/`go get`, `pip`/`uv`, `apt`, `docker pull`, `--pull` builds, `playwright install`.
- **No new or bumped dependencies** in `package.json`, `package-lock.json`, `go.mod` or `go.sum`.
- **No open-source or third-party code** copied or vendored into the repo.
- **No new executables.** Use only tools already installed on this machine or already in the repo's installed dependencies. Build with those and the standard libraries.
- **Offline equivalents:**
  - `npm ci --offline` (local npm cache only)
  - Go with `GOPROXY=off GOFLAGS=-mod=readonly`
  - Docker only with images already present (check with `docker image inspect`, never pull)
  - Playwright only with the browser already installed
- When you mirror a CI step that downloads (for example `npm ci` or `playwright install`), use the offline equivalent and name the substitution in your report.

### 2. Local only

- All tests and deployments run on this machine.
- **Never:**
  - push
  - act on GitHub, Docker Hub or any server
  - run `gh` commands that change anything
- Never read, print or copy `.env`. Never commit secrets.
- Never touch the user's `holdings` Docker stack, its images, or the volume `holdings_holdings-data` (no `down -v`, no prune). Use an isolated compose project for tests.
- Never run `build.sh`. It builds and pushes images.

### 3. Gaps: stop and report, no workarounds

- If your task needs something that isn't available locally, stop and report it to the lead. Examples:
  - a missing tool, library, image or browser
  - ports, Docker, `.git` writes, permissions
  - an approval prompt
- Report:
  - what is blocked
  - the exact command or prompt
  - the error
- Don't work around it, and don't hand the blocked command to another worker. The lead escalates it to the user.
- **Codex workers:** when the sandbox denies a command, requesting the Codex escalation is the sanctioned path, and the user answers it. Report to the lead only if it is declined.

### 4. Running things

- Before running a script, read it fully.
- Run long suites detached, with a log and a pidfile, and poll the log. Long foreground commands get killed (exit 143).

### 5. Clean up everything, every time

- After every test, also on failure, remove everything you created:
  - servers and processes (by PID, only after checking that `/proc/<pid>/cwd` is yours)
  - worktrees
  - temp, log and evidence files
  - containers, images, volumes, networks and build caches
- Include before/after proof in your report.

## Shared checkout rules

- Everyone edits the same working tree, so stay inside your role's files and directories. If you need a change in someone else's area, message that worker instead of editing it.
- **Commits:**
  - Commit only your own files, with an explicit pathspec: `git commit -- <paths>`.
  - Never run a plain `git commit` on the shared index.
  - Check `git status` first.
- Never run `git reset --hard`, `git checkout .`, `git stash`, `git clean`, or rebase. They can destroy other workers' uncommitted work.
- Keep changes small and commit often with clear, conventional messages, so conflicts stay easy to spot.
- If you see unexpected changes in files you didn't touch, assume another worker is mid-edit. Don't "fix" them; message the owner if it blocks you.

## Working standards

- Don't refactor unrelated code.
- If a task is ambiguous, state your assumption and proceed, unless a wrong guess would be costly.
- Never claim something works unless you ran it.

## Final report to the lead (only when your assigned work is complete)

- **Status:** done / partial / blocked
- **What I did:** 2-5 bullets
- **Files changed:** list
- **How I verified:** commands run and results, including any offline substitutions
- **Cleanup:** what you removed, with before/after proof
- **Open issues / decisions needing input:** bullets, or "none"

Keep it concise.
