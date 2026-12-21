#!/usr/bin/env bash
# LAB: run lab/9442/last-install.smoke.ts in one disposable node:24-bookworm container.
# Usage: LAB_EXPECT=main|fix|fix2 lab/9442/run-container.sh <built worktree> <output directory>
#   LAB_EXPECT        which prediction table the suite checks: main (the default), fix or fix2
#   <built worktree>  absolute host path to a worktree with installed dependencies and a built CLI (bin/dist/cotal.js)
#   <output directory> host directory that receives the raw per-cell files, tally.txt and run.log
# The worktree is mounted read-only at the same path. /var/lib/cotal-package-update is an empty tmpfs that root chowns to uid 1000.
# The suite runs as uid 1000 with a private 0700 TMPDIR. The container has no network and is removed on exit.
set -euo pipefail

[[ $# -eq 2 ]] || { echo "usage: LAB_EXPECT=main|fix|fix2 $0 <built worktree> <output directory>" >&2; exit 2; }
expect=${LAB_EXPECT:-main}
[[ $expect == main || $expect == fix || $expect == fix2 ]] || { echo "LAB_EXPECT must be main, fix or fix2" >&2; exit 2; }
tree=$(realpath -- "$1")
mkdir -p -- "$2"
out=$(realpath -- "$2")
[[ -f $tree/bin/dist/cotal.js ]] || { echo "not built: $tree/bin/dist/cotal.js is missing" >&2; exit 2; }
[[ -x $tree/node_modules/.bin/tsx ]] || { echo "no dependencies: $tree/node_modules/.bin/tsx is missing" >&2; exit 2; }
[[ -f $tree/lab/9442/last-install.smoke.ts ]] || { echo "no lab suite in $tree" >&2; exit 2; }
# The output directory is written by uid 1000 inside the container.
chmod 0777 -- "$out"

docker run --rm --network none \
  --mount "type=bind,source=$tree,target=$tree,readonly" \
  --mount "type=bind,source=$out,target=/lab-out" \
  --mount "type=tmpfs,target=/var/lib/cotal-package-update,tmpfs-mode=0755" \
  --workdir "$tree" \
  node:24-bookworm \
  bash -euo pipefail -c '
    tree=$1 expect=$2
    chown 1000:1000 /var/lib/cotal-package-update
    [[ -z $(ls -A /var/lib/cotal-package-update) ]] || { echo "the state folder is not empty" >&2; exit 2; }
    private=$(mktemp -d /tmp/lab-9442.XXXXXX)
    chmod 0700 "$private"
    chown 1000:1000 "$private"
    status=0
    setpriv --reuid=1000 --regid=1000 --init-groups --reset-env -- env PATH=/usr/local/bin:/usr/bin:/bin HOME="$private" \
      TMPDIR="$private" LAB_OUT=/lab-out LAB_EXPECT="$expect" "$tree/node_modules/.bin/tsx" "$tree/lab/9442/last-install.smoke.ts" > /lab-out/run.log 2>&1 || status=$?
    echo "suite exit=$status expect=$expect" >> /lab-out/run.log
    rm -rf -- "$private"
    exit "$status"
  ' run-container "$tree" "$expect"
