#!/usr/bin/env bash
# The hand checks before C2 (the native release of `ay`), scripted for one
# package manager on one machine. .github/workflows/hand-checks.yml runs it on
# Linux arm64, macOS (arm64 and x64) and Windows (x64 and arm64), once per
# manager.
#
#   MANAGER=bun|npm|pnpm BETA_N=<version> BETA_NEXT=<version> bash checks.sh
#
# BETA_N and BETA_NEXT are two published native betas of agent-yes, N and
# N+1. Every check prints one line `PASS Hn <manager> <os>[: note]`,
# `FAIL Hn <manager> <os>: reason` or `SKIP Hn <manager> <os>: reason`; the
# script exits 1 when a check failed.
#
# Every install goes to a directory of its own below $HC_WORK (default:
# $RUNNER_TEMP/hc, else a new temporary directory), with its own HOME (on
# Windows USERPROFILE, APPDATA, LOCALAPPDATA too), BUN_INSTALL, npm prefix and
# cache, and PNPM_HOME. Every agent start runs the stand-in `claude` of
# standin/standin.mjs, which is first on PATH; no real agent CLI runs. On
# Linux and macOS agent starts get a terminal (tests/front-door/pty-run.py);
# on Windows every command goes through cmd.exe, as a user types it there.
#
# The checks (SPEC section 11 of the front-door plan):
#   H1  `ay --version` is the native line with this manager's label
#   H2  twice, in an empty directory, `ay claude` under RUSTIFY_HANDBACK_TRACE
#   H3  `ay ls`, `ay --help` as the JavaScript prints them; `ay claude` with a .env
#   H5  the update from N to N+1 by the real updater while a session runs
#   H7  bun and npm: without the platform package, then with it again
#   H8  Windows, bun: RUSTIFY_CACHE_DIR on another drive than BUN_INSTALL
#   H9  Windows, npm: the .cmd's re-launch after an update (Ctrl+C: not scripted)
#   H4  not run: see the SKIP line
set -uo pipefail

MANAGER=${MANAGER:?MANAGER=bun|npm|pnpm}
N=${BETA_N:?}
N1=${BETA_NEXT:?}
case $MANAGER in bun | npm | pnpm) ;; *) echo "bad MANAGER" >&2; exit 2 ;; esac
semver='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
[[ $N =~ $semver && $N1 =~ $semver ]] || { echo "BETA_N and BETA_NEXT must be versions" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
WIN=0
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) WIN=1 ;; esac
if [ $WIN = 1 ]; then
  # Arguments go to Windows programs as written; paths are given in
  # Windows form where a Windows program reads them (wp).
  export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
fi
wp() { if [ $WIN = 1 ]; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }
OS=${HC_OS:-$(uname -s)-$(uname -m)}
KEY=$(node -p 'process.platform + "-" + process.arch')
case $KEY in linux-x64 | linux-arm64 | darwin-x64 | darwin-arm64 | win32-x64) HAS_BUILD=1 ;; *) HAS_BUILD=0 ;; esac
LABEL=$MANAGER

WORK=${HC_WORK:-${RUNNER_TEMP:-$(mktemp -d)}/hc}
[ $WIN = 1 ] && WORK=$(cygpath -u "$WORK")
rm -rf "$WORK"
mkdir -p "$WORK/bin"
RUN=$(wp "$HERE/run.mjs")
TOOLS=$(wp "$HERE/tools.mjs")

# The stand-in `claude`.
STANDIN=$(wp "$HERE/standin/standin.mjs")
printf '#!/bin/sh\nexec node "%s" "$@"\n' "$STANDIN" >"$WORK/bin/claude"
chmod +x "$WORK/bin/claude"
if [ $WIN = 1 ]; then
  # On Windows an executable, as claude's own installer gives one: bun
  # compiles the stand-in into claude.exe. A claude.cmd only where that fails.
  if ! bun build --compile "$STANDIN" --outfile "$(wp "$WORK/bin/claude.exe")" >"$WORK/standin-build.out" 2>&1; then
    cat "$WORK/standin-build.out"
    printf '@node "%s" %%*\r\n' "$STANDIN" >"$WORK/bin/claude.cmd"
  fi
fi

# Nothing of the runner's environment that steers bun (table T8), the front
# door or the updater.
# (macOS has bash 3.2: no ${v^^}.)
for v in $(compgen -e); do
  u=$(printf '%s' "$v" | tr '[:lower:]' '[:upper:]')
  case $u in
    BUN_INSTALL | NODE_ENV) ;;
    BUN_* | NODE_* | MIMALLOC_* | ICU_* | AGENT_YES_* | RUSTIFY_* | VERBOSE | DEBUG | DIAGNOSTICS | XDG_* | FORCE_COLOR | NO_COLOR) unset "$v" ;;
  esac
done
# A user's terminal says what it is; the runner's job environment does not.
export TERM=xterm-256color
unset BUN_INSTALL
BASE_PATH=$PATH

FAILS=0
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}
report() { # PASS|FAIL|SKIP|NOTE Hn text
  local verdict=$1 check=$2
  shift 2
  local text="$verdict $check $MANAGER $OS${*:+: $*}"
  echo
  echo "$text"
  [ "$verdict" = FAIL ] && FAILS=$((FAILS + 1))
  echo "| $verdict | $check | $MANAGER | $OS | ${*//|/\\|} |" >>"$SUMMARY"
  [ -n "${GITHUB_ACTIONS:-}" ] && [ "$verdict" = FAIL ] && echo "::error title=$check $MANAGER $OS::$*"
  return 0
}
section() { echo; echo "::group::$*" 2>/dev/null || true; }
endsection() { echo "::endgroup::"; }

