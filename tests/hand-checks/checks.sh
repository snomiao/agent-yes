#!/usr/bin/env bash
# The hand checks before C2 (the native release of `ay`), scripted for one
# package manager on one machine. .github/workflows/hand-checks.yml runs it on
# Linux arm64, macOS (arm64 and x64) and Windows (x64 and arm64), once per
# manager.
#
#   MANAGER=bun|npm|pnpm BETA_N=<version> BETA_NEXT=<version> bash checks.sh
#
# BETA_N and BETA_NEXT are two published native betas of agent-yes, N and
# N+1. N+1 is the candidate: H1 to H3, H7, H8 and H9's Ctrl+C run on it. N is
# where the updates start: H5 (N to N+1) and H9's re-launch. H5 runs once
# more from N+1 to today's `agent-yes@latest` where that is newer, so that
# the update is also seen done by the candidate. Every check prints one line
# `PASS Hn <manager> <os>[: note]`, `FAIL Hn <manager> <os>: reason`,
# `SKIP Hn <manager> <os>: reason` or `N/A Hn <manager> <os>: reason`; the
# script exits 1 when a check failed. A behaviour that a version predates
# (the FIX* versions below) is judged on the version that shows it, and the
# line names that version.
#
# Every install goes to a directory of its own below $HC_WORK (default:
# $RUNNER_TEMP/hc, else a new temporary directory), with its own HOME (on
# Windows USERPROFILE, APPDATA, LOCALAPPDATA too), BUN_INSTALL, npm prefix and
# cache, and PNPM_HOME. Every agent start runs the stand-in `claude` of
# standin/standin.mjs, which is first on PATH; no real agent CLI runs. On
# Linux and macOS agent starts get a terminal (tests/front-door/pty-run.py),
# without the runner's CI variable, so that the runner takes its terminal
# path as for a user; on Windows every command goes through cmd.exe, as a
# user types it there.
#
# The checks (SPEC section 11 of the front-door plan):
#   H1  `ay --version` is the native line with this manager's label
#   H2  twice, in an empty directory, `ay claude` under RUSTIFY_HANDBACK_TRACE;
#       Linux and macOS: the 2nd is native (no hand-back, the stand-in's parent ay)
#   H3  `ay ls`, `ay --help` as the JavaScript prints them; `ay claude` with a .env
#   H5  the update from N to N+1 by the real updater while a session runs, and
#       from N+1 to agent-yes@latest; Linux and macOS: session 1 native
#   H7  bun and npm: without the platform package, then with it again
#   H8  Windows, bun: RUSTIFY_CACHE_DIR on another drive than BUN_INSTALL; the
#       copy beside bun's shims (SPEC 12 item 2, launcher v5 rule 2)
#   H9  Windows, npm: Ctrl+C in ay serve; the .cmd's re-launch after an update
#       (H8 and H9 are N/A where there is no build)
#   H6  the update from the plain stable PLAIN_STABLE (default 1.320.2, the
#       last release before the front door's JavaScript, #658 in 1.320.3) to
#       N+1 by the plain version's updater, with oxmgr and one schedule made by
#       the plain version (N/A on win32-arm64, where oxmgr does not install):
#       the notice of 7.10 must name that schedule, and ay itself (`ay
#       schedule list`, and storedSchedules of N+1's JavaScript) must see it;
#       then native
#   H4  `ay serve install` (a real service of the runner, uninstalled at the
#       end), then a spawn from the console; on Windows once more from a
#       service whose PATH has no bun (the candidate of SPEC 4.4 that found
#       bun named by the agent's chain of processes), and a control without
#       that bun whose failure must be the hand-back finding no bun
#
# One more verdict, EXC: a named exception, a deviation that this job shows
# also on plain stable and that only the owner can accept. It is reported,
# with its cause, and does not fail the job. There is one: H5 under npm on
# Windows where the version that runs session 1 has no build (win32-arm64
# before its build was added), so that its agent loop runs in the JavaScript
# and keeps bun-pty's rust_pty_arm64.dll loaded while npm renames the old
# package away. It is an EXC only when, in the same job, a session of
# plain stable beside an npm install leaves the same; else it is a FAIL.
set -uo pipefail

MANAGER=${MANAGER:?MANAGER=bun|npm|pnpm}
N=${BETA_N:?}
N1=${BETA_NEXT:?}
PLAIN=${PLAIN_STABLE:-1.320.2}
CAND=$N1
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
# tmo <seconds> <command...>: the command, ended after <seconds> (macOS has no
# timeout(1); perl is on every runner).
tmo() { perl -e 'alarm shift; exec @ARGV or die "$ARGV[0]: $!\n"' "$@"; }
OS=${HC_OS:-$(uname -s)-$(uname -m)}
KEY=$(node -p 'process.platform + "-" + process.arch')
# Whether the candidate has a build for this platform. Every native beta has
# one for these five. win32-arm64 has one from the release that added its
# build on, whose package names agent-yes-win32-arm64 among its optional
# dependencies; in the betas before it the agent loop runs in the JavaScript.
case $KEY in
  linux-x64 | linux-arm64 | darwin-x64 | darwin-arm64 | win32-x64) HAS_BUILD=1 ;;
  win32-arm64)
    OPTDEPS=$(npm view "agent-yes@$CAND" optionalDependencies --json) || { echo "cannot read agent-yes@$CAND from the registry" >&2; exit 2; }
    case $OPTDEPS in *"\"agent-yes-$KEY\""*) HAS_BUILD=1 ;; *) HAS_BUILD=0 ;; esac
    ;;
  *) HAS_BUILD=0 ;;
esac
LABEL=$MANAGER
SYS=$(uname -s)

# The first published versions with a fix these checks lean on. Each is a
# beta of main at 873b2d0 or a release after the fix's merge; 1.320.5 (plain)
# has #668 and #669 but is no native release.
FIX668=1.320.5-beta.899.1 # #668: an npm update on Windows leaves no .agent-yes-<hash>
FIX669=1.320.5-beta.899.1 # #669: Windows agent starts beside an extensionless shim (win32-arm64)
FIX670=1.320.5-beta.900.1 # #670: agent starts are native on macOS
# The last stable without a win32-arm64 build (it has #668 and #669): the
# plain stable of H5's control, whose agent loop runs in the JavaScript there
# as that of a version without a build does. Today's latest has a build.
NOBUILD=1.324.1

