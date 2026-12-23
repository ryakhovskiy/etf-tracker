#!/usr/bin/env bash
set -uo pipefail
umask 077
unset GIT_DIR GIT_WORK_TREE

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 1
script="$repo/tests/qa/run.sh"
git_dir=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir) || exit 1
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
tests/qa/run.sh backend [--race] [--up-only]
tests/qa/run.sh frontend
tests/qa/run.sh e2e-dev [Playwright args]
tests/qa/run.sh e2e-prod [Playwright args]
tests/qa/run.sh ci <commit>
tests/qa/run.sh all [commit]
tests/qa/run.sh start <step> [args]
tests/qa/run.sh status | stop | cleanup
USAGE
}

require_session() {
  private_dir "$qa" &&
    [[ -f "$qa/repo" && ! -L "$qa/repo" && $(<"$qa/repo") == "$repo" ]] ||
    die "$qa is not a QA workspace owned by this checkout."
}

private_dir() {
  [[ -d "$1" && ! -L "$1" && -O "$1" && $(stat -c '%a' -- "$1") == 700 ]]
}

check_state() {
  local directory link
  for directory in "$logs" "$qa/tmp" "$qa/go-cache" "$qa/go-mod" "$qa/npm-cache" "$qa/config"; do
    private_dir "$directory" || die "Expected a private QA directory at $directory."
    link=$(find "$directory" -type l -print -quit) || exit 1
    [[ -z $link ]] || die "Linked QA state is unsupported: $link"
  done
  link=$(find "$qa" -maxdepth 1 -type l -print -quit) || exit 1
  [[ -z $link ]] || die "Linked QA state is unsupported: $link"
  check_logs
}

check_logs() {
  local link
  private_dir "$logs" || die "Expected a private QA log directory at $logs."
  link=$(find "$logs" \( -type f -links +1 -o ! -type f ! -type d \) -print -quit) || exit 1
  [[ -z $link ]] || die "Unsupported QA log entry: $link"
}

open_session() {
  local directory
  if [[ ! -e "$qa" && ! -L "$qa" ]]; then
    mkdir -- "$qa" || exit 1
    printf '%s\n' "$repo" > "$qa/repo" || exit 1
    for directory in "$logs" "$qa/tmp" "$qa/go-cache" "$qa/go-mod" "$qa/npm-cache" "$qa/config"; do
      mkdir -- "$directory" || exit 1
    done
  fi
  require_session
}

lock_controls() {
  # Git's directory inode survives cleanup, so new sessions cannot race a removed lock.
  exec 8<"$git_dir" || exit 1
  flock -n 8 || die "Another QA lifecycle command is active."
}

lock_session() {
  local lock="$qa/lock"
  if [[ ! -e $lock && ! -L $lock ]]; then
    (set -o noclobber; : > "$lock") || exit 1
  fi
  [[ -f $lock && ! -L $lock && -O $lock && $(stat -c '%a:%h' -- "$lock") == 600:1 ]] ||
    die "Unsafe QA session lock: $lock"
  exec 9<>"$lock" || exit 1
  flock -n 9 || die "A QA step is already running. Use status or stop."
}

require_worktree() {
  [[ -d "$worktree" && ! -L "$worktree" && -f "$worktree/.git" &&
     $(git -C "$worktree" rev-parse --show-toplevel) == "$worktree" &&
     $(git -C "$worktree" rev-parse --path-format=absolute --git-common-dir) == "$git_dir" ]] ||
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
    git -C "$repo" -c core.hooksPath=/dev/null worktree add --detach "$worktree" "$commit" || exit 1
  fi
}

