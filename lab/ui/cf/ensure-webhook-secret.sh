#!/usr/bin/env bash
set -euo pipefail

# Keep production and staging on one fail-closed implementation. Extra
# arguments select staging's env/config; every Wrangler flag and jq expression
# otherwise stays identical to production.
error_file=$(mktemp "${RUNNER_TEMP:-/tmp}/agent-yes-webhook-secret.XXXXXX")
trap 'rm -f "$error_file"' EXIT

if ! secrets=$(npx --yes wrangler@4 secret list --format json "$@" 2>"$error_file"); then
  cat "$error_file" >&2
  echo "Could not list Worker secrets; refusing to replace an existing webhook key." >&2
  exit 1
fi

if ! jq -e \
  'type == "array" and all(.[]; (type == "object" and (.name | type == "string")))' \
  >/dev/null <<<"$secrets"; then
  echo "wrangler secret list returned invalid JSON; refusing to replace an existing webhook key:" >&2
  printf '%s\n' "$secrets" >&2
  exit 1
fi

if ! jq -e 'any(.[]; .name == "WEBHOOK_SECRET_KEY")' >/dev/null <<<"$secrets"; then
  secret=$(openssl rand -base64 48 | tr -d '\n')
  printf '%s' "$secret" | npx --yes wrangler@4 secret put WEBHOOK_SECRET_KEY "$@"
  unset secret
fi
