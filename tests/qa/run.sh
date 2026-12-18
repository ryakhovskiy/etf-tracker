#!/usr/bin/env bash
set -uo pipefail
umask 077

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 1
script="$repo/tests/qa/run.sh"
qa=/tmp/holdings-qa
worktree="$qa/worktree"
logs="$qa/logs"
dev_port=37483
prod_port=37484

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
tests/qa/run.sh prepare <commit>
tests/qa/run.sh backend [--race]
tests/qa/run.sh frontend
tests/qa/run.sh e2e-dev [Playwright args]
tests/qa/run.sh e2e-prod [Playwright args]
tests/qa/run.sh all [commit]
tests/qa/run.sh start <step> [args]
tests/qa/run.sh status | stop | cleanup
USAGE
}

require_session() {
  [[ -d "$qa" && ! -L "$qa" && -O "$qa" &&
     -f "$qa/repo" && ! -L "$qa/repo" && $(<"$qa/repo") == "$repo" ]] ||
    die "$qa is not a QA workspace owned by this checkout."
}

open_session() {
  if [[ ! -e "$qa" && ! -L "$qa" ]]; then
    mkdir -- "$qa" || exit 1
    printf '%s\n' "$repo" > "$qa/repo" || exit 1
  fi
  require_session
  mkdir -p -- "$logs" "$qa/tmp" "$qa/go-cache" || exit 1
}

lock_session() {
  [[ ! -L "$qa/lock" ]] || die "Unexpected symbolic link at $qa/lock"
  exec 9>"$qa/lock" || exit 1
  flock -n 9 || die "A QA step is already running. Use status or stop."
}

require_worktree() {
  local common_dir
  common_dir=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir) || exit 1
  [[ -d "$worktree" && ! -L "$worktree" && -f "$worktree/.git" &&
     $(git -C "$worktree" rev-parse --show-toplevel) == "$worktree" &&
     $(git -C "$worktree" rev-parse --path-format=absolute --git-common-dir) == "$common_dir" ]] ||
    die "Run prepare <commit> first."
}

checkout_commit() {
  local revision=$1 commit
  commit=$(git -C "$repo" rev-parse --verify --end-of-options "$revision^{commit}") || exit 1
  if [[ -e "$worktree" || -L "$worktree" ]]; then
    require_worktree
    [[ $(git -C "$worktree" rev-parse HEAD) == "$commit" ]] ||
      die "The QA worktree holds a different commit. Run cleanup before preparing $commit."
  else
    git -C "$repo" worktree add --detach "$worktree" "$commit" || exit 1
  fi
}

set_environment() {
  export CI=true MARKETDATA_MODE=mock NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_API_URL=''
  export GOPROXY=off GOSUMDB=off GOFLAGS=-mod=readonly GOTOOLCHAIN=local
  export GOCACHE="$qa/go-cache" TMPDIR="$qa/tmp"
  export npm_config_offline=true npm_config_logs_dir="$logs/npm"
  export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
  unset API_PROXY_URL BUILD_ID PLAYWRIGHT_BASE_URL PLAYWRIGHT_EXPECTED_BUILD_ID PLAYWRIGHT_PORT
}

prepare() (
  cd "$worktree/frontend" || exit 1
  npm ci --offline --no-audit --fund=false --ignore-scripts || exit $?
  git -C "$worktree" rev-parse HEAD > "$qa/prepared"
)

backend() (
  cd "$worktree/backend" || exit 1
  go vet ./... && go test ./... || exit $?
  if [[ ${1:-} == --race ]]; then
    CGO_ENABLED=1 go test -race ./...
  fi
)

frontend() (
  cd "$worktree/frontend" || exit 1
  local cpu
  cpu=$(awk '/^Cpus_allowed_list:/ {print $2}' /proc/self/status) || exit 1
  cpu=${cpu%%[-,]*}
  [[ $cpu =~ ^[0-9]+$ ]] || die "Could not read the allowed Linux CPUs."
  # Node defaults to max(availableParallelism() - 1, 1) test files at a time.
  taskset --cpu-list "$cpu" npm test &&
    npm run typecheck &&
    node scripts/check-theme-contrast.mjs
)

port_free() {
  local listeners
  listeners=$(ss -H -ltn "sport = :$1") || return
  [[ -z $listeners ]] || die "Port $1 is already in use: $listeners"
}

e2e_dev() (
  cd "$worktree/frontend" || exit 1
  port_free "$dev_port" || exit $?
  export PLAYWRIGHT_PORT="$dev_port"
  npm run test:e2e -- "$@"
)