set_environment() {
  local name
  npm_cache_seed=${npm_config_cache:-${NPM_CONFIG_CACHE:-$HOME/.npm}}
  go_cache_seed=$(GOTOOLCHAIN=local go env GOMODCACHE) || exit 1
  for name in "${!PLAYWRIGHT_@}"; do unset "$name"; done
  unset NPM_CONFIG_CACHE NPM_CONFIG_USERCONFIG NPM_CONFIG_GLOBALCONFIG
  export CI=true MARKETDATA_MODE=mock NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_API_URL=''
  export GOPROXY=off GOSUMDB=off GOFLAGS=-mod=readonly GOTOOLCHAIN=local GOENV=off
  export GOPATH="$qa/go" GOMODCACHE="$qa/go-mod" GOCACHE="$qa/go-cache" TMPDIR="$qa/tmp"
  export XDG_CONFIG_HOME="$qa/config"
  export npm_config_cache="$qa/npm-cache" npm_config_userconfig="$qa/npmrc" npm_config_globalconfig="$qa/npm-globalrc"
  export npm_config_offline=true npm_config_logs_dir="$logs/npm"
  export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
  export NEXT_DISABLE_SWC_WASM=1 NEXT_IGNORE_INCORRECT_LOCKFILE=1
  unset API_PROXY_URL BUILD_ID NEXT_TEST_WASM NEXT_TEST_NATIVE_DIR __INTERNAL_CUSTOM_TURBOPACK_BINDINGS
}

write_state() {
  local target=$1 content=$2 temp
  temp=$(mktemp "$logs/.write.XXXXXX") || return 1
  printf '%s\n' "$content" > "$temp" && mv -fT -- "$temp" "$target"
}

seed_caches() {
  local link
  [[ ! -f "$qa/caches-seeded" ]] || return 0
  printf '%s\n' 'Seeding isolated caches from the installed offline caches'
  [[ -d "$npm_cache_seed/_cacache" && -d "$go_cache_seed/cache/download" ]] ||
    die "The local npm tarballs or Go module download cache are unavailable."
  mkdir -p "$GOMODCACHE/cache" || return 1
  cp -a --reflink=auto "$npm_cache_seed/_cacache" "$npm_config_cache/" &&
    cp -a --reflink=auto "$go_cache_seed/cache/download" "$GOMODCACHE/cache/" || return 1
  link=$(find "$npm_config_cache" "$GOMODCACHE" -type l -print -quit) || return 1
  [[ -z $link ]] || die "The copied build caches contain a link: $link"
  write_state "$qa/caches-seeded" yes
}

prepare() (
  cd "$worktree/frontend" || exit 1
  seed_caches || exit $?
  npm ci --offline --no-audit --fund=false --ignore-scripts || exit $?
  write_state "$qa/prepared" "$(git -C "$worktree" rev-parse HEAD)"
)

check_swc() (
  node --input-type=commonjs - <<'JS'
const libc = process.report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl';
const name = `@next/swc-${process.platform}-${process.arch}-${libc}`;
try {
  const binding = require(name);
  if (typeof binding.transformSync !== 'function') throw new Error('incomplete binding');
  if (require(`${name}/package.json`).version !== require('next/package.json').version) {
    throw new Error('version differs from Next.js');
  }
} catch (error) {
  console.error(`Offline QA requires the installed native binding ${name}: ${error.message}`);
  process.exitCode = 1;
}
JS
)

backend() (
  cd "$worktree/backend" || exit 1
  local arg race=false
  local -a test_args=()
  local -a rollback_tests=(
    TestMigrationDownAndUp
    TestForecastHorizonMigrationPreservesLegacySettings
    TestDedupePriceQuotesMigration
    TestPortfolioPositionMigration
    TestEulerpoolMigrationKeepsDataAndForeignKeys
    TestQuoteDedupeMigrationEachFieldAndNullDistinctionsQA
    TestQuoteDedupeMigrationFetchOrderPrecedesIDQA
  )
  for arg in "$@"; do
    case $arg in
      --race) race=true ;;
      --up-only)
        test_args=(-skip "^($(IFS='|'; printf '%s' "${rollback_tests[*]}"))$")
        ;;
    esac
  done
  go vet ./... && go test "${test_args[@]}" ./... || exit $?
  if $race; then
    CGO_ENABLED=1 go test -race "${test_args[@]}" ./...
  fi
)

backend_checks() (
  cd "$worktree/backend" || exit 1
  export GOLANGCI_LINT_CACHE="$qa/lint-cache"
  /home/kr/go/bin/golangci-lint version &&
    /home/kr/go/bin/golangci-lint run --timeout=10m ./... &&
    /home/kr/go/bin/gosec -version &&
    /home/kr/go/bin/gosec ./...
)