WORK=${HC_WORK:-${RUNNER_TEMP:-$(mktemp -d)}/hc}
[ $WIN = 1 ] && WORK=$(cygpath -u "$WORK")
rm -rf "$WORK"
mkdir -p "$WORK/bin"
RUN=$(wp "$HERE/run.mjs")
TOOLS=$(wp "$HERE/tools.mjs")
# vge A B: version A is B or later (semver precedence).
vge() { [ "$(node "$TOOLS" vcmp "$1" "$2")" -ge 0 ]; }
# native_starts V: an agent start of native version V is native on this
# system (no hand-back once the home and the migration are settled).
native_starts() {
  case $SYS in
    Linux) return 0 ;;
    Darwin) vge "$1" "$FIX670" ;;
    *) return 1 ;; # Windows: rule S1
  esac
}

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
report() { # PASS|FAIL|SKIP|N/A|NOTE|EXC Hn text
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

# The Windows profile itself, as Windows knows it (not from USERPROFILE):
# what a program in Rust (the dirs crate: oxmgr, ayrs) takes as its home.
if [ $WIN = 1 ]; then
  REALPROFILE=$(powershell -NoProfile -Command "[Environment]::GetFolderPath('UserProfile')" | tr -d '\r')
  REALAPPDATA=$(powershell -NoProfile -Command "[Environment]::GetFolderPath('ApplicationData')" | tr -d '\r')
  REALLOCAL=$(powershell -NoProfile -Command "[Environment]::GetFolderPath('LocalApplicationData')" | tr -d '\r')
fi

# fresh <name> [profile]: a new install place and home for one check: sets W,
# UHOME (the home, as a path of this shell) and the environment. "profile"
# (Windows): the home is the runner's own profile, so that a Rust program
# and the JavaScript agree on it (H4 and H6: oxmgr's state, the serve
# daemon's token), with ~/.agent-yes and ~/.cache/agent-yes emptied.
fresh() {
  W="$WORK/$1"
  rm -rf "$W"
  mkdir -p "$W/home" "$W/bun" "$W/npm" "$W/npm-cache" "$W/pnpm" "$W/d"
  export HOME
  HOME=$(wp "$W/home")
  UHOME="$W/home"
  if [ $WIN = 1 ] && [ "${2:-}" = profile ]; then
    HOME=$REALPROFILE
    UHOME=$(cygpath -u "$REALPROFILE")
    rm -rf "$UHOME/.agent-yes" "$UHOME/.cache/agent-yes"
    export USERPROFILE="$HOME" APPDATA="$REALAPPDATA" LOCALAPPDATA="$REALLOCAL"
  elif [ $WIN = 1 ]; then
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

# ay_run <name> <dir> <timeout> [--pty] [--quiet] -- <command line>: runs it
# in <dir>, output in $W/<name>.out, exit code in RC. --quiet: the output goes
# to the file only (it may hold the serve token; show it through mask).
ay_run() {
  local name=$1 dir=$2 timeout=$3
  shift 3
  local pty="" quiet=""
  if [ "$1" = --pty ]; then
    [ $WIN = 0 ] && pty=--pty
    shift
  fi
  if [ "$1" = --quiet ]; then
    quiet=--quiet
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
  # A terminal, as a user's: without the runner's CI (which sends the
  # runner's output down its non-terminal path, rs/src/non_tty_renderer.rs).
  (cd "$dir" && if [ -n "$pty" ]; then unset CI; fi && node "$RUN" --out "$(wp "$W/$name.out")" --timeout "$timeout" $pty $quiet -- "$@")
  RC=$?
  echo "--- [$name] exit $RC"
}
out() { cat "$W/$1.out"; }
# Anything that may be a token, masked.
mask() { sed -E 's/[A-Za-z0-9_+\/=-]{24,}/<masked>/g'; }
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
# The names of the stand-in's parents in <dir>, one a start (Linux: comm;
# macOS: the path's last part).
parents() { sed -n 's/.*"parentComm":"\([^"]*\)".*/\1/p' "$1/standin.log" 2>/dev/null | sed 's#.*/##'; }
newdir() { mkdir -p "$W/d/$1" && printf '%s\n' "$W/d/$1"; }

echo "hand checks: manager $MANAGER on $OS ($KEY), N=$N, N+1=$N1 (the candidate), build for this platform: $HAS_BUILD"
echo "bun $(bun --version 2>/dev/null), node $(node --version), npm $(npm --version 2>/dev/null)$( [ $MANAGER = pnpm ] && echo ", pnpm $(pnpm --version 2>/dev/null)")"
{
  echo "### hand checks: $MANAGER on $OS"
  echo
  echo "| verdict | check | manager | os | note |"
  echo "| --- | --- | --- | --- | --- |"
} >>"$SUMMARY"

# ---------------------------------------------------------------- H1 to H3
section "H1-H3: install agent-yes@$CAND (the candidate, N+1)"
fresh main
MAINW=$W
install "agent-yes@$CAND"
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
L1=$(version_line h1-1 "$CAND" "$EXPECT")
L2=$(version_line h1-2 "$CAND" "$EXPECT")
NOTE=""
if [ $WIN = 1 ]; then
  EXES=$(node "$TOOLS" exes "$ROOT/rustify")
  [ -n "$EXES" ] && NOTE="a .exe inside the package: $EXES"
fi
if [ $INSTALL_RC != 0 ]; then
  report FAIL H1 "the install of agent-yes@$CAND failed (exit $INSTALL_RC)"
elif [ $HAS_BUILD = 1 ] && [ -z "$PLAT" ]; then
  report FAIL H1 "the platform package agent-yes-$KEY was not installed"
elif [ -n "$NOTE" ]; then
  report FAIL H1 "$NOTE"
elif [ $RC2 != 0 ] || [ -z "$L2" ]; then
  report FAIL H1 "2nd run (exit $RC2) printed no $EXPECT line for $CAND with label $LABEL: $(head -c 300 "$W/h1-2.out" | tr '\n' '|')"
elif [ $RC1 = 0 ] && [ -n "$L1" ]; then
  report PASS H1 "\`$L2\` on both runs$( [ $EXPECT = js ] && echo " (no platform package for $KEY: the JavaScript line is expected)")"
elif [ $MANAGER = pnpm ] && [ -n "$(version_line h1-1 "$CAND" js)" ]; then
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
  # The 2nd start is native: no hand-back line, and the stand-in's parent is
  # the binary itself, `ay` (a handed-back start has the runner,
  # agent-yes-native, as its parent).
  PA=$(parents "$DA" | tail -n 1)
  PB=$(parents "$DB" | tail -n 1)
  if [ -n "$TB" ]; then
    WHY+="2nd: hand-back [$TB], expected none"
    case $TB in
      banner-stdout)
        WHY+=" (rule SB1: the banner table of $CAND, BANNER_MEASURED in rs/src/front_door.rs, has no cell for this system"
        [ $SYS = Darwin ] && ! vge "$CAND" "$FIX670" && WHY+="; $CAND predates #670, the first macOS-native agent starts are $FIX670"
        WHY+=")"
        ;;
      banner-colour) WHY+=" (FORCE_COLOR or NO_COLOR set, or TERM unset or dumb)" ;;
    esac
    WHY+="; "
  fi
  [ "$PB" != ay ] && WHY+="2nd: the stand-in's parent is '${PB:-unknown}', not ay: the start was not native; "
  [ -z "$WHY" ] && report PASS H2 "1st \`agent-yes: hand-back: $TA\` (the stand-in's parent ${PA:-unknown}); 2nd no hand-back line and native: the stand-in's parent is ay"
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
# Where the platform has no build, what an agent start meets: the stand-in
# run directly, the architectures, and bun-pty's library for this machine
# (rust_pty_arm64.dll on win32-arm64, rust_pty.dll on x64).
if [ $HAS_BUILD = 0 ] && [ $WIN = 1 ]; then
  section "no build for $KEY: what an agent start meets"
  D=$(newdir diag)
  ay_run diag-standin "$D" 60 -- claude --version
  DIRECT=no
  [ "$(starts "$D")" -ge 1 ] && DIRECT=yes
  DLLS=""
  for dll in rust_pty_arm64.dll rust_pty.dll; do
    f=$(node "$TOOLS" find-exe "$(wp "$MAINW")" "$dll" | head -n 1)
    DLLS+="$dll: $( [ -n "$f" ] && node "$TOOLS" pe-arch "$f" || echo "not found"); "
  done
  SARCH=$(node "$TOOLS" pe-arch "$(wp "$WORK/bin/claude.exe")")
  BUNARCH=$(bun -p process.arch 2>/dev/null)
  LATEST=$(npm view agent-yes@latest version)
  fresh diag-latest
  install "agent-yes@$LATEST" >/dev/null
  D=$(newdir diag)
  AGENT_YES_NO_UPDATE=1 ay_run diag-latest "$D" 120 -- ay claude
  BASE="exit $RC, $(starts "$D") agent start(s)$(grep -q 'PTY spawn failed' "$W/diag-latest.out" && echo ", 'PTY spawn failed'")"
  vge "$LATEST" "$FIX669" && BASE+=" ($LATEST has #669)"
  report NOTE "no build" "$KEY: the stand-in claude.exe ($SARCH) starts when run directly: $DIRECT; bun is $BUNARCH; bun-pty of the $CAND install: ${DLLS%; }; ay claude of today's agent-yes@$LATEST here: $BASE"
  endsection
fi

# ---------------------------------------------------------------- H5
# only_pty_dll <dirs>: "yes" when the directories hold files and every one of
# them is bun-pty's rust_pty_arm64.dll.
only_pty_dll() {
  local d f n=0 other=0
  for d in $1; do
    while IFS= read -r f; do
      [ -z "$f" ] && continue
      n=$((n + 1))
      [ "$(basename "$f")" = rust_pty_arm64.dll ] || other=$((other + 1))
    done < <(find "$(cygpath -u "$d")" -type f 2>/dev/null)
  done
  if [ $n -gt 0 ] && [ $other = 0 ]; then echo yes; else echo no; fi
}

# h5ctl <plain version> <other version>: the control of the named exception
# of H5 on Windows without a build. A session of plain <plain version> holds
# a stand-in while `npm install -g agent-yes@<other version>` (the command
# the updater runs, ts/globalInstaller.ts) replaces the package. Sets
# CTL_LEFT (yes when it leaves only rust_pty_arm64.dll beside the package)
# and CTL_NOTE.
h5ctl() {
  local base=$1 other=$2 S1 s1pid i root left
  CTL_LEFT=no CTL_NOTE=""
  section "control: a session of plain $base while npm installs $other"
  fresh h5ctl
  export AGENT_YES_NO_UPDATE=1
  if ! install "agent-yes@$base"; then
    CTL_NOTE="the install of agent-yes@$base failed"
    unset AGENT_YES_NO_UPDATE
    endsection
    return
  fi
  node "$TOOLS" cache "$HOME" "$base"
  S1=$(newdir s1)
  : >"$S1/hold"
  (cd "$S1" && exec node "$RUN" --out "$(wp "$W/ctl-s1.out")" --timeout 600 -- "ay claude") >/dev/null 2>&1 &
  s1pid=$!
  for i in $(seq 1 120); do
    [ "$(starts "$S1")" -ge 1 ] && break
    kill -0 $s1pid 2>/dev/null || break
    sleep 1
  done
  if [ "$(starts "$S1")" -lt 1 ]; then
    CTL_NOTE="the session of $base did not start its agent: $(grep -v '^$' "$W/ctl-s1.out" | tail -n 3 | head -c 200 | tr '\n' '|')"
  else
    install "agent-yes@$other"
    : >"$S1/release"
    wait $s1pid
    root=$(pkgroot)
    left=$(node "$TOOLS" leftovers "$root")
    if [ -n "$left" ] && [ "$(only_pty_dll "$left")" = yes ]; then
      CTL_LEFT=yes
      CTL_NOTE="it left $left, holding only rust_pty_arm64.dll"
    elif [ -n "$left" ]; then
      CTL_NOTE="it left $left, with other files too"
    else
      CTL_NOTE="it left nothing beside the package"
    fi
  fi
  : >"$S1/release"
  kill $s1pid 2>/dev/null
  wait $s1pid 2>/dev/null
  unset AGENT_YES_NO_UPDATE
  endsection
}

