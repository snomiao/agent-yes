#!/usr/bin/env bash
# Release jobs must not publish until the dispatched native run succeeds.
set -euo pipefail
run_id=${1:?Usage: wait-native-run.sh RUN_ID}
[[ $run_id =~ ^[0-9]+$ ]] || { echo "Invalid workflow run ID" >&2; exit 1; }
max_attempts=5
error_file=$(mktemp)
trap 'rm -f "$error_file"' EXIT

transient_error() {
  grep -Eiq 'HTTP[[:space:]:]+(429|5[0-9][0-9])([^0-9]|$)' "$error_file" ||
    grep -Eiq 'HTTP[[:space:]:]+403([^0-9]|$).*(rate[ -]?limit exceeded|secondary rate[ -]?limit)' "$error_file"
}

conclusion() {
  local attempt value
  for ((attempt=1; attempt<=max_attempts; attempt++)); do
    if value=$(gh run view "$run_id" --json conclusion --jq '.conclusion' 2>"$error_file"); then
      printf '%s' "$value"
      return 0
    fi
    cat "$error_file" >&2
    if ! transient_error || ((attempt == max_attempts)); then return 1; fi
    echo "Transient native run query error; retry $attempt/$max_attempts in 30s" >&2
    sleep 30
  done
}

for ((attempt=1; attempt<=max_attempts; attempt++)); do
  if gh run watch "$run_id" --exit-status --interval 30 >"$error_file" 2>&1; then
    cat "$error_file"
    break
  else
    watch_status=$?
  fi
  cat "$error_file" >&2
  if ! transient_error; then exit "$watch_status"; fi
  observed=$(conclusion) || exit 1
  case "$observed" in
    success) break ;;
    failure|cancelled|timed_out|action_required|startup_failure|stale|skipped|neutral)
      echo "Native run concluded $observed; refusing publication" >&2
      exit 1 ;;
    ''|null) ;;
    *) echo "Invalid native run conclusion; refusing publication" >&2; exit 1 ;;
  esac
  if ((attempt == max_attempts)); then exit "$watch_status"; fi
  echo "Transient native watch error; retry $attempt/$max_attempts in 30s" >&2
  sleep 30
done

# A successful watch alone is not enough (nor is an empty/malformed response).
final=$(conclusion) || exit 1
if [[ $final != success ]]; then
  echo "Native run conclusion is not success; refusing publication" >&2
  exit 1
fi
