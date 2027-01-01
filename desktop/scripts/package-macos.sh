#!/bin/bash
# Builds the app and its disk image on a Mac. macOS refuses to finish a disk image while any other program has a file of it open.
# The app is built by then, so only the packaging starts again, at most twice. Any other failure ends it at once.
#
#   package-macos.sh <arguments for tauri build>
set -uo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
command=build
for try in 1 2 3; do
  pnpm --dir desktop exec tauri "$command" "$@" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  if [ "$status" -eq 0 ] || [ "$try" -eq 3 ] || ! grep -qF 'hdiutil: create failed - Resource busy' "$log"; then exit "$status"; fi
  echo 'Another program had the new disk image open. Packaging starts again in 30 seconds.'
  command=bundle
  sleep 30
done
