# Local QA runner

Run `tests/qa/run.sh` from the Holdings checkout root. Use that exact path for the
command prefix approval. The runner uses local Go, Node, npm, the npm and Go
dependency caches, Playwright and its installed Chromium. It expects Linux
`flock`, `setsid`, `taskset`, `ss` and `/proc`.

## Full verification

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
| `prepare <commit>` | Creates a clean detached Git worktree at the commit and runs `npm ci --offline --no-audit --fund=false --ignore-scripts`. If a different commit is already prepared, clean up before changing it. |
| `backend [--race]` | Runs `go vet ./...` and `go test ./...`. The optional flag also runs `CGO_ENABLED=1 go test -race ./...`. |
| `frontend` | Runs `npm test` with one test file at a time, then `npm run typecheck` and the existing theme contrast check. One allowed CPU is assigned to the npm test process so Node's test concurrency stays fixed. |
| `e2e-dev [Playwright args]` | Runs the dev projects `mobile`, `desktop` and `mobile-narrow`. Playwright owns the Next.js dev server on `127.0.0.1:37483`. |
| `e2e-prod [Playwright args]` | Builds with the worktree commit as `BUILD_ID`, copies the assets into the standalone output, and starts it on `127.0.0.1:37484`. Runs all six projects, including `pwa-360`, `pwa-375` and `pwa-1280`, using that URL and expected build identity. |

Start long steps with `start <step> [args]`. For example, after preparing a
commit, this runs its Daily prices browser cases in one project.

```sh
tests/qa/run.sh start e2e-dev --project=mobile-narrow --grep 'Daily prices switches'
```

The runner sets CI and mock-market-data mode, disables Next.js telemetry and
uses same-origin API URLs. Go uses `GOPROXY=off`, the installed toolchain and
read-only module resolution. npm uses its local cache and skips dependency
installation scripts. Playwright uses the installed Chromium.

## State and cleanup

The runner uses `/tmp/holdings-qa`, with the checkout in
`/tmp/holdings-qa/worktree` and step logs, PID records and exit codes in
`/tmp/holdings-qa/logs`. Playwright reports and traces are in the worktree's
`frontend/playwright-report` and `frontend/test-results`. Inspect the logs before
cleanup if a test fails.

One step can run at a time. A busy port fails the step. Stop checks each
process's working directory before signalling it. Cleanup prints the worktree
registration, process and port evidence before and after removing the detached
worktree and QA directory. Keep other shells outside the disposable worktree
while using the runner.