# h5 <name> <label> <from> <to> [clear-bun-cache]: <from> installed, one
# session holds a stand-in, and a second start updates to <to>.
#
# What is judged on which version: session 1 and the updater (the 2nd
# start's JavaScript) run <from>; what a later start does is <to>'s. So
# whether session 1 can be native or can start at all on this machine, and
# whether the update leaves an .agent-yes-<hash> beside the package, is
# judged on <from>, and the line says so.
h5() {
  local name=$1 label=$2 from=$3 to=$4 clear=${5:-}
  local check="H5 ($label${clear:+, bun cache cleared})"
  section "$check: $from -> $to"
  fresh "$name"
  if ! install "agent-yes@$from"; then
    report FAIL "$check" "the install of agent-yes@$from failed"
    endsection
    return
  fi
  local root fromkind=js tokind=js
  root=$(pkgroot)
  [ -n "$(platdirs "$root")" ] && fromkind=native
  # The cache names <from>: neither the warm-up nor session 1 updates.
  node "$TOOLS" cache "$HOME" "$from"
  ay_run h5-v0 "$W/d" 120 -- ay --version
  local DW S1 S2
  DW=$(newdir warm)
  ay_run h5-warm "$DW" 180 --pty -- ay claude
  S1=$(newdir s1)
  S2=$(newdir s2)
  : >"$S1/hold"
  echo "--- [h5-s1] session 1 starts in the background"
  (cd "$S1" && if [ $WIN = 0 ]; then unset CI; fi && RUSTIFY_HANDBACK_TRACE=1 exec node "$RUN" --out "$(wp "$W/h5-s1.out")" --timeout 900 $( [ $WIN = 0 ] && echo --pty) -- "ay claude") >/dev/null 2>&1 &
  local s1pid=$! i
  for i in $(seq 1 120); do
    [ "$(starts "$S1")" -ge 1 ] && break
    kill -0 $s1pid 2>/dev/null || break
    sleep 1
  done
  if [ "$(starts "$S1")" -lt 1 ]; then
    : >"$S1/release"
    wait $s1pid
    local said
    said=$(grep -v '^$' "$W/h5-s1.out" | tail -n 4 | head -c 300 | tr '\n' '|')
    if [ $WIN = 1 ] && [ $fromkind = js ] && ! vge "$from" "$FIX669" && grep -q 'Failed to start claude' "$W/h5-s1.out"; then
      report N/A "$check" "$from predates #669 (agent starts on win32-arm64 work from $FIX669): its session 1 cannot start an agent here, as expected of it ($said); the update is checked from a version with #669 below"
    else
      report FAIL "$check" "session 1 on $from did not start its agent within 120 s: $said"
    fi
    endsection
    return
  fi
  echo "session 1 runs (its agent started)"
  node "$TOOLS" cache "$HOME" "$to"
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

  local WHY="" NOTES="" S1NOTE want=update-install-due exc=""
  # Session 1.
  local t1s p1
  t1s=$(traces h5-s1)
  p1=$(parents "$S1" | head -n 1)
  S1NOTE="session 1 hand-back [$t1s]"
  if [ $WIN = 0 ] && [ $fromkind = native ]; then
    if native_starts "$from"; then
      [ -n "$t1s" ] && WHY+="session 1 on $from handed back [$t1s], expected a native start; "
      [ "$p1" != ay ] && WHY+="session 1's stand-in parent is '${p1:-unknown}', not ay: not native; "
      S1NOTE="session 1 on $from native (no hand-back, the stand-in's parent ay)"
    else
      [ "$t1s" != banner-stdout ] && WHY+="session 1 on $from: hand-back [$t1s], expected banner-stdout, $from's fallback on macOS; "
      S1NOTE="session 1 on $from handed back [banner-stdout] (parent ${p1:-unknown}), as $from does on macOS: it predates #670 (native macOS agent starts from $FIX670)"
    fi
  fi
  # The 2nd start.
  [ $WIN = 1 ] && want=windows # rule S1 stands before S8
  if [ $fromkind = native ] && [ "$(traces h5-s2)" != $want ]; then
    WHY+="2nd start: hand-back [$(traces h5-s2)], not [$want]; "
  fi
  [ $fromkind = js ] && [ -n "$(traces h5-s2)" ] && WHY+="2nd start: hand-back lines without a binary: [$(traces h5-s2)]; "
  grep -qF "Updating $from → $to" "$W/h5-s2.out" || WHY+="no 'Updating $from → $to'; "
  grep -qF "Updated to $to" "$W/h5-s2.out" || WHY+="no 'Updated to $to'; "
  if [ $MANAGER = pnpm ]; then
    if grep -qF "v$to runs from the next start" "$W/h5-s2.out"; then
      NOTES+="pnpm: no restart, 'v$to runs from the next start' (SPEC 7.9, its limit under pnpm); "
    elif ! grep -qF "Restarting with v$to" "$W/h5-s2.out"; then
      WHY+="pnpm: neither a restart nor 'runs from the next start'; "
    fi
  else
    grep -qF "Restarting with v$to" "$W/h5-s2.out" || WHY+="no 'Restarting with v$to'; "
  fi
  [ "$rc2" != 0 ] && WHY+="2nd start exit $rc2; "
  [ "$(starts "$S2")" != 1 ] && WHY+="2nd start ran the stand-in $(starts "$S2") times; "
  [ $alive != yes ] && WHY+="session 1 had ended before the update was over; "
  [ "$rc1" != 0 ] && WHY+="session 1 exit $rc1 after its release; "
  local v
  root=$(pkgroot) # pnpm puts the new version beside the old one
  v=$(node "$TOOLS" version "$root")
  [ "$v" != "$to" ] && WHY+="the installed package is $v, not $to; "
  [ "$(node "$TOOLS" wants-plat "$root" "$KEY")" = yes ] && [ $HAS_BUILD = 1 ] && tokind=native
  # The command after the update.
  if [ $WIN = 0 ] && [ $MANAGER != pnpm ] && [ $tokind = native ]; then
    [ "$(node "$TOOLS" shebang "$root/rustify/ay")" = yes ] && WHY+="$root/rustify/ay still begins with #! (7.9: the restart did not run the launcher); "
  fi
  local D
  D=$(newdir after)
  ay_run h5-after-1 "$D" 120 -- ay --version
  ay_run h5-after-2 "$D" 120 -- ay --version
  local a1 a2
  a1=$(version_line h5-after-1 "$to" "$tokind")
  a2=$(version_line h5-after-2 "$to" "$tokind")
  if [ $WIN = 0 ] && [ $MANAGER != pnpm ]; then
    [ -z "$a1" ] && WHY+="the 1st ay --version after the update: $(head -c 200 "$W/h5-after-1.out" | tr '\n' '|'); "
  else
    [ -z "$a2" ] && WHY+="the 2nd ay --version after the update: $(head -c 200 "$W/h5-after-2.out" | tr '\n' '|'); "
    [ -z "$a1" ] && NOTES+="the 1st ay --version after the update: $(version_line h5-after-1 "$to" any | head -c 200); "
  fi
  # The next agent start, on <to>: native where <to> starts agents natively here.
  if [ $WIN = 0 ] && [ $tokind = native ] && native_starts "$to"; then
    local D3 t3 p3
    D3=$(newdir third)
    RUSTIFY_HANDBACK_TRACE=1 ay_run h5-third "$D3" 180 --pty -- ay claude
    t3=$(traces h5-third)
    p3=$(parents "$D3" | head -n 1)
    [ "$RC" != 0 ] && WHY+="the next ay claude on $to exit $RC; "
    [ "$(starts "$D3")" != 1 ] && WHY+="the next ay claude on $to ran the stand-in $(starts "$D3") times; "
    [ -n "$t3" ] && WHY+="the next ay claude on $to handed back [$t3]; "
    [ "$p3" != ay ] && WHY+="the next ay claude on $to: the stand-in's parent is '${p3:-unknown}', not ay; "
    NOTES+="the next ay claude on $to native (no hand-back, parent ay); "
  fi
  if [ $WIN = 1 ]; then
    # What the update leaves beside the package is the work of the version
    # that ran it: <from> (session 1 and the updater are <from>).
    local left l
    left=$(node "$TOOLS" leftovers "$root")
    if [ -n "$left" ]; then
      if vge "$from" "$FIX668"; then
        if [ $fromkind = js ] && [ $MANAGER = npm ] && [ "$(only_pty_dll "$left")" = yes ]; then
          # Judged below against plain stable (h5ctl): a named exception
          # when plain stable leaves the same, else a FAIL.
          exc="left beside the package: $left, holding only bun-pty's rust_pty_arm64.dll"
        else
          WHY+="left beside the package: $left (the update was run by $from, which has #668); "
        fi
      else
        NOTES+="left beside the package: $left. The update was run by $from, which predates #668 (fixed from $FIX668): $from's leftover, not $to's; "
      fi
      for l in $left; do
        echo "--- what is left in $l (up to 20 files):"
        (cd "$(cygpath -u "$l")" && find . -type f | head -n 20)
        NOTES+="$(cd "$(cygpath -u "$l")" && find . -type f | wc -l | tr -d ' ') files left in it, e.g. $(cd "$(cygpath -u "$l")" && find . -type f | head -n 3 | tr '\n' ' '); "
      done
    else
      NOTES+="nothing left beside the package (the update was run by $from$(vge "$from" "$FIX668" && echo ", which has #668")); "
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
  if [ -z "$WHY" ] && [ -n "$exc" ]; then
    h5ctl "$NOBUILD" "$from"
    if [ "$CTL_LEFT" = yes ]; then
      report EXC "$check" "$exc. Cause: $from has no build for $KEY, so session 1's agent loop runs in the JavaScript and keeps bun-pty's rust_pty_arm64.dll loaded while npm renames the old package away (#668 keeps bun-pty out of every process but the agent loop, and on $KEY that is exactly the process that holds it). Pre-existing on plain stable: in this job a session of plain agent-yes@$NOBUILD (the last stable without a build for $KEY) and an npm install -g beside it left the same ($CTL_NOTE). Not a deviation of the candidate; the owner accepts it or not. Otherwise as PASS: $S1NOTE; the update $from -> $to under the waiting ay, session 1 lived on and ended with 0; then \`${a1:-$a2}\`${NOTES:+; ${NOTES%; }}"
    else
      report FAIL "$check" "$exc, and plain stable does not do it: a session of plain agent-yes@$NOBUILD (the last stable without a build for $KEY) with an npm install -g beside it: $CTL_NOTE${NOTES:+ notes: $NOTES}"
    fi
  elif [ -z "$WHY" ]; then
    report PASS "$check" "$S1NOTE; 2nd start [$(traces h5-s2)] updated $from -> $to under the waiting ay; session 1 lived on and ended with 0; then \`${a1:-$a2}\`${NOTES:+; ${NOTES%; }}"
  else
    report FAIL "$check" "$WHY${NOTES:+ notes: $NOTES}"
  fi
  endsection
}
h5 h5 "N -> N+1" "$N" "$N1"
if [ $WIN = 1 ] && [ $MANAGER = bun ]; then h5 h5c "N -> N+1" "$N" "$N1" clear; fi
# Once more from the candidate, to today's latest where that is newer: the
# update as the candidate runs it (#668, and on win32-arm64 #669; on macOS
# a native session 1 where N predates #670).
LATEST=$(npm view agent-yes@latest version)
if [ "$(node "$TOOLS" vcmp "$LATEST" "$N1")" = 1 ]; then
  h5 h5l "N+1 -> latest" "$N1" "$LATEST"
else
  report SKIP "H5 (N+1 -> latest)" "agent-yes@latest is $LATEST, not newer than $N1"
fi

