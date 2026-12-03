#!/usr/bin/env bash
# The pinned read/check is not atomic with later writes. Write failures stay fatal.
set -euo pipefail
script_dir=${BASH_SOURCE[0]%/*}
exec node "$script_dir/beta-compare.mjs" "$@"