signal_in_worktree() {
  local signal=$1 pid=$2 cwd
  cwd=$(readlink -- "/proc/$pid/cwd") || return 0
  case $cwd in
    "$worktree"|"$worktree/"*)
      printf '%s PID %s in %s\n' "$signal" "$pid" "$cwd"
      kill "-$signal" "$pid" 2>/dev/null || true
      ;;
  esac
}

wait_for_http() {
  node --input-type=module - "$1" <<'JS'
const url = `http://127.0.0.1:${process.argv[2]}/`;
for (let i = 0; i < 80; i++) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null);
  if (response?.ok) process.exit(0);
  await new Promise(resolve => setTimeout(resolve, 250));
}
console.error(`Standalone server did not become ready at ${url}`);
process.exit(1);
JS
}

e2e_prod() (
  cd "$worktree/frontend" || exit 1
  port_free "$prod_port" || exit $?
  local server commit
  commit=$(git -C "$worktree" rev-parse HEAD) || exit 1
  BUILD_ID="$commit" npm run build || exit $?
  mkdir -p .next/standalone/.next/static .next/standalone/public || exit 1
  cp -a .next/static/. .next/standalone/.next/static/ &&
    cp -a public/. .next/standalone/public/ || exit $?
  (
    cd .next/standalone || exit 1
    exec env HOSTNAME=127.0.0.1 PORT="$prod_port" node server.js
  ) > "$logs/standalone.log" 2>&1 &
  server=$!
  trap 'signal_in_worktree TERM "$server"; wait "$server" 2>/dev/null || true' EXIT
  printf '%s\n' "$server" > "$logs/standalone.pid"
  wait_for_http "$prod_port" || { tail -n 20 "$logs/standalone.log"; exit 1; }
  kill -0 "$server" 2>/dev/null || die "The standalone process exited."
  PLAYWRIGHT_BASE_URL="http://127.0.0.1:$prod_port" PLAYWRIGHT_EXPECTED_BUILD_ID="$commit" \
    npm run test:e2e -- "$@"
)

perform_step() {
  local step=$1
  shift
  case $step in
    prepare) prepare ;;
    backend) backend "$@" ;;
    frontend) frontend ;;
    e2e-dev) e2e_dev "$@" ;;
    e2e-prod) e2e_prod "$@" ;;
    all)
      record_step prepare &&
        record_step backend --race &&
        record_step frontend &&
        record_step e2e-dev &&
        record_step e2e-prod
      ;;
  esac
}

process_start() {
  local stat
  local -a fields
  IFS= read -r stat < "/proc/$1/stat" || return 1
  read -r -a fields <<< "${stat##*) }"
  [[ ${fields[0]:-} != Z && -n ${fields[19]:-} ]] || return 1
  printf '%s\n' "${fields[19]}"
}

record_step() {
  local step=$1 result started pid=$BASHPID
  shift
  started=$(process_start "$pid") || return 1
  rm -f -- "$logs/$step.exit"
  printf '%s %s\n' "$pid" "$started" > "$logs/$step.pid"
  printf 'Running %s at %s\n' "$step" "$(git -C "$worktree" rev-parse --short HEAD)" |
    tee "$logs/$step.log"
  perform_step "$step" "$@" >> "$logs/$step.log" 2>&1
  result=$?
  printf '%s\n' "$result" > "$logs/$step.exit"
  printf '%s finished with exit %s. Log: %s\n' "$step" "$result" "$logs/$step.log"
  return "$result"
}

status() {
  local step pid started state
  for step in prepare backend frontend e2e-dev e2e-prod all; do
    if [[ -f "$logs/$step.exit" ]]; then
      state="exit $(<"$logs/$step.exit")"
    elif [[ -f "$logs/$step.pid" ]] &&
         read -r pid started < "$logs/$step.pid" &&
         [[ $(process_start "$pid" 2>/dev/null) == "$started" ]]; then
      state="running (PID $pid)"
    elif [[ -f "$logs/$step.pid" ]]; then
      state="interrupted"
    else
      state="not started"
    fi
    printf '%s  %s\n' "$step" "$state"
    if [[ -f "$logs/$step.log" ]]; then
      tail -n 6 "$logs/$step.log"
    fi
  done
  if [[ -f "$logs/standalone.log" ]]; then
    printf '%s\n' 'standalone server log'
    tail -n 6 "$logs/standalone.log"
  fi
}

worktree_processes() {
  find /proc -maxdepth 2 -type l -name cwd \
    \( -lname "$worktree" -o -lname "$worktree/*" \) -printf '%h\n' 2>/dev/null |
    sed 's@^/proc/@@'
}