# ---------------------------------------------------------------- H7
h7() {
  section "H7: without the platform package"
  fresh h7
  export AGENT_YES_NO_UPDATE=1
  local rc root plat
  local how=""
  if [ $MANAGER = bun ]; then
    install --omit optional "agent-yes@$CAND"
    rc=$?
    root=$(pkgroot)
  elif [ $MANAGER = pnpm ]; then
    # pnpm: an install without optional dependencies, as the SPEC asks of
    # bun; the platform package is not deleted by hand.
    how="--no-optional"
    install --no-optional "agent-yes@$CAND"
    rc=$?
    root=$(pkgroot)
    if [ $rc != 0 ] || [ -n "$(platdirs "$root")" ]; then
      echo "pnpm add -g --no-optional: exit $rc, platform package: $(platdirs "$root" | tr '\n' ' ')"
      pnpm remove -g agent-yes >/dev/null 2>&1
      how="--config.optional=false"
      install --config.optional=false "agent-yes@$CAND"
      rc=$?
      root=$(pkgroot)
    fi
    if [ $rc = 0 ] && [ -n "$(platdirs "$root")" ]; then
      report N/A H7 "pnpm $(pnpm --version 2>/dev/null) installs the platform package of a global install whatever --no-optional and --config.optional=false say, so the SPEC's install without it cannot be made with pnpm itself"
      unset AGENT_YES_NO_UPDATE
      endsection
      return
    fi
  else
    install "agent-yes@$CAND"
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
  l1=$(version_line h7-v "$CAND" js)
  [ -z "$l1" ] && WHY+="ay --version without the platform package: $(head -c 300 "$W/h7-v.out" | tr '\n' '|'); "
  RUSTIFY_HANDBACK_TRACE=1 ay_run h7-claude "$D" 240 --pty -- ay claude
  [ "$RC" != 0 ] && WHY+="ay claude exit $RC; "
  [ "$(starts "$D")" != 1 ] && WHY+="ay claude ran the stand-in $(starts "$D") times; "
  lc=$(grep -oE "agent-yes v${CAND//./\\.} \(binary\) rust \(release\)" "$W/h7-claude.out" | head -n 1)
  [ -z "$lc" ] && WHY+="no runner line '(binary) rust (release)' of a downloaded runner; "
  [ -n "$(ls -A "$W/home/.cache/agent-yes/bin/$CAND" 2>/dev/null)" ] || WHY+="nothing under ~/.cache/agent-yes/bin/$CAND; "
  if [ $MANAGER = pnpm ]; then
    # pnpm takes the same version as installed; remove it, then add it with
    # its optional dependencies.
    pnpm remove -g agent-yes >/dev/null 2>&1
    install "agent-yes@$CAND"
    root=$(pkgroot)
  else
    install "agent-yes@$CAND"
  fi
  plat=$(platdirs "$root")
  [ -z "$plat" ] && [ $HAS_BUILD = 1 ] && WHY+="the install with optional dependencies brought no platform package; "
  local want=native
  [ -z "$plat" ] && want=js
  RUSTIFY_HANDBACK_TRACE=1 ay_run h7-v2 "$D" 120 -- ay --version
  l2=$(version_line h7-v2 "$CAND" $want)
  local first=""
  if [ $MANAGER = pnpm ] && [ -z "$l2" ] && [ -n "$(version_line h7-v2 "$CAND" js)" ]; then
    # The known first run under pnpm (SPEC 2.3, as in H1): the next is native.
    first=" from the 2nd run on (the 1st handed back [$(traces h7-v2)]: the known pnpm first run, SPEC 2.3)"
    RUSTIFY_HANDBACK_TRACE=1 ay_run h7-v3 "$D" 120 -- ay --version
    l2=$(version_line h7-v3 "$CAND" $want)
  fi
  [ -z "$l2" ] && WHY+="the next ay --version after installing again: $(head -c 300 "$W/h7-v2.out" | tr '\n' '|'); "
  if [ -z "$WHY" ]; then
    report PASS H7 "${how:+pnpm add -g $how: no platform package; }\`$l1\`; ay claude started through \`$lc\` (downloaded); after installing again \`$l2\`$first"
  else
    report FAIL H7 "$WHY"
  fi
  unset AGENT_YES_NO_UPDATE
  endsection
}
if [ $HAS_BUILD = 0 ]; then
  report SKIP H7 "no build for $KEY: every install here is one without a platform package (H1 to H5 are that case)"
else
  h7
fi

# ---------------------------------------------------------------- H8
# SPEC 12 item 2 as launcher v5 rule 2 has it for bun on Windows: bun's .bunx
# cannot set the root variable and names its target by a path down from
# bun's shim directory, so the commands directory under bun is beside bun's
# shims, <BUN_INSTALL>\bin\.rustify\agent-yes\bin\<version>\commands-<hash>\,
# and not in <cache> (here RUSTIFY_CACHE_DIR, on another drive). Checked:
# the copy ay.exe is there with the record package-root naming the package,
# ay.bunx names it, RUSTIFY_CACHE_DIR holds no copy, <root>\rustify holds no
# .exe, and `ay --version` is native on the first run and the next.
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
  install "agent-yes@$CAND" || { report FAIL H8 "the install failed"; unset AGENT_YES_NO_UPDATE RUSTIFY_CACHE_DIR; endsection; return; }
  local root D l1 l2 exes place copies copy rec bunx incache WHY=""
  root=$(pkgroot)
  D=$(newdir h8)
  RUSTIFY_HANDBACK_TRACE=1 ay_run h8-v1 "$D" 120 -- ay --version
  RUSTIFY_HANDBACK_TRACE=1 ay_run h8-v2 "$D" 120 -- ay --version
  l1=$(version_line h8-v1 "$CAND" native)
  l2=$(version_line h8-v2 "$CAND" native)
  exes=$(node "$TOOLS" exes "$root/rustify")
  place="$(wp "$W/bun/bin")\\.rustify\\agent-yes\\bin\\$CAND"
  copies=$(node "$TOOLS" find-exe "$(wp "$W/bun/bin")" ay.exe | tr -d '\r')
  copy=$(printf '%s\n' "$copies" | grep -iF "$place\\commands-" | head -n 1)
  incache=$(node "$TOOLS" find-exe "$cache" ay.exe | tr '\n' ' ')
  bunx=$(node "$TOOLS" utf16 "$(wp "$W/bun/bin/ay.bunx")")
  [ -z "$l1" ] && WHY+="the 1st ay --version is not native: $(head -c 300 "$W/h8-v1.out" | tr '\n' '|'); "
  [ -z "$l2" ] && WHY+="the 2nd ay --version is not native: $(head -c 300 "$W/h8-v2.out" | tr '\n' '|'); "
  [ -n "$exes" ] && WHY+="<root>\\rustify holds $exes (SPEC 12 item 2: no file that runs inside the package); "
  [ -n "$incache" ] && WHY+="RUSTIFY_CACHE_DIR holds $incache (rule 2: bun's commands directory is not in <cache>); "
  if [ -z "$copy" ]; then
    WHY+="no ay.exe in $place\\commands-<hash>\\ (copies of ay.exe below bun's shims: ${copies:-none}); "
  else
    local cdir hash
    cdir=$(dirname "$(cygpath -u "$copy")")
    hash=${cdir##*/commands-}
    printf '%s' "$hash" | grep -qE '^[0-9a-f]{12}$' || WHY+="the directory's name is commands-$hash, not commands-<12 hex digits>; "
    rec=$(node "$TOOLS" text "$(wp "$cdir/package-root")")
    if [ "$(printf '%s' "$rec" | tr 'A-Z/' 'a-z\\')" != "$(printf '%s' "$root" | tr 'A-Z/' 'a-z\\')" ]; then
      WHY+="the record package-root beside the copy reads '${rec:-nothing}', not $root; "
    fi
    printf '%s' "$bunx" | grep -qiF "commands-$hash" || WHY+="ay.bunx does not name the copy (it reads: $(printf '%s' "$bunx" | head -c 200)); "
  fi
  if [ -z "$WHY" ]; then
    report PASS H8 "BUN_INSTALL on $bundrive:, RUSTIFY_CACHE_DIR on $other:. SPEC 12 item 2 under launcher v5 rule 2: the copy is beside bun's shims, its designed place under bun on Windows: $copy, with package-root naming the package, and ay.bunx names it; RUSTIFY_CACHE_DIR holds no copy; <root>\\rustify holds no .exe; \`$l2\` on the first run and the next"
  else
    report FAIL H8 "$WHY"
  fi
  rm -rf "$(cygpath -u "$cache")"
  unset AGENT_YES_NO_UPDATE RUSTIFY_CACHE_DIR
  endsection
}
if [ $WIN = 1 ] && [ $MANAGER = bun ]; then
  if [ $HAS_BUILD = 1 ]; then h8; else report N/A H8 "no build for $KEY: there is no binary to copy, so SPEC 12 item 2 has nothing to place"; fi
fi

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
if [ $WIN = 1 ] && [ $MANAGER = npm ] && [ $HAS_BUILD = 0 ]; then
  report N/A "H9 (Ctrl+C)" "no build for $KEY: npm's own ay.cmd starts the JavaScript; there is no rewritten .cmd to check"
  report N/A "H9 (re-launch)" "no build for $KEY: npm's own ay.cmd starts the JavaScript; there is no rewritten .cmd to check"