# A new install place and home for one check: sets W and the environment.
fresh() {
  W="$WORK/$1"
  rm -rf "$W"
  mkdir -p "$W/home" "$W/bun" "$W/npm" "$W/npm-cache" "$W/pnpm" "$W/d"
  export HOME
  HOME=$(wp "$W/home")
  if [ $WIN = 1 ]; then
    mkdir -p "$W/home/AppData/Roaming" "$W/home/AppData/Local"
    export USERPROFILE="$HOME" APPDATA="$HOME\\AppData\\Roaming" LOCALAPPDATA="$HOME\\AppData\\Local"
  fi
  export BUN_INSTALL npm_config_prefix npm_config_cache PNPM_HOME
  BUN_INSTALL=$(wp "$W/bun")
  npm_config_prefix=$(wp "$W/npm")
  npm_config_cache=$(wp "$W/npm-cache")
  PNPM_HOME=$(wp "$W/pnpm")
  local npmbin="$W/npm/bin"
  [ $WIN = 1 ] && npmbin="$W/npm"
  local mine
  case $MANAGER in
    bun) mine="$W/bun/bin" ;;
    npm) mine="$npmbin" ;;
    pnpm) mine="$W/pnpm/bin:$W/pnpm" ;;
  esac
  export PATH="$mine:$WORK/bin:$BASE_PATH"
  unset AGENT_YES_NO_UPDATE RUSTIFY_HANDBACK_TRACE RUSTIFY_CACHE_DIR
}

# install <manager args...>: the manager's global install, output in $W/install.out.
install() {
  local rc
  case $MANAGER in
    bun) bun add -g "$@" ;;
    npm) npm install -g "$@" ;;
    pnpm) pnpm add -g "$@" ;;
  esac >"$W/install.out" 2>&1
  rc=$?
  tail -n 15 "$W/install.out"
  return $rc
}

pkgroot() { node "$TOOLS" root "$MANAGER"; }
platdirs() { node "$TOOLS" platdirs "$1"; }