frontend() (
  cd "$worktree/frontend" || exit 1
  local cpu
  check_swc || exit $?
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
  check_swc || exit $?
  local arg
  local -a projects=(--project=mobile --project=desktop --project=mobile-narrow)
  for arg in "$@"; do
    if [[ $arg == --project=* ]]; then projects=(); break; fi
  done
  run_browser_server e2e-dev "$dev_port" "" "${projects[@]}" "$@"
)

signal_in_worktree() {
  local signal=$1 pid=$2 started=$3 cwd
  [[ $(process_start "$pid" 2>/dev/null) == "$started" ]] || return 0
  cwd=$(readlink -- "/proc/$pid/cwd") || return 0
  case $cwd in
    "$worktree"|"$worktree/"*)
      printf '%s PID %s in %s\n' "$signal" "$pid" "$cwd"
      kill "-$signal" "$pid" 2>/dev/null || true
      ;;
  esac
}

wait_for_http() {
  node --input-type=module - "$1" "$2" <<'JS'
const [port, build] = process.argv.slice(2);
const url = `http://127.0.0.1:${port}/${build ? 'sw.js' : ''}`;
for (let i = 0; i < 80; i++) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null);
  if (response?.ok && (!build || (await response.text()).includes(`const VERSION = ${JSON.stringify(build)};`))) {
    process.exit(0);
  }
  await new Promise(resolve => setTimeout(resolve, 250));
}
console.error(`Standalone server did not become ready at ${url}`);
process.exit(1);
JS
}

e2e_prod() (
  cd "$worktree/frontend" || exit 1
  check_swc || exit $?
  port_free "$prod_port" || exit $?
  local commit
  commit=$(git -C "$worktree" rev-parse HEAD) || exit 1
  BUILD_ID="$commit" npm run build || exit $?
  mkdir -p .next/standalone/.next/static .next/standalone/public || exit 1
  cp -a .next/static/. .next/standalone/.next/static/ &&
    cp -a public/. .next/standalone/public/ || exit $?
  run_browser_server e2e-prod "$prod_port" "$commit" "$@"
)

run_browser_server() (
  local step=$1 port=$2 commit=$3 server started listeners
  shift 3
  port_free "$port" || exit $?
  write_state "$logs/$step-server.log" "Starting Next.js on 127.0.0.1:$port" || exit 1
  (
    if [[ $step == e2e-dev ]]; then
      exec node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port "$port"
    else
      cd .next/standalone || exit 1
      exec env HOSTNAME=127.0.0.1 PORT="$port" node server.js
    fi
  ) >> "$logs/$step-server.log" 2>&1 &
  server=$!
  started=$(process_start "$server") || exit 1
  trap 'signal_in_worktree TERM "$server" "$started"; wait "$server" 2>/dev/null || true' EXIT
  write_state "$logs/$step-server.pid" "$server $started" || exit 1
  wait_for_http "$port" "$commit" || { tail -n 20 "$logs/$step-server.log"; exit 1; }
  [[ $(process_start "$server" 2>/dev/null) == "$started" ]] || die "The Next.js server exited."
  if [[ $step == e2e-prod ]]; then
    listeners=$(ss -H -ltnp "sport = :$port") || exit 1
    grep -Fq "pid=$server," <<< "$listeners" || die "Standalone PID $server does not own port $port."
  fi
  PLAYWRIGHT_BASE_URL="http://127.0.0.1:$port" PLAYWRIGHT_EXPECTED_BUILD_ID="$commit" \
    run_playwright "$step" "$@"
)

run_playwright() {
  local step=$1 folder
  shift
  for folder in test-results playwright-report "test-results/$step" "playwright-report/$step"; do
    [[ ! -L $folder ]] || die "Linked Playwright output is unsupported: $folder"
    if [[ -d $folder && -n $(find "$folder" -type l -print -quit) ]]; then
      die "Linked files are unsupported in Playwright output: $folder"
    fi
  done
  PLAYWRIGHT_HTML_OUTPUT_DIR="$PWD/playwright-report/$step" \
    npm run test:e2e -- --output "$PWD/test-results/$step" "$@"
}