elif [ $WIN = 1 ] && [ $MANAGER = npm ]; then
  h9c h9c-control control 0
  K_UP=$C_UP K_STOPPED=$C_STOPPED K_PROMPT=$C_PROMPT
  h9c h9c-base "$LATEST" 18761
  B_UP=$C_UP B_STOPPED=$C_STOPPED B_PROMPT=$C_PROMPT B_LAST=$C_LAST
  h9c h9c-beta "$CAND" 18762
  CONTROL="control batch file: stopped $K_STOPPED, 'Terminate batch job' $K_PROMPT; today's agent-yes@$LATEST: up $B_UP, stopped $B_STOPPED, 'Terminate batch job' $B_PROMPT"
  if [ $C_UP != yes ]; then
    report FAIL "H9 (Ctrl+C)" "ay serve of $CAND did not answer on its port within 90 s ($C_LAST)"
  elif [ "$K_STOPPED$K_PROMPT" != yesyes ]; then
    report SKIP "H9 (Ctrl+C)" "the method does not see cmd.exe's question in the control case ($CONTROL); $CAND: stopped $C_STOPPED, 'Terminate batch job' $C_PROMPT, last line: $C_LAST"
  elif [ $C_STOPPED != yes ]; then
    report FAIL "H9 (Ctrl+C)" "Ctrl+C ($C_SENT) did not stop ay serve of $CAND ($CONTROL); window: $(printf '%s' "$C_SCREEN" | grep -v '^$' | tail -n 3 | tr '\n' '|')"
  elif [ $C_PROMPT = yes ]; then
    report FAIL "H9 (Ctrl+C)" "after Ctrl+C in ay serve of $CAND cmd.exe asks 'Terminate batch job (Y/N)?' ($CONTROL); window ends: $(printf '%s' "$C_SCREEN" | grep -v '^$' | tail -n 3 | tr '\n' '|')"
  elif [ -n "$C_ERRORS" ]; then
    report FAIL "H9 (Ctrl+C)" "an error line after Ctrl+C: $C_ERRORS"
  elif [ "${C_LAST#the prompt}" = "$C_LAST" ]; then
    report FAIL "H9 (Ctrl+C)" "the window did not return to the prompt; its last line: $(printf '%s' "$C_LAST" | sed -E 's/[A-Za-z0-9_+=-]{24,}/<masked>/g') ($CONTROL)"
  else
    report PASS "H9 (Ctrl+C)" "Ctrl+C stopped ay serve of $CAND: no 'Terminate batch job (Y/N)?', no error line, back at $C_LAST; $CONTROL"
  fi
  h9 h9a "$N1" 18751
  h9 h9b "$LATEST" 18752
fi

# ---------------------------------------------------------------- H6
# The update from a plain stable to the native beta N+1 by the plain
# version's own updater. With oxmgr installed (where it installs: its npm
# package fetches a native build), `ay schedule` of the plain version makes
# one schedule. Then the cache names N+1 and `ay claude` starts: the plain
# JavaScript installs N+1 and restarts (pnpm: from the next start, SPEC 7.9).
# The plain version stored `<bun> <path of ay>` for the schedule (before
# #658 every `ay schedule` did), so the notice of 7.10 must print and name
# it; `ay --version` is native.
H6_OX=""
h6_down() {
  [ -n "$H6_OX" ] || return 0
  local ox=$H6_OX
  H6_OX=""
  tmo 60 "$ox" delete agent-yes-cron-h6 >/dev/null 2>&1
  tmo 60 "$ox" service uninstall >/dev/null 2>&1
  tmo 60 "$ox" daemon stop >/dev/null 2>&1
  if [ $WIN = 1 ]; then taskkill /IM oxmgr.exe /F >/dev/null 2>&1; else pkill -f oxmgr >/dev/null 2>&1; fi
  return 0
}
h6() {
  local check="H6 (plain $PLAIN -> N+1)"
  section "$check"
  fresh h6 profile
  local WHY="" NOTES="" oxdir ox="" oxv="" state SD D root v0 hit=""
  if ! install "agent-yes@$PLAIN"; then
    report FAIL "$check" "the install of agent-yes@$PLAIN failed"
    endsection
    return
  fi
  root=$(pkgroot)
  [ -e "$root/rustify" ] && WHY+="agent-yes@$PLAIN has rustify/: not a plain version; "
  # oxmgr, installed with npm into a prefix of its own.
  mkdir -p "$W/ox"
  oxdir="$W/ox/bin"
  [ $WIN = 1 ] && oxdir="$W/ox"
  if npm install -g --prefix "$(wp "$W/ox")" --allow-scripts=oxmgr oxmgr >"$W/ox.out" 2>&1; then
    export PATH="$oxdir:$PATH"
    oxv=$(tmo 30 oxmgr --version 2>&1 | head -n 1 | tr -d '\r')
    if tmo 30 oxmgr --version >/dev/null 2>&1; then
      ox=$(command -v oxmgr)
      H6_OX=$ox
    fi
  fi
  [ -z "$ox" ] && WHY+="oxmgr does not install on this runner ($(tail -n 3 "$W/ox.out" | tr '\n' '|' | head -c 200)${oxv:+; oxmgr --version: $oxv}): no schedule; "
  ay_run h6-v0 "$W/d" 120 -- ay --version
  v0=$(grep -m1 '^agent-yes v' "$W/h6-v0.out")
  state=$(node "$TOOLS" oxstate | tr -d '\r')
  local e0="" e1="" SCHED0=""
  if [ -n "$ox" ]; then
    # The schedule's first run (at once) must not update: the cache names
    # the plain version, and the oxmgr daemon this starts has
    # AGENT_YES_NO_UPDATE in its environment.
    node "$TOOLS" cache "$HOME" "$PLAIN"
    SD=$(newdir sched)
    AGENT_YES_NO_UPDATE=1 ay_run h6-sched "$W/d" 300 -- "ay schedule 03:00 claude --cwd $(wp "$SD") --name h6"
    [ "$RC" != 0 ] && WHY+="ay schedule of $PLAIN exit $RC: $(grep -v '^$' "$W/h6-sched.out" | tail -n 3 | tr '\n' '|' | head -c 300); "
    if [ ! -f "$( [ $WIN = 1 ] && cygpath -u "$state" || printf '%s' "$state")" ]; then
      # Not where ay reads it (ts/serve.ts oxmgrStatePath): where then?
      local sf
      sf=$(find "$UHOME/AppData" "$UHOME/.oxmgr" "$UHOME/.local" "$UHOME/.config" "$UHOME/Library" -maxdepth 4 -path '*oxmgr*' -name state.json 2>/dev/null | head -n 1)
      NOTES+="oxmgr keeps its state at ${sf:-no state.json found under the home}, not at $state where ay looks for it (ts/serve.ts oxmgrStatePath), so the JavaScript cannot see this schedule; "
      [ -n "$sf" ] && state=$(wp "$sf")
    fi
    e0=$(node "$TOOLS" oxentry "$(wp "$state")" agent-yes-cron-h6)
    echo "the schedule as $PLAIN stored it: $e0"
    case $e0 in *'"found":true'*) ;; *) WHY+="oxmgr's state holds no agent-yes-cron-h6 ($e0); " ;; esac
    local i
    for i in $(seq 1 60); do [ "$(starts "$SD")" -ge 1 ] && break; sleep 1; done
    SCHED0=$(starts "$SD")
    NOTES+="oxmgr $oxv; the schedule's first run started the agent $SCHED0 time(s); "
  fi
  node "$TOOLS" cache "$HOME" "$N1"
  D=$(newdir run)
  RUSTIFY_HANDBACK_TRACE=1 ay_run h6-run "$D" 600 --pty -- ay claude
  local rc=$RC
  grep -qF "Updating $PLAIN → $N1" "$W/h6-run.out" || WHY+="no 'Updating $PLAIN → $N1'; "
  grep -qF "Updated to $N1" "$W/h6-run.out" || WHY+="no 'Updated to $N1'; "
  if [ $MANAGER = pnpm ] && grep -qF "v$N1 runs from the next start" "$W/h6-run.out"; then
    NOTES+="pnpm: no restart, 'v$N1 runs from the next start' (SPEC 7.9); "
  else
    grep -qF "Restarting with v$N1" "$W/h6-run.out" || WHY+="no 'Restarting with v$N1'; "
  fi
  local neednext=no
  if [ $MANAGER = pnpm ] && [ $WIN = 1 ] && [ $HAS_BUILD = 0 ] && ! vge "$PLAIN" "$FIX669" &&
    grep -qF "v$N1 runs from the next start" "$W/h6-run.out" && grep -qE 'PTY spawn failed|Failed to start' "$W/h6-run.out"; then
    # No restart under pnpm: this start goes on in $PLAIN, which cannot
    # start an agent on win32-arm64 (#669). The next start is N+1's.
    NOTES+="this start went on in $PLAIN (no restart under pnpm), which predates #669 and cannot start an agent on $KEY, as expected of it (exit $rc); "
    neednext=yes
  else
    [ "$rc" != 0 ] && WHY+="ay claude exit $rc; "
    if [ "$rc" != 0 ] && [ $WIN = 1 ] && grep -q 'The system cannot find the path specified' "$W/h6-run.out"; then
      WHY+="(after the agent ended, cmd.exe printed '$(grep -m1 -B1 'The system cannot find the path specified' "$W/h6-run.out" | head -n 1 | head -c 80)' and 'The system cannot find the path specified': it went on reading the ay.cmd that the update had rewritten under it, at its old offset; H9 checks this under npm); "
    fi
    [ "$(starts "$D")" != 1 ] && WHY+="ay claude started the stand-in $(starts "$D") times; "
  fi
  root=$(pkgroot)
  local v
  v=$(node "$TOOLS" version "$root")
  [ "$v" != "$N1" ] && WHY+="the installed package is $v, not $N1; "
  local tokind=js
  [ -n "$(platdirs "$root")" ] && tokind=native
  [ $HAS_BUILD = 1 ] && [ $tokind != native ] && WHY+="no platform package after the update; "
  local A
  A=$(newdir after)
  ay_run h6-after-1 "$A" 120 -- ay --version
  ay_run h6-after-2 "$A" 120 -- ay --version
  local a1 a2
  a1=$(version_line h6-after-1 "$N1" "$tokind")
  a2=$(version_line h6-after-2 "$N1" "$tokind")
  if [ $WIN = 0 ] && [ $MANAGER != pnpm ]; then
    [ -z "$a1" ] && WHY+="the 1st ay --version after the update: $(head -c 200 "$W/h6-after-1.out" | tr '\n' '|'); "
  else
    [ -z "$a2" ] && WHY+="the 2nd ay --version after the update: $(head -c 200 "$W/h6-after-2.out" | tr '\n' '|'); "
  fi
  # 7.10: where the notice came, if it came (the restart, or under pnpm the
  # next agent start).
  local marker="$UHOME/.agent-yes/native-migration-1" seen=""
  grep -qF '[agent-yes] ay is a native program now' "$W/h6-run.out" && seen=h6-run
  if { [ -z "$seen" ] && [ ! -e "$marker" ]; } || [ $neednext = yes ]; then
    local D2
    D2=$(newdir next)
    RUSTIFY_HANDBACK_TRACE=1 ay_run h6-next "$D2" 300 --pty -- ay claude
    grep -qF '[agent-yes] ay is a native program now' "$W/h6-next.out" && seen=h6-next
    NOTES+="the next ay claude: hand-back [$(traces h6-next)], exit $RC, $(starts "$D2") agent start(s); "
    if [ $neednext = yes ]; then
      [ "$RC" != 0 ] && WHY+="the next ay claude (on $N1) exit $RC; "
      [ "$(starts "$D2")" != 1 ] && WHY+="the next ay claude (on $N1) started the stand-in $(starts "$D2") times; "
    fi
  fi
  [ -e "$marker" ] || WHY+="no ~/.agent-yes/native-migration-1 after the update and the next start (7.10 did not run); "
  if [ -n "$ox" ]; then
    e1=$(node "$TOOLS" oxentry "$(wp "$state")" agent-yes-cron-h6)
    echo "the schedule now: $e1"
    # ay itself must see the schedule, not only this check's own reading of
    # oxmgr's state (tools.mjs oxstate): `ay schedule list` of N+1 (oxmgr's
    # list through ay), and the function of N+1's own JavaScript that reads
    # oxmgr's state file, storedSchedules in ts/schedule.ts, which the notice
    # of 7.10 uses (where ts/serve.ts oxmgrStatePath looks: on Windows
    # %LOCALAPPDATA%\oxmgr, #674). Names only are printed.
    AGENT_YES_NO_UPDATE=1 ay_run h6-list "$W/d" 180 -- "ay schedule list"
    local lrc=$RC sts
    if grep -q 'agent-yes-cron-h6' "$W/h6-list.out"; then
      NOTES+="ay schedule list (exit $lrc) lists agent-yes-cron-h6; "
    else
      WHY+="ay schedule list of $N1 (exit $lrc) does not list agent-yes-cron-h6: $(grep -v '^$' "$W/h6-list.out" | tr -d '\r' | head -n 8 | tr '\n' '|' | head -c 400); "
    fi
    # The published package bundles ts/ into dist/ (ts/serve.ts imports
    # ../agent-yes.config.ts, which it does not ship): the chunk of
    # ts/schedule.ts is dist/schedule-<hash>.js, which exports storedSchedules.
    local chunk rootu=$root
    [ $WIN = 1 ] && rootu=$(cygpath -u "$root")
    chunk=$(grep -l 'export {[^}]*storedSchedules' "$rootu"/dist/schedule-*.js 2>/dev/null | head -n 1)
    if [ -z "$chunk" ]; then
      sts="no dist/schedule-*.js exporting storedSchedules in $N1"
    else
      sts=$(H6_JS="$(wp "$chunk")" AGENT_YES_NO_UPDATE=1 tmo 60 bun -e '
        const { pathToFileURL } = require("node:url");
        const s = await import(pathToFileURL(process.env.H6_JS).href);
        console.log("H6-STORED " + JSON.stringify({ names: (await s.storedSchedules()).map((e) => e.name) }));
      ' 2>&1 | tr -d '\r')
      sts=$(printf '%s\n' "$sts" | grep -m1 '^H6-STORED ' | sed 's/^H6-STORED //' || true)
      [ -z "$sts" ] && sts="bun could not run it: $(H6_JS="$(wp "$chunk")" tmo 60 bun -e 'await import(require("node:url").pathToFileURL(process.env.H6_JS).href)' 2>&1 | tr -d '\r' | grep -v '^$' | head -n 3 | tr '\n' '|')"
    fi
    echo "storedSchedules of $N1's JavaScript: $sts"
    case $sts in
      *'"names":['*'"agent-yes-cron-h6"'*) NOTES+="storedSchedules of $N1's JavaScript (ts/schedule.ts, in dist/$(basename "${chunk:-schedule-?.js}"), what 7.10 reads at ts/serve.ts oxmgrStatePath) has agent-yes-cron-h6; " ;;
      *) WHY+="storedSchedules of $N1's JavaScript (ts/schedule.ts, in dist/$(basename "${chunk:-schedule-?.js}"), what 7.10 reads at ts/serve.ts oxmgrStatePath) does not have agent-yes-cron-h6: ${sts:0:300}; " ;;
    esac
    case $e0 in
      *'"found":true'*)
        # A schedule that $PLAIN made stores <bun> <path of ay>: the notice of
        # 7.10 must name it (ts/nativeMigration.ts staleScheduleLines).
        local nhead="[agent-yes] ay is a native program now. Check what was set up before that:"
        local nline="[agent-yes]   schedule agent-yes-cron-h6 still starts ay through bun and no longer runs: remove it with \"ay schedule remove h6\" and make it again with \"ay schedule\" (that runs it once at once)"
        if [ -n "$seen" ] && grep -qF "$nhead" "$W/$seen.out" && grep -qF "$nline" "$W/$seen.out"; then
          hit="the notice of 7.10 printed, with its line for agent-yes-cron-h6 ($seen)"
        else
          WHY+="the notice of 7.10 did not name the schedule (notice seen: ${seen:-no}; $(grep -h 'agent-yes\]' "$W/h6-run.out" "$W/h6-next.out" 2>/dev/null | tr -d '\r' | head -n 4 | tr '\n' '|' | head -c 400); stored before the update: $e0; now: $e1"
          [ "$SCHED0" = 0 ] && WHY+="; the schedule did not run on $PLAIN either, its first run started no agent: what $PLAIN stored for bun to run is $(node "$TOOLS" kind "$(node "$TOOLS" field "$e0" firstPath)")"
          WHY+="); "
        fi
        ;;
    esac
  fi
  if [ -z "$WHY" ]; then
    report PASS "$check" "$PLAIN (\`$v0\`) updated itself to $N1 and restarted; ${hit:+$hit; }then \`${a1:-$a2}\`${NOTES:+; ${NOTES%; }}"
  else
    report FAIL "$check" "$WHY${NOTES:+ notes: ${NOTES%; }}"
  fi
  h6_down
  endsection
}
# Whatever stops the script, the services of H4 and H6 go.
trap '{ type h4_down && h4_down; type h6_down && h6_down; } >/dev/null 2>&1' EXIT
if [ "$KEY" = win32-arm64 ]; then
  report N/A "H6 (plain $PLAIN -> N+1)" "oxmgr does not install on $KEY (its npm package: Unsupported platform: win32/arm64), so no schedule can be made, and the notice of 7.10 that H6 is about has nothing to name"