# ay_run <name> <dir> <timeout> [--pty] -- <command line>: runs it in <dir>,
# output in $W/<name>.out, exit code in RC.
ay_run() {
  local name=$1 dir=$2 timeout=$3
  shift 3
  local pty=""
  if [ "$1" = --pty ]; then
    [ $WIN = 0 ] && pty=--pty
    shift
  fi
  [ "$1" = -- ] && shift
  echo "--- [$name] in $(basename "$dir"): $*"
  # Only a command of this check's own install is ever run.
  local first=${1%% *} found
  found=$(command -v "$first" 2>/dev/null)
  case $found in
    "$W"/* | "$WORK"/bin/*) ;;
    *)
      echo "--- [$name] refused: '$first' is not a command of this check's install (${found:-not found})"
      printf 'refused: %s not installed here\n' "$first" >"$W/$name.out"
      RC=127
      return
      ;;
  esac
  (cd "$dir" && node "$RUN" --out "$(wp "$W/$name.out")" --timeout "$timeout" $pty -- "$@")
  RC=$?
  echo "--- [$name] exit $RC"
}
out() { cat "$W/$1.out"; }
traces() { grep -o 'agent-yes: hand-back: [a-z0-9-]*' "$W/$1.out" | sed 's/agent-yes: hand-back: //' | tr '\n' ' ' | sed 's/ $//'; }
# Lines that are the version line of version $2 and kind $3 (native|js|any).
version_line() {
  local v=${2//./\\.} re
  case $3 in
    native) re="^agent-yes v$v \\($LABEL\\) rust \\(release\\)\$" ;;
    js) re="^agent-yes v$v \\($LABEL\\) ts; agents run in " ;;
    any) re="^agent-yes v$v \\($LABEL\\) (rust \\(release\\)\$|ts; agents run in )" ;;
  esac
  grep -E "$re" "$W/$1.out" | head -n 1
}
starts() { if [ -f "$1/standin.log" ]; then wc -l <"$1/standin.log" | tr -d ' '; else echo 0; fi; }
newdir() { mkdir -p "$W/d/$1" && printf '%s\n' "$W/d/$1"; }

echo "hand checks: manager $MANAGER on $OS ($KEY), N=$N, N+1=$N1, build for this platform: $HAS_BUILD"
echo "bun $(bun --version 2>/dev/null), node $(node --version), npm $(npm --version 2>/dev/null)$( [ $MANAGER = pnpm ] && echo ", pnpm $(pnpm --version 2>/dev/null)")"
{
  echo "### hand checks: $MANAGER on $OS"
  echo
  echo "| verdict | check | manager | os | note |"
  echo "| --- | --- | --- | --- | --- |"
} >>"$SUMMARY"

# ---------------------------------------------------------------- H1 to H3
section "H1-H3: install agent-yes@$N"
fresh main
install "agent-yes@$N"
INSTALL_RC=$?
ROOT=$(pkgroot)
PLAT=$(platdirs "$ROOT")
echo "package: $(node "$TOOLS" version "$ROOT"), platform package: ${PLAT:-none}"
EXPECT=js
[ -n "$PLAT" ] && EXPECT=native
endsection

section H1
export AGENT_YES_NO_UPDATE=1
D=$(newdir h1)
RUSTIFY_HANDBACK_TRACE=1 ay_run h1-1 "$D" 120 -- ay --version
RC1=$RC
RUSTIFY_HANDBACK_TRACE=1 ay_run h1-2 "$D" 120 -- ay --version
RC2=$RC
L1=$(version_line h1-1 "$N" "$EXPECT")
L2=$(version_line h1-2 "$N" "$EXPECT")
NOTE=""
if [ $WIN = 1 ]; then
  EXES=$(node "$TOOLS" exes "$ROOT/rustify")
  [ -n "$EXES" ] && NOTE="a .exe inside the package: $EXES"
fi
if [ $INSTALL_RC != 0 ]; then
  report FAIL H1 "the install of agent-yes@$N failed (exit $INSTALL_RC)"
elif [ $HAS_BUILD = 1 ] && [ -z "$PLAT" ]; then
  report FAIL H1 "the platform package agent-yes-$KEY was not installed"
elif [ -n "$NOTE" ]; then
  report FAIL H1 "$NOTE"
elif [ $RC2 != 0 ] || [ -z "$L2" ]; then
  report FAIL H1 "2nd run (exit $RC2) printed no $EXPECT line for $N with label $LABEL: $(head -c 300 "$W/h1-2.out" | tr '\n' '|')"
elif [ $RC1 = 0 ] && [ -n "$L1" ]; then
  report PASS H1 "\`$L2\` on both runs$( [ $EXPECT = js ] && echo " (no platform package for $KEY: the JavaScript line is expected)")"
elif [ $MANAGER = pnpm ] && [ -n "$(version_line h1-1 "$N" js)" ]; then
  report PASS H1 "\`$L2\` from the 2nd run on; the 1st run handed back ($(traces h1-1)) and printed the JavaScript line: the known pnpm first run (SPEC 2.3)"
else
  report FAIL H1 "1st run (exit $RC1): $(head -c 300 "$W/h1-1.out" | tr '\n' '|')"
fi
endsection

section H2
DA=$(newdir h2a)
DB=$(newdir h2b)
RUSTIFY_HANDBACK_TRACE=1 ay_run h2-1 "$DA" 180 --pty -- ay claude
RCA=$RC
RUSTIFY_HANDBACK_TRACE=1 ay_run h2-2 "$DB" 180 --pty -- ay claude
RCB=$RC
TA=$(traces h2-1)
TB=$(traces h2-2)
SA=$(starts "$DA")
SB=$(starts "$DB")
WHY=""
[ "$RCA" != 0 ] && WHY+="1st exit $RCA; "
[ "$RCB" != 0 ] && WHY+="2nd exit $RCB; "
[ "$SA" != 1 ] && WHY+="1st started the stand-in $SA times; "
[ "$SB" != 1 ] && WHY+="2nd started the stand-in $SB times; "
if [ $EXPECT = js ]; then
  [ -n "$TA$TB" ] && WHY+="hand-back lines without a binary: [$TA] [$TB]; "
  [ -z "$WHY" ] && report PASS H2 "no platform package for $KEY: both starts ran the JavaScript, no hand-back line, the agent started each time"
elif [ $WIN = 1 ]; then
  [ "$TA" != windows ] && WHY+="1st: hand-back [$TA], not [windows]; "
  [ "$TB" != windows ] && WHY+="2nd: hand-back [$TB], not [windows]; "
  [ -z "$WHY" ] && report PASS H2 "both: \`agent-yes: hand-back: windows\`, the agent started each time"
else
  case $TA in home-dir-missing | migration-due) ;; *) WHY+="1st: hand-back [$TA], not home-dir-missing or migration-due; " ;; esac
  # macOS: the beta's banner table (BANNER_MEASURED in rs/src/front_door.rs,
  # SPEC 10.7) has a cell for Linux only, so rule SB1 hands every macOS agent
  # start back with banner-stdout. That is the specified fallback while
  # darwin is unmeasured; it is reported, not failed.
  MACBANNER=""
  if [ "$(uname -s)" = Darwin ] && [ "$TB" = banner-stdout ]; then
    MACBANNER="; the 2nd start is not native on macOS: \`banner-stdout\` (BANNER_MEASURED has no darwin cell, SPEC 10.7), so H2's no-hand-back holds only once darwin is measured"
    TB=""
  fi
  if [ -n "$TB" ]; then
    WHY+="2nd: hand-back [$TB], expected none"
    case $TB in
      banner-stdout) WHY+=" (rule SB1: the beta's banner table, BANNER_MEASURED in rs/src/front_door.rs, has no cell for this system, so no agent start is native here)" ;;
      banner-colour) WHY+=" (FORCE_COLOR or NO_COLOR set, or TERM unset or dumb)" ;;
    esac
    WHY+="; "
  fi
  [ -z "$WHY" ] && [ -n "$MACBANNER" ] && report PASS H2 "1st \`agent-yes: hand-back: $TA\`$MACBANNER"
  [ -z "$WHY" ] && [ -z "$MACBANNER" ] && report PASS H2 "1st \`agent-yes: hand-back: $TA\`, 2nd no hand-back line (stand-in parents: $(sed -n 's/.*"parentComm":"\([^"]*\)".*/\1/p' "$DA/standin.log" "$DB/standin.log" | tr '\n' ' '))"
fi
[ -n "$WHY" ] && report FAIL H2 "$WHY"
endsection

section H3
D=$(newdir h3)
RUSTIFY_HANDBACK_TRACE=1 ay_run h3-ls "$D" 120 -- ay ls
RCL=$RC
ay_run h3-ls-js "$D" 120 -- agent-yes ls
RCLJ=$RC
RUSTIFY_HANDBACK_TRACE=1 ay_run h3-help "$D" 120 -- ay --help
RCH=$RC
ay_run h3-help-js "$D" 120 -- agent-yes --help
RCHJ=$RC
DE=$(newdir h3env)
printf 'HAND_CHECK_DUMMY=1\n' >"$DE/.env"
RUSTIFY_HANDBACK_TRACE=1 ay_run h3-env "$DE" 180 --pty -- ay claude
RCE=$RC
strip() { grep -v -e '^agent-yes: hand-back:' -e '^rustify: ' "$W/$1.out"; }
WHY=""
NOTES=""
if [ $EXPECT = native ]; then
  [ "$(traces h3-ls)" != subcommand ] && WHY+="ay ls: hand-back [$(traces h3-ls)], not [subcommand]; "
  [ "$(traces h3-help)" != help ] && WHY+="ay --help: hand-back [$(traces h3-help)], not [help]; "
  ENVWANT=env-files
  [ $WIN = 1 ] && ENVWANT=windows # rule S1 stands before S5
  [ "$(traces h3-env)" != $ENVWANT ] && WHY+="ay claude with .env: hand-back [$(traces h3-env)], not [$ENVWANT]; "
fi
[ "$RCL" != "$RCLJ" ] && WHY+="ay ls exit $RCL, agent-yes ls exit $RCLJ; "
diff <(strip h3-ls) <(strip h3-ls-js) >/dev/null || WHY+="ay ls differs from agent-yes ls: $(diff <(strip h3-ls) <(strip h3-ls-js) | head -c 300 | tr '\n' '|'); "
[ "$RCH" != "$RCHJ" ] && WHY+="ay --help exit $RCH, agent-yes --help exit $RCHJ; "
diff <(strip h3-help) <(strip h3-help-js) >/dev/null || WHY+="ay --help differs from agent-yes --help: $(diff <(strip h3-help) <(strip h3-help-js) | head -c 300 | tr '\n' '|'); "
[ "$(wc -l <"$W/h3-help.out")" -lt 20 ] && WHY+="ay --help printed $(wc -l <"$W/h3-help.out") lines; "
[ "$RCE" != 0 ] && WHY+="ay claude with .env exit $RCE; "
[ "$(starts "$DE")" != 1 ] && WHY+="ay claude with .env started the stand-in $(starts "$DE") times; "
grep -q '"dummy":"1"' "$DE/standin.log" 2>/dev/null || NOTES+=" (the agent did not get HAND_CHECK_DUMMY from .env)"
if [ -z "$WHY" ]; then
  report PASS H3 "ay ls (\`$(strip h3-ls | head -n 1)\`, exit $RCL) and ay --help ($(strip h3-help | wc -l | tr -d ' ') lines) as agent-yes prints them; hand-backs [$(traces h3-ls)] [$(traces h3-help)] [$(traces h3-env)]$NOTES"
else
  report FAIL H3 "$WHY$NOTES"
fi
unset AGENT_YES_NO_UPDATE
endsection

# ---------------------------------------------------------------- no build
# Where the platform has no build, why an agent start fails, if it does.
if [ $HAS_BUILD = 0 ] && [ $WIN = 1 ]; then
  section "no build for $KEY: what an agent start meets"
  D=$(newdir diag)
  ay_run diag-standin "$D" 60 -- claude --version
  DIRECT=no
  [ "$(starts "$D")" -ge 1 ] && DIRECT=yes
  DLL=$(node "$TOOLS" find-exe "$ROOT\\.." rust_pty.dll | head -n 1)
  DLLARCH=$( [ -n "$DLL" ] && node "$TOOLS" pe-arch "$DLL" || echo "not found")
  SARCH=$(node "$TOOLS" pe-arch "$(wp "$WORK/bin/claude.exe")")
  BUNARCH=$(bun -p process.arch 2>/dev/null)
  LATEST=$(npm view agent-yes@latest version)
  fresh diag-latest
  install "agent-yes@$LATEST" >/dev/null
  D=$(newdir diag)
  AGENT_YES_NO_UPDATE=1 ay_run diag-latest "$D" 120 -- ay claude
  BASE="exit $RC, $(starts "$D") agent start(s)$(grep -q 'PTY spawn failed' "$W/diag-latest.out" && echo ", 'PTY spawn failed'")"
  report NOTE "no build" "$KEY: the stand-in claude.exe ($SARCH) starts when run directly: $DIRECT; bun is $BUNARCH; bun-pty's rust_pty.dll is $DLLARCH; ay claude of today's agent-yes@$LATEST here: $BASE"
  endsection
fi

# ---------------------------------------------------------------- H5
# h5 <name> [clear-bun-cache]
h5() {
  local name=$1 clear=${2:-}
  local check="H5${clear:+ (bun cache cleared)}"
  section "$check: $N -> $N1"
  fresh "$name"
  if ! install "agent-yes@$N"; then
    report FAIL "$check" "the install of agent-yes@$N failed"
    endsection
    return
  fi
  local root
  root=$(pkgroot)
  # The cache names N: neither the warm-up nor session 1 updates (to latest).
  node "$TOOLS" cache "$HOME" "$N"
  ay_run h5-v0 "$W/d" 120 -- ay --version
  local DW S1 S2
  DW=$(newdir warm)
  ay_run h5-warm "$DW" 180 --pty -- ay claude
  S1=$(newdir s1)
  S2=$(newdir s2)
  : >"$S1/hold"
  echo "--- [h5-s1] session 1 starts in the background"
  (cd "$S1" && RUSTIFY_HANDBACK_TRACE=1 exec node "$RUN" --out "$(wp "$W/h5-s1.out")" --timeout 900 $( [ $WIN = 0 ] && echo --pty) -- "ay claude") >/dev/null 2>&1 &
  local s1pid=$! i
  for i in $(seq 1 120); do
    [ "$(starts "$S1")" -ge 1 ] && break
    sleep 1
  done
  if [ "$(starts "$S1")" -lt 1 ]; then
    report FAIL "$check" "session 1 did not start its agent within 120 s: $(head -c 300 "$W/h5-s1.out" | tr '\n' '|')"
    : >"$S1/release"
    wait $s1pid
    endsection
    return
  fi
  echo "session 1 runs (its agent started)"
  node "$TOOLS" cache "$HOME" "$N1"
  if [ -n "$clear" ]; then
    rm -rf "$W/bun/install/cache"
    echo "bun's cache cleared"
  fi
  local t0 t1
  t0=$(date +%s)
  RUSTIFY_HANDBACK_TRACE=1 ay_run h5-s2 "$S2" 600 --pty -- ay claude
  local rc2=$RC
  t1=$(date +%s)
  local alive=no
  kill -0 $s1pid 2>/dev/null && alive=yes
  : >"$S1/release"
  local rc1=timeout
  for i in $(seq 1 60); do
    if ! kill -0 $s1pid 2>/dev/null; then
      wait $s1pid
      rc1=$?
      break
    fi
    sleep 1
  done
  if [ "$rc1" = timeout ]; then
    kill $s1pid 2>/dev/null
    wait $s1pid
  fi
  echo "--- [h5-s1] output:"
  cat "$W/h5-s1.out"
  echo "--- [h5-s1] exit $rc1"

  local WHY="" NOTES="" want=update-install-due
  [ $WIN = 1 ] && want=windows # rule S1 stands before S8
  if [ $EXPECT = native ] && [ "$(traces h5-s2)" != $want ]; then
    WHY+="2nd start: hand-back [$(traces h5-s2)], not [$want]; "
  fi
  grep -qF "Updating $N → $N1" "$W/h5-s2.out" || WHY+="no 'Updating $N → $N1'; "
  grep -qF "Updated to $N1" "$W/h5-s2.out" || WHY+="no 'Updated to $N1'; "
  if [ $MANAGER = pnpm ]; then
    if grep -qF "v$N1 runs from the next start" "$W/h5-s2.out"; then
      NOTES+="pnpm: no restart, 'v$N1 runs from the next start' (SPEC 7.9, its limit under pnpm); "
    elif ! grep -qF "Restarting with v$N1" "$W/h5-s2.out"; then
      WHY+="pnpm: neither a restart nor 'runs from the next start'; "
    fi
  else
    grep -qF "Restarting with v$N1" "$W/h5-s2.out" || WHY+="no 'Restarting with v$N1'; "
  fi
  [ "$rc2" != 0 ] && WHY+="2nd start exit $rc2; "
  [ "$(starts "$S2")" != 1 ] && WHY+="2nd start ran the stand-in $(starts "$S2") times; "
  [ $alive != yes ] && WHY+="session 1 had ended before the update was over; "
  [ "$rc1" != 0 ] && WHY+="session 1 exit $rc1 after its release; "
  local v
  root=$(pkgroot) # pnpm puts the new version beside the old one
  v=$(node "$TOOLS" version "$root")
  [ "$v" != "$N1" ] && WHY+="the installed package is $v, not $N1; "
  # The command after the update.
  local first="" kind
  if [ $WIN = 0 ] && [ $MANAGER != pnpm ] && [ $EXPECT = native ]; then
    first=$(node "$TOOLS" shebang "$root/rustify/ay")
    [ "$first" = yes ] && WHY+="$root/rustify/ay still begins with #! (7.9: the restart did not run the launcher); "
  fi
  D=$(newdir after)
  ay_run h5-after-1 "$D" 120 -- ay --version
  ay_run h5-after-2 "$D" 120 -- ay --version
  local a1 a2
  a1=$(version_line h5-after-1 "$N1" "$EXPECT")
  a2=$(version_line h5-after-2 "$N1" "$EXPECT")
  if [ $WIN = 0 ] && [ $MANAGER != pnpm ]; then
    [ -z "$a1" ] && WHY+="the 1st ay --version after the update: $(head -c 200 "$W/h5-after-1.out" | tr '\n' '|'); "
  else
    [ -z "$a2" ] && WHY+="the 2nd ay --version after the update: $(head -c 200 "$W/h5-after-2.out" | tr '\n' '|'); "
    [ -z "$a1" ] && NOTES+="the 1st ay --version after the update: $(version_line h5-after-1 "$N1" any | head -c 200); "
  fi
  if [ $WIN = 1 ]; then
    local left
    left=$(node "$TOOLS" leftovers "$root")
    if [ -n "$left" ]; then
      WHY+="left beside the package: $left; "
      local l
      for l in $left; do
        echo "--- what is left in $l (up to 20 files):"
        (cd "$(cygpath -u "$l")" && find . -type f | head -n 20)
        NOTES+="$(cd "$(cygpath -u "$l")" && find . -type f | wc -l | tr -d ' ') files left in it, e.g. $(cd "$(cygpath -u "$l")" && find . -type f | head -n 3 | tr '\n' ' '); "
      done
    fi
    local procs cpu1 cpu2
    sleep 3
    procs=$(tasklist /FI "IMAGENAME eq bun.exe" /NH 2>/dev/null | grep -ci 'bun.exe')
    if [ "$procs" != 0 ]; then
      cpu1=$(powershell -NoProfile -Command "[int]((Get-Process bun -ErrorAction SilentlyContinue | Measure-Object CPU -Sum).Sum*1000)")
      sleep 5
      cpu2=$(powershell -NoProfile -Command "[int]((Get-Process bun -ErrorAction SilentlyContinue | Measure-Object CPU -Sum).Sum*1000)")
      WHY+="$procs bun process(es) still running after every session ended (cpu ms ${cpu1//[$'\r']/} -> ${cpu2//[$'\r']/} in 5 s); "
    fi
    NOTES+="the update took $((t1 - t0)) s; "
  fi
  if [ -z "$WHY" ]; then
    report PASS "$check" "session 1 hand-back [$(traces h5-s1)]; 2nd start [$(traces h5-s2)] updated $N -> $N1 under the waiting ay; session 1 lived on; then \`${a1:-$a2}\`${NOTES:+; ${NOTES%; }}"
  else
    report FAIL "$check" "$WHY${NOTES:+ notes: $NOTES}"
  fi
  endsection
}
h5 h5
if [ $WIN = 1 ] && [ $MANAGER = bun ]; then h5 h5c clear; fi

# ---------------------------------------------------------------- H7
h7() {
  section "H7: without the platform package"
  fresh h7
  export AGENT_YES_NO_UPDATE=1
  local rc root plat
  if [ $MANAGER = bun ]; then
    install --omit optional "agent-yes@$N"
    rc=$?
    root=$(pkgroot)
  else
    install "agent-yes@$N"
    rc=$?
    root=$(pkgroot)
    for plat in $(platdirs "$root"); do rm -rf "$plat"; done
  fi
  plat=$(platdirs "$root")
  if [ $rc != 0 ] || [ -n "$plat" ]; then
    report FAIL H7 "install exit $rc; platform package present: ${plat:-none}"
    unset AGENT_YES_NO_UPDATE
    endsection
    return
  fi
  local D WHY="" l1 l2 lc
  D=$(newdir h7)
  RUSTIFY_HANDBACK_TRACE=1 ay_run h7-v "$D" 120 -- ay --version
  l1=$(version_line h7-v "$N" js)
  [ -z "$l1" ] && WHY+="ay --version without the platform package: $(head -c 300 "$W/h7-v.out" | tr '\n' '|'); "
  RUSTIFY_HANDBACK_TRACE=1 ay_run h7-claude "$D" 240 --pty -- ay claude
  [ "$RC" != 0 ] && WHY+="ay claude exit $RC; "
  [ "$(starts "$D")" != 1 ] && WHY+="ay claude ran the stand-in $(starts "$D") times; "
  lc=$(grep -oE "agent-yes v${N//./\\.} \(binary\) rust \(release\)" "$W/h7-claude.out" | head -n 1)
  [ -z "$lc" ] && WHY+="no runner line '(binary) rust (release)' of a downloaded runner; "
  [ -n "$(ls -A "$W/home/.cache/agent-yes/bin/$N" 2>/dev/null)" ] || WHY+="nothing under ~/.cache/agent-yes/bin/$N; "
  if [ $MANAGER = bun ]; then install "agent-yes@$N"; else install "agent-yes@$N"; fi
  plat=$(platdirs "$root")
  [ -z "$plat" ] && [ $HAS_BUILD = 1 ] && WHY+="the install with optional dependencies brought no platform package; "
  local want=native
  [ -z "$plat" ] && want=js
  RUSTIFY_HANDBACK_TRACE=1 ay_run h7-v2 "$D" 120 -- ay --version
  l2=$(version_line h7-v2 "$N" $want)
  [ -z "$l2" ] && WHY+="the next ay --version after installing again: $(head -c 300 "$W/h7-v2.out" | tr '\n' '|'); "
  if [ -z "$WHY" ]; then
    report PASS H7 "\`$l1\`; ay claude started through \`$lc\` (downloaded); after installing again \`$l2\`"
  else
    report FAIL H7 "$WHY"
  fi
  unset AGENT_YES_NO_UPDATE
  endsection
}
if [ $MANAGER = pnpm ]; then
  report SKIP H7 "the check is written for bun (--omit optional) and npm (delete the platform package)"
elif [ $HAS_BUILD = 0 ]; then
  report SKIP H7 "no build for $KEY: every install here is one without a platform package (H1 to H5 are that case)"
else
  h7
fi

# ---------------------------------------------------------------- H8
h8() {
  section "H8: RUSTIFY_CACHE_DIR on another drive than BUN_INSTALL"
  fresh h8
  export AGENT_YES_NO_UPDATE=1
  local bundrive other cache
  bundrive=$(printf '%s' "$BUN_INSTALL" | cut -c1 | tr a-z A-Z)
  for other in C D E F; do
    [ "$other" != "$bundrive" ] && [ -d "/$(echo $other | tr A-Z a-z)/" ] && break
    other=""
  done
  if [ -z "$other" ]; then
    report SKIP H8 "this runner has one drive ($bundrive:)"
    unset AGENT_YES_NO_UPDATE
    endsection
    return
  fi
  cache="$other:\\hc-h8-cache-$$"
  rm -rf "$(cygpath -u "$cache")"
  export RUSTIFY_CACHE_DIR="$cache"
  install "agent-yes@$N" || { report FAIL H8 "the install failed"; endsection; return; }
  local root D l exes copies WHY=""
  root=$(pkgroot)
  D=$(newdir h8)
  RUSTIFY_HANDBACK_TRACE=1 ay_run h8-v "$D" 120 -- ay --version
  l=$(version_line h8-v "$N" any)
  exes=$(node "$TOOLS" exes "$root/rustify")
  copies=$( (node "$TOOLS" find-exe "$(wp "$W/bun/bin")" ay.exe; node "$TOOLS" find-exe "$cache" ay.exe) | grep -i commands- | tr '\n' ' ')
  [ -n "$exes" ] && WHY+="<root>\\rustify holds $exes (section 12, item 2); "
  [ -z "$l" ] && WHY+="no version line: $(head -c 300 "$W/h8-v.out" | tr '\n' '|'); "
  if [ -z "$WHY" ]; then
    report PASS H8 "BUN_INSTALL on $bundrive:, RUSTIFY_CACHE_DIR on $other:; <root>\\rustify holds no .exe; \`$l\`; the copy of ay.exe: ${copies:-none} (launcher v5 rule 2: under bun on Windows the commands directory is beside bun's shims, not in RUSTIFY_CACHE_DIR)"
  else
    report FAIL H8 "$WHY"
  fi
  rm -rf "$(cygpath -u "$cache")"
  unset AGENT_YES_NO_UPDATE RUSTIFY_CACHE_DIR
  endsection
}
if [ $WIN = 1 ] && [ $MANAGER = bun ]; then h8; fi

# ---------------------------------------------------------------- H9
# h9 <name> <target version> <port>
h9() {
  local name=$1 target=$2 port=$3
  local check="H9 (re-launch, $N -> $target)"
  section "$check"
  fresh "$name"
  export AGENT_YES_NO_UPDATE=1
  install "agent-yes@$N" || { report FAIL "$check" "the install failed"; endsection; return; }
  local D
  D=$(newdir w1)
  ay_run h9-v0 "$D" 120 -- ay --version
  local shim="$W/npm/ay.cmd" before after
  before=$(wc -c <"$shim")
  echo "--- [h9-w1] window 1: ay serve --port $port (output not shown: it may hold a token)"
  (cd "$D" && exec node "$RUN" --quiet --out "$(wp "$W/h9-w1.out")" --pid-file "$(wp "$W/h9-w1.pid")" --timeout 600 -- "ay serve --port $port") &
  local w1=$! i up=no
  for i in $(seq 1 90); do
    if curl -s --max-time 2 "http://127.0.0.1:$port/" >/dev/null; then up=yes; break; fi
    kill -0 $w1 2>/dev/null || break
    sleep 1
  done
  mask() { sed -E 's/[A-Za-z0-9_+\/=-]{24,}/<masked>/g'; }
  if [ $up != yes ]; then
    report FAIL "$check" "ay serve did not answer on port $port within 90 s: $(mask <"$W/h9-w1.out" | tail -n 5 | tr '\n' '|')"
    kill $w1 2>/dev/null
    taskkill /PID "$(cat "$W/h9-w1.pid")" /T /F >/dev/null 2>&1
    endsection
    return
  fi
  echo "ay serve answers on $port"
  local cmdpid
  cmdpid=$(cat "$W/h9-w1.pid")
  # Window 2.
  install "agent-yes@$target"
  local irc=$?
  local D2
  D2=$(newdir w2)
  ay_run h9-v1 "$D2" 120 -- ay --version
  local lv
  lv=$(version_line h9-v1 "$target" any)
  after=$(wc -c <"$shim")
  # Stop window 1: end what its cmd.exe started, so that cmd.exe goes back
  # to the batch file, which has been rewritten meanwhile.
  local kids size_at
  size_at=$(wc -c <"$W/h9-w1.out")
  kids=$(powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'ParentProcessId=$cmdpid' | ForEach-Object { \$_.ProcessId }" | tr -d '\r')
  echo "stopping window 1: the children of its cmd.exe ($cmdpid): $(echo $kids)"
  for i in $kids; do taskkill /PID "$i" /T /F >/dev/null 2>&1; done
  local ended=no
  for i in $(seq 1 30); do
    if ! kill -0 $w1 2>/dev/null; then ended=yes; break; fi
    sleep 1
  done
  local again=""
  if [ $ended = no ]; then
    again=$(powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'ParentProcessId=$cmdpid' | ForEach-Object { \$_.Name }" | tr -d '\r' | tr '\n' ' ')
    taskkill /PID "$cmdpid" /T /F >/dev/null 2>&1
    kill $w1 2>/dev/null
  fi
  wait $w1 2>/dev/null
  local tailout
  tailout=$(tail -c +$((size_at + 1)) "$W/h9-w1.out" | mask)
  echo "--- [h9-w1] window 1 after the stop:"
  printf '%s\n' "$tailout"
  local WHY="" left
  left=$(node "$TOOLS" leftovers "$(pkgroot)")
  [ $irc != 0 ] && WHY+="the install of $target failed; "
  [ -z "$lv" ] && WHY+="ay --version after the install: $(head -c 200 "$W/h9-v1.out" | tr '\n' '|'); "
  [ $ended = no ] && WHY+="window 1 had not returned 30 s after its command was stopped (running under its cmd.exe: ${again:-nothing}): a second start; "
  if printf '%s' "$tailout" | grep -qiE 'not recognized|cannot find|syntax|error|terminate batch job|unexpected'; then
    WHY+="window 1 printed after the stop: $(printf '%s' "$tailout" | head -c 300 | tr '\n' '|'); "
  fi
  if printf '%s' "$tailout" | grep -qE 'agent-yes v|serve'; then
    WHY+="window 1 started again: $(printf '%s' "$tailout" | head -c 300 | tr '\n' '|'); "
  fi
  if [ -z "$WHY" ]; then
    report PASS "$check" "ay.cmd $before -> $after bytes; \`$lv\` in window 2; window 1 returned at once after its command ended, with no line after it and no second start${left:+ (left beside the package, as in H5: $left)}"
  else
    report FAIL "$check" "$WHY (ay.cmd $before -> $after bytes)"
  fi
  unset AGENT_YES_NO_UPDATE
  endsection
}
# h9c <name> <version|control> <port>: `ay serve --port <port>` in a cmd.exe
# window of its own (ctrlc.ps1), then Ctrl+C there. "control" runs a batch
# file that waits in node instead, the case in which cmd.exe must ask
# "Terminate batch job (Y/N)?": it shows that the method sees the question.
# Sets C_UP, C_STOPPED, C_PROMPT, C_LAST, C_ERRORS, C_SCREEN and C_SENT.
h9c() {
  local name=$1 version=$2 port=$3 i line
  C_UP=no C_STOPPED=no C_PROMPT=no C_LAST="" C_ERRORS="" C_SCREEN="" C_SENT=""
  section "H9 (Ctrl+C): $version"
  fresh "$name"
  export AGENT_YES_NO_UPDATE=1
  local D
  D=$(newdir c)
  if [ "$version" = control ]; then
    printf '@echo control: waiting\r\n@node -e "setInterval(function(){},1000)"\r\n@echo control: after\r\n' >"$D/control.cmd"
    line=control.cmd
  else
    install "agent-yes@$version" || { C_LAST="the install failed"; endsection; return; }
    ay_run h9c-v0 "$D" 120 -- ay --version
    line="ay serve --port $port"
  fi
  rm -f "$W/c.pid"
  powershell -NoProfile -ExecutionPolicy Bypass -File "$(wp "$HERE/ctrlc.ps1")" -Mode start -Line "$line" -Dir "$(wp "$D")" -PidFile "$(wp "$W/c.pid")"
  local cmdpid
  cmdpid=$(tr -dc '0-9' <"$W/c.pid" 2>/dev/null)
  echo "cmd.exe window: pid ${cmdpid:-unknown}"
  up() {
    if [ "$version" = control ]; then
      tasklist /FI "PID eq $cmdpid" /NH 2>/dev/null | grep -qi cmd.exe && [ -n "$(powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'ParentProcessId=$cmdpid' | ForEach-Object { \$_.ProcessId }")" ]
    else
      curl -s --max-time 2 "http://127.0.0.1:$port/" >/dev/null
    fi
  }
  if [ -n "$cmdpid" ]; then
    for i in $(seq 1 90); do
      if up; then C_UP=yes; break; fi
      sleep 1
    done
  fi
  if [ $C_UP = yes ]; then
    [ "$version" = control ] && sleep 2
    powershell -NoProfile -ExecutionPolicy Bypass -File "$(wp "$HERE/ctrlc.ps1")" -Mode send -TargetPid "$cmdpid" -Out "$(wp "$W/c.screen")"
    C_STOPPED=yes
    for i in 1 2 3; do
      up && C_STOPPED=no
      sleep 1
    done
    C_SENT=$(tr -d '\r\n' <"$W/c.screen.status" 2>/dev/null)
    echo "Ctrl+C: $C_SENT"
    local raw
    raw=$(tr -d '\r' <"$W/c.screen" | sed '1s/^\xEF\xBB\xBF//')
    # Shown without anything that may be the server's token.
    C_SCREEN=$(printf '%s\n' "$raw" | sed -E 's/[A-Za-z0-9_+=-]{24,}/<masked>/g')
    echo "--- the window after Ctrl+C:"
    printf '%s\n' "$C_SCREEN"
    printf '%s' "$raw" | grep -q 'Terminate batch job' && C_PROMPT=yes
    C_LAST=$(printf '%s\n' "$raw" | grep -v '^$' | tail -n 1)
    printf '%s' "$C_LAST" | grep -qE '^[A-Za-z]:\\.*>$' && C_LAST="the prompt ($(printf '%s' "$C_LAST" | sed -E 's/.*[\\]([^\\]*>)$/...\\\1/'))"
    C_ERRORS=$(printf '%s\n' "$C_SCREEN" | grep -iE 'not recognized|cannot find|syntax of the command|unexpected' | head -n 3 | tr '\n' '|')
  fi
  [ -n "$cmdpid" ] && taskkill /PID "$cmdpid" /T /F >/dev/null 2>&1
  unset AGENT_YES_NO_UPDATE
  endsection
}
if [ $WIN = 1 ] && [ $MANAGER = npm ]; then
  LATEST=$(npm view agent-yes@latest version)
  h9c h9c-control control 0
  K_UP=$C_UP K_STOPPED=$C_STOPPED K_PROMPT=$C_PROMPT
  h9c h9c-base "$LATEST" 18761
  B_UP=$C_UP B_STOPPED=$C_STOPPED B_PROMPT=$C_PROMPT B_LAST=$C_LAST
  h9c h9c-beta "$N" 18762
  CONTROL="control batch file: stopped $K_STOPPED, 'Terminate batch job' $K_PROMPT; today's agent-yes@$LATEST: up $B_UP, stopped $B_STOPPED, 'Terminate batch job' $B_PROMPT"
  if [ $C_UP != yes ]; then
    report FAIL "H9 (Ctrl+C)" "ay serve of $N did not answer on its port within 90 s ($C_LAST)"
  elif [ "$K_STOPPED$K_PROMPT" != yesyes ]; then
    report SKIP "H9 (Ctrl+C)" "the method does not see cmd.exe's question in the control case ($CONTROL); $N: stopped $C_STOPPED, 'Terminate batch job' $C_PROMPT, last line: $C_LAST"
  elif [ $C_STOPPED != yes ]; then
    report FAIL "H9 (Ctrl+C)" "Ctrl+C ($C_SENT) did not stop ay serve of $N ($CONTROL); window: $(printf '%s' "$C_SCREEN" | grep -v '^$' | tail -n 3 | tr '\n' '|')"
  elif [ $C_PROMPT = yes ]; then
    report FAIL "H9 (Ctrl+C)" "after Ctrl+C in ay serve of $N cmd.exe asks 'Terminate batch job (Y/N)?' ($CONTROL); window ends: $(printf '%s' "$C_SCREEN" | grep -v '^$' | tail -n 3 | tr '\n' '|')"
  elif [ -n "$C_ERRORS" ]; then
    report FAIL "H9 (Ctrl+C)" "an error line after Ctrl+C: $C_ERRORS"
  elif [ "${C_LAST#the prompt}" = "$C_LAST" ]; then
    report FAIL "H9 (Ctrl+C)" "the window did not return to the prompt; its last line: $(printf '%s' "$C_LAST" | sed -E 's/[A-Za-z0-9_+=-]{24,}/<masked>/g') ($CONTROL)"
  else
    report PASS "H9 (Ctrl+C)" "Ctrl+C stopped ay serve of $N: no 'Terminate batch job (Y/N)?', no error line, back at $C_LAST; $CONTROL"
  fi
  h9 h9a "$N1" 18751
  h9 h9b "$(npm view agent-yes@latest version)" 18752
fi

report SKIP H4 "ay serve install registers the daemon with the system's service manager (oxmgr --system auto: launchd, systemd or the Task Scheduler; pm2 on Windows), which these checks do not install"

echo
echo "hand checks done: $FAILS failed"
[ $FAILS = 0 ]