stop() {
  local pid attempt
  local -a pids
  mapfile -t pids < <(worktree_processes)
  printf 'Worktree processes before stop: %s\n' "${pids[*]:-none}"
  for pid in "${pids[@]}"; do signal_in_worktree TERM "$pid"; done
  for ((attempt=0; attempt<25; attempt++)); do
    mapfile -t pids < <(worktree_processes)
    if ((${#pids[@]} == 0)); then
      printf '%s\n' 'Worktree processes after stop: none'
      return 0
    fi
    sleep 0.2
  done
  for pid in "${pids[@]}"; do signal_in_worktree KILL "$pid"; done
  sleep 0.2
  mapfile -t pids < <(worktree_processes)
  printf 'Worktree processes after stop: %s\n' "${pids[*]:-none}"
  ((${#pids[@]} == 0))
}

workspace_proof() {
  local label=$1 registrations listeners
  registrations=$(git -C "$repo" worktree list --porcelain) || return
  listeners=$(ss -H -ltn "( sport = :$dev_port or sport = :$prod_port )") || return
  printf '%s cleanup\n' "$label"
  if [[ -d "$qa" ]]; then printf '%s\n' "QA directory present: $qa"; else printf '%s\n' 'QA directory absent'; fi
  if grep -Fqx "worktree $worktree" <<< "$registrations"; then
    printf '%s\n' "Registered worktree: $worktree"
  else
    printf '%s\n' 'QA worktree absent from Git'
  fi
  printf 'Listeners on QA ports: %s\n' "${listeners:-none}"
}

cleanup() {
  workspace_proof Before || exit $?
  stop || die "Processes are still using the QA worktree."
  lock_session
  if [[ -e "$worktree" || -L "$worktree" ]]; then
    require_worktree
    git -C "$repo" worktree remove "$worktree" || exit $?
  fi
  rm -r -- "$qa" || exit $?
  workspace_proof After
}

validate_step() {
  local step=$1
  shift
  case $step in
    prepare) (($# == 1)) || die "Usage: tests/qa/run.sh prepare <commit>" ;;
    backend) (($# == 0)) || [[ $# == 1 && $1 == --race ]] || die "Use backend [--race]." ;;
    frontend) (($# == 0)) || die "frontend takes no arguments." ;;
    e2e-dev|e2e-prod) ;;
    all) (($# <= 1)) || die "Use all [commit]." ;;
    *) die "Unknown QA step: $step" ;;
  esac
}

if [[ ${1:-} == __worker ]]; then
  shift
  [[ $(pwd -P) == "$worktree" && -e /proc/$$/fd/9 ]] || die "Use start to launch a QA worker."
  require_session
  set_environment
  record_step "$@"
  exit $?
fi

[[ $(pwd -P) == "$repo" ]] || die "Run tests/qa/run.sh from the repository root."
unset GIT_DIR GIT_WORK_TREE
case ${1:-} in
  -h|--help|'') usage; exit 0 ;;
  status|stop|cleanup)
    (($# == 1)) || die "$1 takes no arguments."
    if [[ ! -e "$qa" && ! -L "$qa" ]]; then
      if [[ $1 == cleanup ]]; then workspace_proof After; else printf '%s\n' 'No QA workspace.'; fi
      exit $?
    fi
    require_session
    "$1"
    exit $?
    ;;
esac

detached=false
if [[ $1 == start ]]; then
  detached=true
  shift
fi
step=${1:-}
[[ -n $step ]] || die "Use start <step> [args]."
shift
validate_step "$step" "$@"
if [[ $step == prepare || $step == all ]]; then open_session; else require_session; fi
lock_session
case $step in
  prepare) checkout_commit "$1"; rm -f -- "$qa/prepared" ;;
  all)
    if (($# == 1)); then checkout_commit "$1"
    elif [[ -d "$worktree" ]]; then checkout_commit "$(git -C "$worktree" rev-parse HEAD)"
    else checkout_commit HEAD
    fi
    rm -f -- "$qa/prepared"
    ;;
  *)
    require_worktree
    [[ -f "$qa/prepared" && $(<"$qa/prepared") == "$(git -C "$worktree" rev-parse HEAD)" ]] ||
      die "Run prepare <commit> successfully before $step."
    ;;
esac
[[ -z $(git -C "$worktree" status --porcelain --untracked-files=normal) ]] ||
  die "The QA worktree has local changes. Inspect it before running tests."
cd "$worktree" || exit 1
if $detached; then
  setsid bash "$script" __worker "$step" "$@" </dev/null > "$logs/$step-launch.log" 2>&1 &
  printf 'Started %s (launcher PID %s). Run tests/qa/run.sh status for progress.\n' "$step" "$!"
else
  set_environment
  record_step "$step" "$@"
fi