else
  h6
fi

# ---------------------------------------------------------------- H4
# `ay serve install`, then a spawn from the console (POST /api/spawn, as the
# console's spawn button sends it). The service is a real one of this
# throwaway runner: ay picks the manager and bootstraps it as for a user
# (oxmgr on Linux and macOS, pm2 on Windows), and `ay serve uninstall` takes it
# away at the end (and at the script's exit, should a check stop in between).
#
# On Windows the SPEC's case is a service whose PATH has no bun (4.4,
# candidate 3). bun.exe is where a user's install has it: beside bun's shims
# (<BUN_INSTALL>\bin) under bun, and in ~\.bun\bin (bun's own installer)
# under npm and pnpm. After the install and a first spawn, the pm2 daemon and
# the service are started again from an environment whose PATH has no
# directory holding a bun and without BUN_INSTALL; then the console spawns
# once more. The stand-in records where bun is on its PATH (positions only).
H4PORT=18771
H4_HOME="" H4_MGR="" H4_HIDDEN="" H4_HIDDEN2=""
h4_unhide() { # put each bun.exe back where H4 moved it aside
  local f
  for f in "$H4_HIDDEN" "$H4_HIDDEN2"; do
    [ -n "$f" ] && [ -e "$f.h4-aside" ] && mv -f "$f.h4-aside" "$f"
  done
  H4_HIDDEN="" H4_HIDDEN2=""
}
h4_down() { # best effort: take H4's service and its manager away
  h4_unhide
  [ -n "$H4_HOME" ] || return 0
  local h=$H4_HOME
  H4_HOME=""
  echo "--- H4 cleanup: ay serve uninstall, then the managers' daemons"
  (cd "$W/d" 2>/dev/null; node "$RUN" --quiet --out "$(wp "$WORK/h4-cleanup.out")" --timeout 180 -- "ay serve uninstall") >/dev/null 2>&1
  mask <"$WORK/h4-cleanup.out" | tail -n 5
  if [ $WIN = 1 ]; then
    [ -n "${H4_PM2:-}" ] && [ -f "$H4_PM2" ] && tmo 60 node "$H4_PM2" kill >/dev/null 2>&1
    taskkill /IM oxmgr.exe /F >/dev/null 2>&1
  else
    local ox
    ox=$(command -v oxmgr 2>/dev/null || echo "$h/bun/bin/oxmgr")
    [ -x "$ox" ] && { tmo 60 "$ox" service uninstall >/dev/null 2>&1; tmo 60 "$ox" daemon stop >/dev/null 2>&1; }
    pkill -f 'oxmgr' >/dev/null 2>&1
    pkill -f 'PM2' >/dev/null 2>&1
  fi
  return 0
}

