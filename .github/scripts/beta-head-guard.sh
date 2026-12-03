#!/usr/bin/env bash
# This read/check is not atomic with later writes. Write failures remain fatal.
set -euo pipefail
repository=${1:?Usage: beta-head-guard.sh REPOSITORY SOURCE_SHA}
source_sha=${2:?Usage: beta-head-guard.sh REPOSITORY SOURCE_SHA}
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
[[ $source_sha =~ ^[0-9a-fA-F]{40}$ ]] || { echo "Invalid source SHA" >&2; exit 1; }
max_attempts=5
error_file=$(mktemp)
trap 'rm -f "$error_file"' EXIT

transient_error() {
  grep -Eiq 'HTTP[[:space:]:]+(429|5[0-9][0-9])([^0-9]|$)' "$error_file" ||
    grep -Eiq 'HTTP[[:space:]:]+403([^0-9]|$).*(rate[ -]?limit exceeded|secondary rate[ -]?limit)' "$error_file"
}

for ((attempt=1; attempt<=max_attempts; attempt++)); do
  if main_sha=$(gh api "repos/$repository/commits/main" --jq '.sha' 2>"$error_file"); then
    [[ $main_sha =~ ^[0-9a-fA-F]{40}$ ]] || { echo "Invalid main head response" >&2; exit 1; }
    if [[ $main_sha == "$source_sha" ]]; then
      echo 'proceed=true' >> "$GITHUB_OUTPUT"
    else
      echo "::notice::Beta source $source_sha is superseded by main $main_sha; skipping later beta writes."
      echo 'proceed=false' >> "$GITHUB_OUTPUT"
    fi
    exit 0
  fi
  cat "$error_file" >&2
  if ! transient_error || ((attempt == max_attempts)); then exit 1; fi
  echo "Transient main-head query error; retry $attempt/$max_attempts in 30s" >&2
  sleep 30
done
