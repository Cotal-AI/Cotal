#!/bin/bash
# Detaches the disk image that is mounted at a folder. macOS calls an image busy while any program has a file of it open, and can
# have unmounted the folder already when it says so. So this names the image by its disk, and tries for half a minute.
#
#   detach-image.sh <folder>
set -euo pipefail
folder=$(cd "${1:?usage: detach-image.sh <folder>}" && pwd -P)
disk=$(mount | awk -v at=" on $folder (" '!found && index($0, at) { found = 1; sub(/s[0-9]+$/, "", $1); print $1 }')
[[ $disk == /dev/disk* ]] || { echo "No disk image is mounted at $folder" >&2; exit 1; }
for try in {1..10}; do
  if said=$(hdiutil detach "$disk" 2>&1); then exit 0; else status=$?; fi
  hdiutil info | grep "^$disk[[:space:]]" > /dev/null || exit 0
  [ "$try" -eq 10 ] || sleep 3
done
echo "$said" >&2
exit "$status"
