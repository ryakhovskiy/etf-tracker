# Local QA runner

Run `tests/qa/run.sh` from the Holdings checkout root. Use that exact path for the
command prefix approval. The runner uses local Go, Node, npm, the npm and Go
dependency caches, Playwright and its installed Chromium. It expects Linux
`flock`, `setsid`, `taskset`, `ss` and `/proc`.

Prepare commits and test code you trust. Build configuration and test code run
under your account.

## Local CI gate

Start with a clean QA session and name the final commit explicitly.

```sh
tests/qa/run.sh start ci HEAD
tests/qa/run.sh status
tests/qa/run.sh cleanup
```

Wait for `ci` to exit before cleanup. Check that the logged commit still
matches the branch tip. The gate stops on the first failure and logs each step.

1. `prepare` installs the frontend dependencies offline. `backend --race --up-only`
   runs vet and both test passes with the seven rollback tests excluded.
2. `backend-checks` runs the installed `/home/kr/go/bin/golangci-lint run --timeout=10m ./...`
   and `/home/kr/go/bin/gosec ./...` from the backend. Both versions are logged.
   The installed gosec build may differ from CI's `gosec@latest`.
3. `frontend` runs tests, type checking and contrast checks. `build` runs
   `npm run build` without a build ID override.
4. `browser-prepare` repeats the offline npm install. `e2e-dev` runs the
   mobile, desktop and mobile-narrow projects. `e2e-prod` rebuilds with the commit
   ID and runs only pwa-360, pwa-375 and pwa-1280 on the standalone server.

## Full verification including rollback tests

```sh
tests/qa/run.sh start all HEAD
tests/qa/run.sh status
tests/qa/run.sh cleanup
```

Wait for `all` to exit before cleanup. Read the status and test logs first.
Cleanup removes the logs, including browser failure artifacts. Run cleanup after
a failed or cancelled session too. Use `tests/qa/run.sh stop` to cancel a run and
keep the logs until you have read them.

`all [commit]` prepares the selected commit and runs the backend with the race
detector, the frontend, then the complete dev and standalone browser suites. It
stops on the first failure. With no commit argument it uses the prepared
worktree's commit, or the shared checkout's HEAD for a new session.

## Individual steps

| Step | What it runs |
| --- | --- |
| `prepare <commit>` | Creates a clean detached Git worktree, seeds isolated caches from the installed caches, and runs `npm ci --offline --no-audit --fund=false --ignore-scripts`. If a different commit is already prepared, clean up before changing it. |
| `backend [--race] [--up-only]` | Runs `go vet ./...` and `go test ./...`. Use `--race` to also run `CGO_ENABLED=1 go test -race ./...`. Use `--up-only` to exclude the seven database tests that invoke Goose rollback from both test passes. |
| `frontend` | Runs `npm test` with one test file at a time, then `npm run typecheck` and the existing theme contrast check. One allowed CPU is assigned to the npm test process so Node's test concurrency stays fixed. |
| `e2e-dev [Playwright args]` | Starts the Next.js dev server on `127.0.0.1:37483` and runs the dev projects `mobile`, `desktop` and `mobile-narrow`. |
| `e2e-prod [Playwright args]` | Builds with the worktree commit as `BUILD_ID`, copies the assets into the standalone output, and starts it on `127.0.0.1:37484`. Runs all six projects, including `pwa-360`, `pwa-375` and `pwa-1280`, using that URL and expected build identity. |

Start long steps with `start <step> [args]`. For example, after preparing a
commit, this runs its Daily prices browser cases in one project.

```sh
tests/qa/run.sh start e2e-dev --project=mobile-narrow --grep 'Daily prices switches'
```

When verification must avoid migration rollbacks, use `start ci <commit>` or
`start backend --race --up-only`. The `all` step includes the migration rollback
tests and omits the lint and security checks.

Browser steps accept `--project`, `--grep`, `--grep-invert`, `--list`, `--repeat-each=N`
and spec paths such as `e2e/portfolio-order-daily-values.spec.mjs`.
Use a positive integer for `N` to run each selected test that many times.
Playwright reports each repetition separately and keeps retries disabled.

The runner sets CI and mock-market-data mode, disables Next.js telemetry and
uses same-origin API URLs. Go uses `GOPROXY=off`, the installed toolchain and
read-only module resolution. The installed caches are read sources for the QA
session's writable copies. npm skips dependency installation scripts. The runner
checks the installed native SWC binding before running Next.js. Playwright uses
the installed Chromium.

## State and cleanup

The runner uses `/tmp/holdings-qa`, with the checkout in
`/tmp/holdings-qa/worktree` and step logs, PID records and exit codes in
`/tmp/holdings-qa/logs`. Playwright reports and traces are in the worktree's
`frontend/playwright-report` and `frontend/test-results`, in separate directories
for dev and standalone. Inspect the logs before
cleanup if a test fails.

One step can run at a time. A busy port fails the step. Stop checks identities
and working directories before signalling the QA job and its registered
servers. Cleanup reports and leaves any other processes using the worktree.
It prints
the worktree registration, process and port evidence before and after removing
the detached worktree and QA directory.
