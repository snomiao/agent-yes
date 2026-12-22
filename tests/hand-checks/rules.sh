# The decisions of the hand checks (checks.sh) that depend only on what they
# are given, in a file of their own so that ts/handChecks.spec.ts runs them as
# checks.sh does. Sourced by checks.sh; needs TOOLS (tools.mjs) for vge, and
# FIX669 for h6_old_start_failed.

# vge A B: version A is B or later (semver precedence).
vge() { [ "$(node "$TOOLS" vcmp "$1" "$2")" -ge 0 ]; }

# build_for <key> <the candidate's optionalDependencies, as JSON>: 1 when the
# candidate has a build for the platform <key>, else 0. Every native beta has
# one for the first five. win32-arm64 has one from the release that added its
# build on, whose package names agent-yes-win32-arm64 among its optional
# dependencies; in the betas before it the agent loop runs in the JavaScript.
build_for() {
  case $1 in
    linux-x64 | linux-arm64 | darwin-x64 | darwin-arm64 | win32-x64) echo 1 ;;
    win32-arm64) case $2 in *"\"agent-yes-$1\""*) echo 1 ;; *) echo 0 ;; esac ;;
    *) echo 0 ;;
  esac
}

# h6_old_start_failed <manager> <key> <plain> <n1> <output>: H6's agent start
# (its output in the file <output>) went on in <plain>, the version it started
# in, and failed there as that version is known to. Under pnpm the update does
# not restart ("v<n1> runs from the next start"), so the start that updates is
# <plain>'s to its end. On win32-arm64 a version before #669 ($FIX669) has no
# runner there, and its JavaScript agent loop cannot start an agent beside the
# extensionless shim pnpm writes ("PTY spawn failed"). Judged on <plain> alone,
# not on whether the candidate <n1> has a build: the candidate runs from the
# next start, which checks.sh then checks.
h6_old_start_failed() {
  [ "$1" = pnpm ] && [ "$2" = win32-arm64 ] && ! vge "$3" "$FIX669" &&
    grep -qF "v$4 runs from the next start" "$5" && grep -qE 'PTY spawn failed|Failed to start' "$5"
}