perform_step() {
  local step=$1
  shift
  case $step in
    prepare|browser-prepare) prepare ;;
    backend) backend "$@" ;;
    backend-checks) backend_checks ;;
    frontend) frontend ;;
    build) (cd "$worktree/frontend" && check_swc && npm run build) ;;
    e2e-dev) e2e_dev "$@" ;;
    e2e-prod) e2e_prod "$@" ;;
    ci)
      record_step prepare &&
        record_step backend --race --up-only &&
        record_step backend-checks &&
        record_step frontend &&
        record_step build &&
        record_step browser-prepare &&
        record_step e2e-dev &&
        record_step e2e-prod --project=pwa-360 --project=pwa-375 --project=pwa-1280
      ;;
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
  [[ -n ${fields[19]:-} && ( ${fields[0]:-} != Z || ${2:-} == include-zombies ) ]] || return 1
  printf '%s\n' "${fields[19]}"
}

live_pid() {
  local pid started session
  [[ -f $1 && ! -L $1 ]] &&
    read -r pid started session < "$1" &&
    [[ $pid =~ ^[0-9]+$ && $started =~ ^[0-9]+$ &&
       $(process_start "$pid" 2>/dev/null) == "$started" ]] || return 1
  printf '%s\n' "$pid"
}

register_worker() {
  local pid=$BASHPID started session
  started=$(process_start "$pid") || return 1
  session=$(ps -p "$pid" -o sid=) || return 1
  write_state "$logs/active.pid" "$pid $started ${session//[[:space:]]/}"
}

record_step() {
  local step=$1 result started pid=$BASHPID
  shift
  started=$(process_start "$pid") || return 1
  rm -f -- "$logs/$step.exit" || return 1
  write_state "$logs/$step.log" "Running $step at $(git -C "$worktree" rev-parse --short HEAD)" &&
    write_state "$logs/$step.pid" "$pid $started" || return 1
  perform_step "$step" "$@" >> "$logs/$step.log" 2>&1
  result=$?
  write_state "$logs/$step.exit" "$result" || return 1
  printf '%s finished with exit %s. Log: %s\n' "$step" "$result" "$logs/$step.log"
  return "$result"
}

start_step() {
  local step=$1 launcher attempt
  rm -f -- "$logs/active.pid" "$logs/$step.pid" "$logs/$step.exit" "$logs/$step.log" || return 1
  write_state "$logs/$step-launch.log" "Launching $step" || return 1
  setsid bash "$script" __worker "$@" 8<&- </dev/null >> "$logs/$step-launch.log" 2>&1 &
  launcher=$!
  for ((attempt=0; attempt<50; attempt++)); do
    if live_pid "$logs/$step.pid" >/dev/null || [[ -f "$logs/$step.exit" ]]; then
      printf 'Started %s (launcher PID %s). Run tests/qa/run.sh status for progress.\n' "$step" "$launcher"
      return 0
    fi
    if ! kill -0 "$launcher" 2>/dev/null; then break; fi
    sleep 0.1
  done
  tail -n 10 "$logs/$step-launch.log"
  die "The detached $step step did not register. Check status and run cleanup."
}

status() {
  local step pid state
  check_logs
  for step in prepare backend backend-checks frontend build browser-prepare e2e-dev e2e-prod ci all; do
    if [[ -f "$logs/$step.exit" ]]; then
      state="exit $(<"$logs/$step.exit")"
    elif pid=$(live_pid "$logs/$step.pid"); then
      state="running (PID $pid)"
    elif [[ -f "$logs/$step.pid" ]]; then
      state="interrupted"
    elif [[ -f "$logs/$step-launch.log" ]]; then
      state="launch attempted without a registered step"
    else
      state="not started"
    fi
    printf '%s  %s\n' "$step" "$state"
    if [[ -f "$logs/$step.log" ]]; then
      tail -n 6 "$logs/$step.log"
    elif [[ -f "$logs/$step-launch.log" ]]; then
      tail -n 6 "$logs/$step-launch.log"
    fi
  done
  for step in e2e-dev e2e-prod; do
    if [[ -f "$logs/$step-server.log" ]]; then
      printf '%s server log\n' "$step"
      tail -n 6 "$logs/$step-server.log"
    fi
  done
}

worktree_processes() {
  find /proc -maxdepth 2 -type l -name cwd \
    \( -lname "$worktree" -o -lname "$worktree/*" \) -printf '%h\n' 2>/dev/null |
    sed 's@^/proc/@@'
}

