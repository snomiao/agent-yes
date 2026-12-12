#!/usr/bin/env bash
# The one piece of code that publishes a packed release (docs/front-door.md):
# the rehearsal (release.yml, job `rehearse`), the pull request's dry run
# (rust-build.yml, job `publish-dry-run`), and later the native beta and the
# stable channel all call it, so each use rehearses the next.
#
#   publish-packed.sh --run <run id> --version <version> --sha <commit>
#                     [--guard-latest] [--dry-run]
#
# <run id> is a run of rust-build.yml that packed the npm packages (artifact
# `npm-dist`); it must have been made from <commit> and packed <version>.
# Needs GH_TOKEN and GITHUB_REPOSITORY; a real publish also needs a job with
# `id-token: write`, node set up with the registry URL, and NODE_AUTH_TOKEN,
# in a run whose own commit (GITHUB_SHA) is <commit>: npm provenance names the
# commit of the run that publishes, and it must be the one that was packed.
# Works in the current directory: npm-dist/ and .rustify/ are made there.
set -euo pipefail

usage() {
  echo "usage: publish-packed.sh --run <run id> --version <version> --sha <commit> [--guard-latest] [--dry-run]" >&2
  exit 2
}
fail() {
  echo "publish-packed: $*" >&2
  exit 1
}

RUN="" VERSION="" SHA="" GUARD=0 DRY=0
while (($#)); do
  case "$1" in
    --run) RUN=${2:-}; shift 2 || usage ;;
    --version) VERSION=${2:-}; shift 2 || usage ;;
    --sha) SHA=${2:-}; shift 2 || usage ;;
    --guard-latest) GUARD=1; shift ;;
    --dry-run) DRY=1; shift ;;
    *) usage ;;
  esac
done
[[ $RUN =~ ^[0-9]+$ ]] || usage
[[ -n $VERSION && -n $SHA ]] || usage
: "${GITHUB_REPOSITORY:?publish-packed: GITHUB_REPOSITORY is not set}"
OUTPUT=${GITHUB_OUTPUT:-/dev/null}
REGISTRY=https://registry.npmjs.org

# 0. A real publish only from a run of the packed commit: provenance names the
# run's commit (1.326.0, published from the run of a push, named a commit two
# before the tag it was built from).
if ((!DRY)) && [[ ${GITHUB_SHA:-} != "$SHA" ]]; then
  fail "this run is at '${GITHUB_SHA:-}', not $SHA: npm provenance would name a commit that was not packed"
fi

# 1. What the run packed.
[[ ! -e npm-dist ]] || fail "npm-dist already exists here"
gh run download "$RUN" --repo "$GITHUB_REPOSITORY" --name npm-dist --dir npm-dist

# 2. The packer of the commit that packed it, not of the branch as it is now:
# rust-build.yml follows rustify's releases/v1, and a newer `pack.mjs publish`
# must not read an older publish.json.
PACKER=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN" \
  --jq '.referenced_workflows[] | select(.path | test("rust-npm-build")) | .sha')
[[ $PACKER =~ ^[0-9a-f]{40}$ ]] || fail "run $RUN names no single rust-npm-build.yml commit (got '${PACKER}')"
echo "packer: snomiao/rustify@$PACKER"
[[ ! -e .rustify ]] || fail ".rustify already exists here"
git init -q .rustify
git -C .rustify fetch -q --depth 1 https://github.com/snomiao/rustify "$PACKER"
git -C .rustify checkout -q FETCH_HEAD

# 3. Checks: the right package, version and commit, and a plan that ends with
# the package users install.
PLAN=npm-dist/publish.json
name=$(jq -r .name "$PLAN")
[[ $name == agent-yes ]] || fail "$PLAN names $name, not agent-yes"
packed=$(jq -r .version "$PLAN")
[[ $packed == "$VERSION" ]] || fail "run $RUN packed $packed, not $VERSION"
jq -e '.publish | length >= 2 and .[-1].dir == "main"' "$PLAN" >/dev/null ||
  fail "$PLAN does not publish the platform builds first and main last"
head=$(gh run view "$RUN" --repo "$GITHUB_REPOSITORY" --json headSha --jq .headSha)
[[ $head == "$SHA" ]] || fail "run $RUN was made from $head, not $SHA"
if (($(jq '.commands | length' "$PLAN") > 0)); then
  launcher=$(jq -r '.rustify.launcher // 0' npm-dist/main/package.json)
  helper=$(jq -r '.rustify.helper["agent-yes-native"] // 0' npm-dist/main/package.json)
  [[ $launcher =~ ^[0-9]+$ ]] && ((launcher >= 5)) || fail "launcher $launcher, 5 or later needed"
  [[ $helper =~ ^[0-9]+$ ]] && ((helper >= 7)) || fail "hand-back helper of agent-yes-native is $helper, 7 or later needed"
fi
echo "checked: agent-yes@$VERSION from run $RUN at $SHA, $(jq '.publish | length' "$PLAN") packages"

# 4. An artifact loses the mode of its files.
shopt -s nullglob
bins=(npm-dist/*/bin/*)
((${#bins[@]} == 0)) || chmod +x "${bins[@]}"

pack() { node .rustify/templates/npm/pack.mjs publish --out npm-dist --registry "$REGISTRY" "$@"; }

# 5. A dry run ends here.
if ((DRY)); then
  pack --dry-run
  exit 0
fi

# 6. Without the guard: the builds, the wait until the registry serves each,
# then the package users install.
if ((!GUARD)); then
  pack --provenance --await-platforms 1800
  echo "published=true" >>"$OUTPUT"
  exit 0
fi

# 7. With the guard, in three moves, so that the check stands directly before
# the package users install: the packer publishes it with `--tag latest`, and
# an older pipeline finishing last must not take `latest` back. A check before
# an act still leaves a window: an older pipeline that passed its check before
# a newer one published publishes after it. release.yml's job settle-latest
# closes it (.github/scripts/settle-latest.mjs).
cp "$PLAN" npm-dist/publish.full.json
jq '.publish |= map(select(.dir != "main"))' npm-dist/publish.full.json >"$PLAN"
pack --provenance --await-platforms 0
mv npm-dist/publish.full.json "$PLAN"
node .rustify/templates/npm/await-registry.mjs --dist npm-dist --registry "$REGISTRY" --only platforms --timeout 1800
LATEST=$(npm view agent-yes dist-tags.latest)
if [[ $(printf '%s\n%s\n' "$LATEST" "$VERSION" | sort -V | tail -n 1) != "$VERSION" ]]; then
  echo "agent-yes@$VERSION is older than latest ($LATEST): not published"
  echo "superseded=true" >>"$OUTPUT"
  exit 0
fi
pack --provenance --await-platforms 0
echo "published=true" >>"$OUTPUT"

# 8. Until the registry lists it: the job settle-latest that follows reads the
# versions npm lists, and must find this one there.
node .rustify/templates/npm/await-registry.mjs --dist npm-dist --registry "$REGISTRY" --only main --timeout 1800
