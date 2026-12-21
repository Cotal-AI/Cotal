#!/usr/bin/env bash
# LAB: run lab/9435/measure.sh in one disposable container per image.
# Usage: lab/9435/run-container.sh <worktree> <output directory> [image ...]
#   <worktree>         host path to a checkout of this lab branch; only its lab/9435 and package-update are read
#   <output directory> receives <image tag>/ with one raw file per row, summary.txt and run.log
#   [image ...]        defaults to fedora:44 and quay.io/centos/centos:stream10
# Each container is removed on exit. The build tools (rpm-build, rpm-sign, createrepo_c, gnupg2) are installed from the image's own
# repositories, so this step needs the network; the measurements themselves use only the local file:// repository.
set -euo pipefail

[[ $# -ge 2 ]] || { echo "usage: $0 <worktree> <output directory> [image ...]" >&2; exit 2; }
tree=$(realpath -- "$1")
mkdir -p -- "$2"
out=$(realpath -- "$2")
shift 2
images=("$@")
(( ${#images[@]} > 0 )) || images=(fedora:44 quay.io/centos/centos:stream10)
worker=desktop/src-tauri/installers/linux-update/package-update
[[ -f $tree/lab/9435/measure.sh && -f $tree/$worker ]] || { echo "no lab or worker in $tree" >&2; exit 2; }

status=0
for image in "${images[@]}"; do
  tag=$(printf '%s' "$image" | tr '/:' '__')
  mkdir -p -- "$out/$tag"
  echo "== $image"
  docker run --rm \
    --mount "type=bind,source=$tree,target=/lab-tree,readonly" \
    --mount "type=bind,source=$out/$tag,target=/lab-out" \
    "$image" \
    bash -euo pipefail -c '
      dnf -y -q install rpm-build rpm-sign createrepo_c gnupg2 > /lab-out/tools.log 2>&1 || { echo "tool install failed" >&2; exit 3; }
      if [[ $(readlink -f "$(command -v dnf)") == */dnf5 ]]; then
        dnf -y -q install "dnf5-command(versionlock)" >> /lab-out/tools.log 2>&1 || dnf -y -q install dnf5-plugins >> /lab-out/tools.log 2>&1 || :
      else
        dnf -y -q install "dnf-command(versionlock)" >> /lab-out/tools.log 2>&1 || :
      fi
      bash /lab-tree/lab/9435/measure.sh /lab-tree/'"$worker"' /lab-out > /lab-out/run.log 2>&1
    ' || status=$?
  echo "   exit=$status (log: $out/$tag/run.log, summary: $out/$tag/summary.txt)"
done
exit "$status"