job_processes() {
  local active dev_server prod_server session
  active=$(live_pid "$logs/active.pid") || active=
  dev_server=$(live_pid "$logs/e2e-dev-server.pid") || dev_server=
  prod_server=$(live_pid "$logs/e2e-prod-server.pid") || prod_server=
  session=$(job_session) || session=
  [[ -n $active || -n $dev_server || -n $prod_server || -n $session ]] || return 0
  ps -eo pid=,ppid=,sid= | awk -v roots="$active $dev_server $prod_server" -v session="$session" '
    {
      parent[$1] = $2
      if (session && $3 == session) owned[$1] = 1
    }
    END {
      count = split(roots, ids, / +/)
      for (i = 1; i <= count; i++) if (ids[i]) owned[ids[i]] = 1
      for (pid in parent) {
        ancestor = pid
        while ((ancestor in parent) && parent[ancestor] && !(ancestor in owned)) ancestor = parent[ancestor]
        if (ancestor in owned) print pid
      }
    }'
}

job_session() {
  local pid started session current
  [[ -f "$logs/active.pid" ]] &&
    read -r pid started session < "$logs/active.pid" &&
    [[ $pid =~ ^[0-9]+$ && $started =~ ^[0-9]+$ && $pid == "$session" ]] || return 1
  # With setsid the leader PID identifies the session even after reparenting.
  # Reject a reused leader PID before selecting any remaining session members.
  current=$(process_start "$pid" include-zombies 2>/dev/null) || current=
  [[ -z $current || $current == "$started" ]] || return 1
  printf '%s\n' "$session"
}

