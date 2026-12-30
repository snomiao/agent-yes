#!/usr/bin/env sh
# Keep machine names and other private names out of this public repository.
#
#   private-names.sh staged           author, staged file names and added lines (pre-commit)
#   private-names.sh message <file>   the commit message (commit-msg)
#   private-names.sh push             every commit about to be published; reads
#                                     git's pre-push ref lines on stdin (pre-push)
#
# Two rules:
#
# 1. No address that names a machine. With no user.email configured, git makes
#    one up from the login and host name (alice@laptop.local), and a squash merge
#    then copies it into a Co-authored-by line on main. This rule is always on.
# 2. No name from your private list: one name per line, `#` starts a comment,
#    matched as a whole word in any letter case. The list lives OUTSIDE the
#    repository, since committing it would publish the names. The default is
#    ~/.config/git/private-names; `git config hooks.privateNames <path>` moves it.
#    Without the file, only rule 1 applies.
#
# Kept out of the hooks themselves so it has a spec (ts/privateNamesHook.spec.ts).
set -e

ZERO=0000000000000000000000000000000000000000
HOST_EMAIL='[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)*([A-Za-z0-9-]+\.(local|lan|home|internal|localdomain|\(none\))|[A-Za-z0-9-]+\.ts\.net)([^A-Za-z0-9.-]|$)'

LIST=$(git config --type=path hooks.privateNames 2>/dev/null || true)
[ -n "$LIST" ] || LIST="${XDG_CONFIG_HOME:-$HOME/.config}/git/private-names"

NAMES=$(mktemp)
FOUND=$(mktemp)
trap 'rm -f "$NAMES" "$FOUND"' EXIT
if [ -f "$LIST" ]; then
  # An empty pattern matches every line, so blank lines must not survive.
  sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$LIST" | grep -v '^$' > "$NAMES" || true
fi

# Both read text on stdin and record offending lines under the label in $1.
check_names() {
  [ -s "$NAMES" ] || { cat > /dev/null; return 0; }
  LC_ALL=C grep -aiwFf "$NAMES" | cut -c1-200 | sed "s|^|  $1: |" >> "$FOUND" || true
}
check_emails() {
  LC_ALL=C grep -aE "$HOST_EMAIL" | cut -c1-200 | sed "s|^|  $1: |" >> "$FOUND" || true
}
check_both() {
  text=$(cat)
  printf '%s\n' "$text" | check_names "$1"
  printf '%s\n' "$text" | check_emails "$1"
}
# Only what a diff adds: removing a name must stay possible. The +++ header
# stays in, so a file NAME is checked as well.
added() { grep -a '^+' || true; }

case "$1" in
  staged)
    { git var GIT_AUTHOR_IDENT; git var GIT_COMMITTER_IDENT; } | check_both "author"
    git diff --cached --no-color --no-ext-diff -U0 --diff-filter=ACMR | added | check_names "staged"
    ;;
  message)
    # Drop comments and the diff `git commit -v` appends; git drops them too.
    sed -e '/^# -* >8 -*$/,$d' -e '/^#/d' "$2" | check_both "message"
    ;;
  push)
    while read -r _local_ref local_sha _remote_ref _remote_sha; do
      [ -n "$local_sha" ] && [ "$local_sha" != "$ZERO" ] || continue
      for commit in $(git rev-list "$local_sha" --not --remotes); do
        short=$(git rev-parse --short "$commit")
        git show -s --format='%an <%ae>%n%cn <%ce>%n%B' "$commit" | check_both "commit $short"
        git show --format= --no-color --no-ext-diff -U0 --diff-filter=ACMR "$commit" | added | check_names "commit $short"
      done
    done
    ;;
  *)
    echo "usage: private-names.sh staged | message <file> | push" >&2
    exit 2
    ;;
esac

if [ -s "$FOUND" ]; then
  echo "[private-names] this repository is public; these lines name a private machine or person:" >&2
  sort -u "$FOUND" | head -n 40 >&2
  echo "[private-names] use a synthetic name (laptop, host-a, alice). For an author address, run:" >&2
  echo "                git config user.email <your GitHub no-reply address>" >&2
  echo "                and amend the commit with --reset-author. Names come from: $LIST" >&2
  exit 1
fi