# h4_wait <seconds> <version>: until GET /api/version answers <version>; sets H4_ANS.
h4_wait() {
  local i
  H4_ANS=""
  for i in $(seq 1 "$1"); do
    H4_ANS=$(node "$TOOLS" http GET "http://127.0.0.1:$H4PORT/api/version" "$H4_TOKEN")
    case $H4_ANS in "200 "*"\"$2\""*) return 0 ;; esac
    sleep 1
  done
  return 1
}
# h4_spawn <dir>: the console's spawn of claude in <dir>, then up to 120 s for
# the stand-in to start there. Sets H4_SPAWN (the answer) and H4_STARTS.
h4_spawn() {
  local i
  H4_SPAWN=$(node "$TOOLS" http POST "http://127.0.0.1:$H4PORT/api/spawn" "$H4_TOKEN" "$(wp "$1")")
  echo "spawn: ${H4_SPAWN%% *}"
  H4_STARTS=0
  case $H4_SPAWN in 200*) ;; *) return 1 ;; esac
  for i in $(seq 1 120); do
    H4_STARTS=$(starts "$1")
    [ "$H4_STARTS" -ge 1 ] && return 0
    sleep 1
  done
  return 1
}
h4() {
  section "H4: ay serve install, then a spawn from the console"
  fresh h4 profile
  export AGENT_YES_NO_UPDATE=1
  # bun's global bin is on a user's PATH whatever installed agent-yes: ay
  # bootstraps the manager there (\`bun add -g\`, ts/serve.ts installerArgv).
  [ $MANAGER != bun ] && export PATH="$PATH:$W/bun/bin"
  local WHY="" NOTES="" f bunexe
  # The console's spawn takes its environment from a login shell on Linux
  # and macOS (freshAgentEnv in ts/serve.ts): the stand-in stays first there.
  if [ $WIN = 0 ]; then
    for f in .profile .bash_profile .bashrc .zprofile .zshrc; do
      printf 'export PATH="%s:$PATH"\n' "$WORK/bin" >"$UHOME/$f"
    done
  fi
  if [ $WIN = 1 ]; then
    bunexe=$(cygpath -u "$(bun -p process.execPath | tr -d '\r')")
    if [ $MANAGER = bun ]; then
      mkdir -p "$W/bun/bin" && cp "$bunexe" "$W/bun/bin/bun.exe"
    elif [ ! -e "$UHOME/.bun/bin/bun.exe" ]; then
      mkdir -p "$UHOME/.bun/bin" && cp "$bunexe" "$UHOME/.bun/bin/bun.exe"
    fi
  fi
  if ! install "agent-yes@$CAND"; then
    report FAIL H4 "the install of agent-yes@$CAND failed"
    unset AGENT_YES_NO_UPDATE
    endsection
    return
  fi
  # The cache names the installed version: no daemon or agent updates.
  node "$TOOLS" cache "$HOME" "$CAND"
  H4_TOKEN=$(wp "$UHOME/.agent-yes/.serve-token")
  H4_HOME=$W
  ay_run h4-install "$W/d" 600 --quiet -- "ay serve install --port $H4PORT"
  local irc=$RC
  echo "--- [h4-install] output (masked):"
  mask <"$W/h4-install.out"
  H4_MGR=$(grep -oE "as a daemon via (oxmgr|pm2)" "$W/h4-install.out" | head -n 1 | sed 's/.* //')
  [ $irc != 0 ] && WHY+="ay serve install exit $irc: $(mask <"$W/h4-install.out" | grep -v '^$' | tail -n 3 | tr '\n' '|'); "
  [ -z "$H4_MGR" ] && WHY+="ay serve install did not say which manager holds the daemon; "
  local prog=""
  if [ "$H4_MGR" = oxmgr ]; then
    prog=$(node "$TOOLS" oxentry "$(node "$TOOLS" oxstate | tr -d '\r')" agent-yes)
  elif [ "$H4_MGR" = pm2 ]; then
    H4_PM2=$(wp "$W/bun/install/global/node_modules/pm2/bin/pm2")
    [ -f "$(cygpath -u "$H4_PM2" 2>/dev/null || echo "$H4_PM2")" ] || H4_PM2=""
    if [ -n "$H4_PM2" ]; then
      tmo 60 node "$H4_PM2" jlist >"$W/pm2-1.json" 2>/dev/null
      prog=$(node "$TOOLS" pm2entry "$(wp "$W/pm2-1.json")" agent-yes)
    fi
  fi
  echo "registered with $H4_MGR: $prog"
  if [ -z "$WHY" ]; then
    h4_wait 120 "$CAND" || WHY+="the daemon did not answer v$CAND on port $H4PORT within 120 s (last: ${H4_ANS:0:120}); "
  fi
  local D1 D2
  D1=$(newdir console1)
  if [ -z "$WHY" ]; then
    if h4_spawn "$D1"; then
      NOTES+="the 1st spawn started the agent ($(node "$TOOLS" standin "$(wp "$D1")")); "
    else
      WHY+="the console's spawn: ${H4_SPAWN:0:200}; the stand-in started $H4_STARTS times within 120 s; "
      case $H4_SPAWN in *"cannot locate the agent-yes executable"*)
        WHY+="(the Rust serve daemon, ayrs, looks for ay.exe or agent-yes.exe beside itself and on PATH, rs/src/serve/control.rs ay_bin; this install has $(ls "$(dirname "$(command -v ay)")" | grep -iE '^(ay|agent-yes)(\.[a-z]+)?$' | tr '\n' ' ')there) " ;;
      esac
    fi
  fi
  if [ -z "$WHY" ] && [ $WIN = 1 ]; then
    if [ "$H4_MGR" != pm2 ] || [ -z "$H4_PM2" ]; then
      WHY+="the daemon is held by ${H4_MGR:-nothing} ($H4_PM2): the check restarts it without bun only under pm2; "
    else
      # PATH without a directory that holds a bun, BUN_INSTALL unset.
      local e clean="" IFS_OLD=$IFS
      IFS=:
      for e in $PATH; do
        [ -z "$e" ] && continue
        [ -e "$e/bun.exe" ] || [ -e "$e/bun.cmd" ] || [ -e "$e/bun" ] || clean+="${clean:+:}$e"
      done
      IFS=$IFS_OLD
      echo "--- the service again, from a PATH with no bun and without BUN_INSTALL"
      # pm2 keeps each app's environment from its registration, BUN_INSTALL
      # with it: save, stop pm2, take BUN_INSTALL out of its dump, and start
      # it again (resurrect) from this environment. Under bun, bun's own
      # ~/.bun/bin/bun.exe (setup-bun's) is moved aside meanwhile, so that
      # neither candidate 1 nor 2 of SPEC 4.4 can find a bun, and only
      # candidate 3 (bun's global layout beside the package) is left.
      local dump="${PM2_HOME:-$UHOME/.pm2}/dump.pm2" stripped
      tmo 90 node "$H4_PM2" save --force >"$W/h4-pm2.out" 2>&1
      tmo 90 node "$H4_PM2" kill >>"$W/h4-pm2.out" 2>&1
      stripped=$(node "$TOOLS" pm2strip "$(wp "$dump")" BUN_INSTALL 2>&1)
      echo "BUN_INSTALL taken out of pm2's dump: $stripped place(s)"
      H4_HIDDEN=""
      if [ $MANAGER = bun ] && [ -e "$UHOME/.bun/bin/bun.exe" ]; then
        mv "$UHOME/.bun/bin/bun.exe" "$UHOME/.bun/bin/bun.exe.h4-aside" && H4_HIDDEN="$UHOME/.bun/bin/bun.exe"
      fi
      echo "~/.bun/bin/bun.exe: $( [ -n "$H4_HIDDEN" ] && echo 'moved aside' || { [ -e "$UHOME/.bun/bin/bun.exe" ] && echo present || echo absent; })"
      (export PATH="$clean"; unset BUN_INSTALL; tmo 90 node "$H4_PM2" resurrect; tmo 90 node "$H4_PM2" restart agent-yes --update-env) >>"$W/h4-pm2.out" 2>&1
      mask <"$W/h4-pm2.out" | grep -iE 'error|restart|resurrect|kill' | head -n 10
      tmo 60 node "$H4_PM2" jlist >"$W/pm2-2.json" 2>/dev/null
      local after
      after=$(node "$TOOLS" pm2entry "$(wp "$W/pm2-2.json")" agent-yes)
      echo "pm2 entry now: $after"
      case $after in *'"bunAt":[]'*) ;; *) WHY+="the method: pm2's entry still has bun on its PATH ($after); " ;; esac
      case $after in *'"bunInstall":false'*) ;; *) WHY+="the method: pm2's entry still has BUN_INSTALL ($after); " ;; esac
      if [ -z "$WHY" ]; then
        h4_wait 120 "$CAND" || WHY+="the service without bun on its PATH and without BUN_INSTALL did not answer v$CAND within 120 s (last: ${H4_ANS:0:120}); "
      fi
      if [ -z "$WHY" ]; then
        D2=$(newdir console2)
        : >"$D2/chain"
        if h4_spawn "$D2"; then
          local s2
          s2=$(node "$TOOLS" standin "$(wp "$D2")")
          echo "the 2nd spawn's agent: $s2"
          case $s2 in *'"bunInstall":false'*) ;; *) WHY+="the agent of the 2nd spawn still had BUN_INSTALL ($s2); " ;; esac
          if [ -z "$WHY" ]; then
            # Which candidate of SPEC 4.4 found the bun: the native ay (in its
            # commands directory) started bun.exe from the place the chain
            # names, with no bun on PATH and no BUN_INSTALL. The agent's own
            # PATH does not show it (the daemon's spawn gives the agent no bun
            # directory), so the stand-in reads its chain of processes.
            # Under bun, with ~/.bun/bin/bun.exe moved aside: candidate 3, the
            # bun of bun's global layout beside the package (what SPEC H4
            # asks). Under npm and pnpm there is no bun's global layout, so
            # candidate 3 cannot apply; bun.exe is in ~/.bun/bin, where bun's
            # own installer (and setup-bun on this runner) puts it: candidate 2
            # (candidate 4 is npm's prefix, which holds no bun here).
            local want cand gbun
            if [ $MANAGER = bun ]; then
              want='"bun.exe:bun-global","ay.exe:commands"' cand="candidate 3 of SPEC 4.4 (bun's global layout beside the package)" gbun="$W/bun/bin/bun.exe"
            else
              want='"bun.exe:home","ay.exe:commands"' cand="candidate 2 of SPEC 4.4 (~/.bun/bin, setup-bun's bun; candidate 3 is bun's global layout, which $MANAGER does not have)" gbun="$UHOME/.bun/bin/bun.exe"
            fi
            case $s2 in
              *"$want"*) ;;
              *) WHY+="the agent was not started by bun.exe of $cand from the native ay: chain $s2; " ;;
            esac
            # The control: without that bun.exe the console's spawn must not
            # start the agent, and the reason must be the hand-back finding no
            # bun (SPEC 4.4: "Nothing found: ... on Windows the helper's line,
            # 1"). The daemon gives the agent no stdout or stderr
            # (rs/src/serve/control.rs agent_command), so the same start is
            # run once more by hand in the control's environment (the PATH and
            # the missing BUN_INSTALL of the service, the same bun.exe moved
            # aside) with its stderr read; and the daemon's own log (pm2's)
            # must show no failed spawn.
            local D3 D4 s3 s4 drc plog="${PM2_HOME:-$UHOME/.pm2}/logs" l0e=0 l0o=0 dlog
            [ -f "$plog/agent-yes-error.log" ] && l0e=$(wc -c <"$plog/agent-yes-error.log" | tr -d ' ')
            [ -f "$plog/agent-yes-out.log" ] && l0o=$(wc -c <"$plog/agent-yes-out.log" | tr -d ' ')
            if [ -z "$WHY" ] && [ -e "$gbun" ] && mv "$gbun" "$gbun.h4-aside"; then
              H4_HIDDEN2=$gbun
              D3=$(newdir console3)
              H4_SPAWN=$(node "$TOOLS" http POST "http://127.0.0.1:$H4PORT/api/spawn" "$H4_TOKEN" "$(wp "$D3")")
              sleep 45
              s3=$(starts "$D3")
              echo "the control spawn without that bun.exe: ${H4_SPAWN%% *}, the agent started $s3 time(s)"
              dlog=$( { [ -f "$plog/agent-yes-error.log" ] && tail -c +$((l0e + 1)) "$plog/agent-yes-error.log"; [ -f "$plog/agent-yes-out.log" ] && tail -c +$((l0o + 1)) "$plog/agent-yes-out.log"; } 2>/dev/null | tr -d '\r' | mask)
              echo "--- the daemon's log since the control spawn:"
              printf '%s\n' "$dlog" | tail -n 15
              D4=$(newdir console4)
              (
                export PATH="$clean:$W/bun/bin" RUSTIFY_HANDBACK_TRACE=1
                unset BUN_INSTALL
                ay_run h4-ctl-direct "$D4" 120 -- ay claude
                echo "$RC" >"$W/h4-ctl-direct.rc"
              )
              drc=$(cat "$W/h4-ctl-direct.rc" 2>/dev/null)
              s4=$(starts "$D4")
              mv -f "$gbun.h4-aside" "$gbun" && H4_HIDDEN2=""
              echo "--- [h4-ctl-direct] output:"
              tr -d '\r' <"$W/h4-ctl-direct.out" | mask | tail -n 10
              case ${H4_SPAWN:0:3} in 200) ;; *) WHY+="the control: the console's spawn answered ${H4_SPAWN:0:200}, not 200, so its failure is the daemon's, not the hand-back's; " ;; esac
              [ "$s3" != 0 ] && WHY+="the control: with that bun.exe moved aside the console's spawn still started the agent ($s3), so another bun was found; "
              if printf '%s\n' "$dlog" | grep -iE 'ay-spawn-hidden.*fail|spawn.*(fail|error)|could not start|cannot locate' >/dev/null; then
                WHY+="the control: the daemon's log has a failed spawn: $(printf '%s\n' "$dlog" | grep -iE 'ay-spawn-hidden.*fail|spawn.*(fail|error)|could not start|cannot locate' | head -n 2 | tr '\n' '|' | head -c 300); "
              fi
              local reason
              reason=$(tr -d '\r' <"$W/h4-ctl-direct.out" | grep -m1 -E '^cannot run .*bun was not found in PATH')
              if [ "$(traces h4-ctl-direct)" = windows ] && [ -n "$reason" ] && [ "$drc" = 1 ] && [ "$s4" = 0 ]; then
                NOTES+="control: with that bun.exe moved aside the 3rd spawn (${H4_SPAWN:0:3}) started no agent in 45 s and the daemon's log has no failed spawn; the same start by hand in the control's environment: hand-back [windows], then '$(printf '%s' "$reason" | sed -E 's#cannot run [^:]*(:[^:]*)?: #cannot run <entry>: #')', exit 1, no agent: no bun found; "
              else
                WHY+="the control: the same start by hand in the control's environment did not end as the hand-back finding no bun (expected 'agent-yes: hand-back: windows', a line 'cannot run …: … bun was not found in PATH' and exit 1): hand-back [$(traces h4-ctl-direct)], exit $drc, $s4 agent start(s), output $(tr -d '\r' <"$W/h4-ctl-direct.out" | grep -v '^$' | mask | tail -n 4 | tr '\n' '|' | head -c 400); "
              fi
            elif [ -z "$WHY" ]; then
              WHY+="the control: $gbun is not there to move aside; "
            fi
          fi
          [ -z "$WHY" ] && NOTES+="restarted from a PATH with no bun and without BUN_INSTALL (pm2's entry: $after${H4_HIDDEN:+; ~/.bun/bin/bun.exe moved aside}), it answered and the 2nd spawn started the agent ($s2: the chain is the agent's processes from its parent up, bun.exe started by the native ay.exe of the commands directory: $cand); "
        else
          WHY+="the service without bun on its PATH and without BUN_INSTALL: the console's spawn: ${H4_SPAWN:0:200}; the stand-in started $H4_STARTS times within 120 s; "
        fi
      fi
      h4_unhide
    fi
  fi
  # The end: the service goes.
  ay_run h4-uninstall "$W/d" 180 --quiet -- "ay serve uninstall"
  local urc=$RC
  mask <"$W/h4-uninstall.out" | tail -n 5
  H4_HOME=""
  [ $urc != 0 ] && NOTES+="ay serve uninstall exit $urc; "
  sleep 3
  case $(node "$TOOLS" http GET "http://127.0.0.1:$H4PORT/api/version" "$H4_TOKEN") in 200*) NOTES+="the daemon still answered after ay serve uninstall; " ;; esac
  if [ $WIN = 1 ]; then
    [ -n "${H4_PM2:-}" ] && tmo 60 node "$H4_PM2" kill >/dev/null 2>&1
  else
    [ -x "$W/bun/bin/oxmgr" ] && tmo 60 "$W/bun/bin/oxmgr" service uninstall >/dev/null 2>&1
    # oxmgr's daemon holds its port; the next oxmgr (the control's) needs it.
    pkill -f "$W/" >/dev/null 2>&1
    sleep 2
  fi
  if [ -n "$WHY" ]; then
    case $prog in *'"first":"agent-yes.js"'*) ;; *)
      local fp
      fp=$(node "$TOOLS" field "$prog" firstPath)
      [ -n "$fp" ] && NOTES+="what the daemon was registered to give bun to run is $(node "$TOOLS" kind "$fp"); "
      ;;
    esac
    section "H4 control: plain $LATEST"
    h4ctl "$LATEST" >"$WORK/h4ctl.out" 2>&1
    cat "$WORK/h4ctl.out"
    endsection
    NOTES+="$(cat "$WORK/h4ctl.note")"
  fi
  if [ -z "$WHY" ]; then
    report PASS H4 "ay serve install: the daemon via $H4_MGR (registered: $prog) answered v$CAND; ${NOTES%; }"
  else
    report FAIL H4 "$WHY${NOTES:+ notes: ${NOTES%; }}"
  fi
  unset AGENT_YES_NO_UPDATE
  endsection
}
# h4ctl <plain version>: the same \`ay serve install\` from plain <version>
# under this manager, for a failed H4: is it there on plain stable too?
# Prints one note; the service goes again.
h4ctl() {
  local base=$1 irc ans prog i sp st C
  : >"$WORK/h4ctl.note"
  (
    fresh h4ctl profile
    export AGENT_YES_NO_UPDATE=1
    [ $MANAGER != bun ] && export PATH="$PATH:$W/bun/bin"
    install "agent-yes@$base" || { echo "control: the install of plain $base failed; " >"$WORK/h4ctl.note"; exit 0; }
    node "$TOOLS" cache "$HOME" "$base"
    ay_run h4ctl-install "$W/d" 600 --quiet -- "ay serve install --port 18772"
    irc=$RC
    mask <"$W/h4ctl-install.out" | tail -n 25
    prog=$(node "$TOOLS" oxentry "$(node "$TOOLS" oxstate | tr -d '\r')" agent-yes)
    ans=""
    for i in $(seq 1 90); do
      ans=$(node "$TOOLS" http GET "http://127.0.0.1:18772/api/version" "$(wp "$UHOME/.agent-yes/.serve-token")")
      case $ans in "200 "*) break ;; esac
      sleep 1
    done
    sp="" st=0
    C=$(newdir ctl)
    case $ans in
      "200 "*)
        sp=$(node "$TOOLS" http POST "http://127.0.0.1:18772/api/spawn" "$(wp "$UHOME/.agent-yes/.serve-token")" "$(wp "$C")")
        for i in $(seq 1 90); do st=$(starts "$C"); [ "$st" -ge 1 ] && break; sleep 1; done
        ;;
    esac
    ay_run h4ctl-uninstall "$W/d" 180 --quiet -- "ay serve uninstall"
    if [ $WIN = 1 ]; then
      [ -f "$W/bun/install/global/node_modules/pm2/bin/pm2" ] && tmo 60 node "$(wp "$W/bun/install/global/node_modules/pm2/bin/pm2")" kill >/dev/null 2>&1
    else
      [ -x "$W/bun/bin/oxmgr" ] && tmo 60 "$W/bun/bin/oxmgr" service uninstall >/dev/null 2>&1
      pkill -f "$W/" >/dev/null 2>&1
    fi
    case $ans in
      "200 "*) echo "control: plain $base under $MANAGER, the same way: install exit $irc, the daemon answered (${ans:0:60}), the console's spawn: ${sp:0:100}, the agent started $st time(s)$( [ "$st" -ge 1 ] && echo ": so this is not on plain stable" || echo ": there on plain stable too"); " ;;
      *) echo "control: plain $base under $MANAGER, the same way: install exit $irc ($(mask <"$W/h4ctl-install.out" | grep -v '^$' | tail -n 3 | tr '\n' '|' | head -c 300)), the daemon did not answer within 90 s (${ans:0:60}; registered: $prog): there on plain stable too; " ;;
    esac >"$WORK/h4ctl.note"
  )
  cat "$WORK/h4ctl.note"
}
if [ $HAS_BUILD = 0 ]; then
  report N/A H4 "no build for $KEY: ay is the JavaScript here, and H4 is about what the native ay's hand-back finds (SPEC 4.4)"
else
  h4
fi

echo
echo "hand checks done: $FAILS failed"
[ $FAILS = 0 ]