stop() {
  local pid attempt started active
  local -a worktree_pids
  local -A owned=()
  check_logs
  mapfile -t worktree_pids < <(worktree_processes)
  printf 'Worktree processes before stop: %s\n' "${worktree_pids[*]:-none}"
  while read -r pid; do
    started=$(process_start "$pid" 2>/dev/null) || continue
    owned[$pid]=$started
  done < <(job_processes)
  active=$(live_pid "$logs/active.pid") || active=
  if [[ -n $active && -n ${owned[$active]:-} ]]; then
    signal_in_worktree TERM "$active" "${owned[$active]}"
    for ((attempt=0; attempt<10; attempt++)); do
      [[ $(process_start "$active" 2>/dev/null) == "${owned[$active]}" ]] || break
      sleep 0.1
    done
    if [[ $(process_start "$active" 2>/dev/null) != "${owned[$active]}" ]]; then
      printf '%s\n' 'QA worker exited. Checking its recorded servers and session.'
    fi
  fi
  while read -r pid; do
    started=$(process_start "$pid" 2>/dev/null) || continue
    owned[$pid]=$started
  done < <(job_processes)
  for pid in "${!owned[@]}"; do
    [[ $pid == "$active" ]] || signal_in_worktree TERM "$pid" "${owned[$pid]}"
  done
  for ((attempt=0; attempt<25; attempt++)); do
    for pid in "${!owned[@]}"; do
      [[ $(process_start "$pid" 2>/dev/null) == "${owned[$pid]}" ]] || unset 'owned[$pid]'
    done
    ((${#owned[@]} > 0)) || break
    sleep 0.2
  done
  for pid in "${!owned[@]}"; do signal_in_worktree KILL "$pid" "${owned[$pid]}"; done
  if ((${#owned[@]} > 0)); then sleep 0.2; fi
  mapfile -t worktree_pids < <(worktree_processes)
  printf 'Worktree processes after stop: %s\n' "${worktree_pids[*]:-none}"
  ((${#worktree_pids[@]} == 0))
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
  if [[ $label == After ]]; then
    [[ ! -e "$qa" && ! -L "$qa" ]] && ! grep -Fqx "worktree $worktree" <<< "$registrations"
  fi
}

cleanup() {
  local registrations
  workspace_proof Before || exit $?
  if [[ -d "$logs" ]]; then stop || die "Processes are still using the QA worktree."; fi
  lock_session
  registrations=$(git -C "$repo" worktree list --porcelain) || exit 1
  if grep -Fqx "worktree $worktree" <<< "$registrations"; then
    if [[ -e "$worktree" || -L "$worktree" ]]; then
      require_worktree
    else
      mkdir -- "$worktree" || exit 1
    fi
    git -C "$repo" worktree remove --force "$worktree" || exit $?
  elif [[ -e "$worktree" || -L "$worktree" ]]; then
    die "Refusing to remove an unregistered worktree at $worktree."
  fi
  if [[ -e "$qa/go-mod" || -L "$qa/go-mod" ]]; then
    private_dir "$qa/go-mod" || die "Unexpected Go module cache at $qa/go-mod."
    # Go extracts modules into read-only directories by default.
    chmod -R u+w -- "$qa/go-mod" || exit $?
  fi
  rm -r -- "$qa" || exit $?
  workspace_proof After
}

validate_playwright() {
  local step=$1 option value
  shift
  playwright_args=()
  while (($#)); do
    option=${1%%=*}
    case $option in
      --project|--grep|--grep-invert)
        if [[ $1 == *=* ]]; then
          value=${1#*=}
        else
          shift
          value=${1:-}
        fi
        [[ -n $value ]] || die "$option needs a value."
        if [[ $option == --project ]]; then
          case $value in
            mobile|desktop|mobile-narrow) ;;
            pwa-360|pwa-375|pwa-1280) [[ $step == e2e-prod ]] || die "PWA projects require e2e-prod." ;;
            *) die "Unknown Playwright project: $value" ;;
          esac
        fi
        playwright_args+=("$option=$value")
        ;;
      --list)
        [[ $1 == --list ]] || die "Use --list without a value."
        playwright_args+=("$1")
        ;;
      --repeat-each)
        [[ $1 =~ ^--repeat-each=[1-9][0-9]*$ ]] || die "Use --repeat-each=N with a positive integer."
        playwright_args+=("$1")
        ;;
      e2e/*.spec.mjs)
        [[ $1 =~ ^e2e/[a-zA-Z0-9._/-]+\.spec\.mjs$ && $1 != *..* ]] ||
          die "Use a spec path under frontend/e2e."
        playwright_args+=("$1")
        ;;
      *) die "Unsupported Playwright argument: $1" ;;
    esac
    shift
  done
}

validate_step() {
  local step=$1 arg
  shift
  case $step in
    prepare|ci) (($# == 1)) || die "Usage: tests/qa/run.sh $step <commit>" ;;
    backend)
      for arg in "$@"; do
        [[ $arg == --race || $arg == --up-only ]] || die "Use backend [--race] [--up-only]."
      done
      ;;
    frontend) (($# == 0)) || die "frontend takes no arguments." ;;
    e2e-dev|e2e-prod) validate_playwright "$step" "$@" ;;
    all) (($# <= 1)) || die "Use all [commit]." ;;
    *) die "Unknown QA step: $step" ;;
  esac
}

if [[ ${1:-} == __worker ]]; then
  shift
  [[ $(pwd -P) == "$worktree" && $(readlink "/proc/$$/fd/9") == "$qa/lock" ]] &&
    grep -Eq '^lock:.*FLOCK.*WRITE' "/proc/$$/fdinfo/9" || die "Use start to launch a QA worker."
  require_session
  validate_step "$@"
  if [[ $1 == e2e-* ]]; then set -- "$1" "${playwright_args[@]}"; fi
  set_environment
  register_worker || exit 1
  record_step "$@"
  exit $?
fi

[[ $(pwd -P) == "$repo" ]] || die "Run tests/qa/run.sh from the repository root."
case ${1:-} in
  -h|--help|'') usage; exit 0 ;;
  status|stop|cleanup)
    (($# == 1)) || die "$1 takes no arguments."
    if [[ $1 != status ]]; then lock_controls; fi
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
if [[ $step == e2e-* ]]; then set -- "${playwright_args[@]}"; fi
lock_controls
if [[ $step == prepare || $step == ci || $step == all ]]; then open_session; else require_session; fi
lock_session
check_state
case $step in
  prepare|ci) checkout_commit "$1"; rm -f -- "$qa/prepared" ;;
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
worktree_status=$(git -C "$worktree" status --porcelain --untracked-files=normal) || exit 1
[[ -z $worktree_status ]] ||
  die "The QA worktree has local changes. Inspect it before running tests."
cd "$worktree" || exit 1
if $detached; then
  start_step "$step" "$@"
else
  set_environment
  register_worker || exit 1
  exec 8<&-
  record_step "$step" "$@"
fi
