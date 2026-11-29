#!/bin/bash
# Reproduces, on a real Mac, the two things #11097 claims about a temporary copy, and changes nothing
# about the quarantine attribute:
#   1. temporaryCopy, run by the app's own bundled runtime against the live mount table, calls the
#      copy on the mounted disk image temporary and /Applications ordinary.
#   2. A quarantined copy moved to /Applications with ditto (as Move to Applications does) and
#      reopened with `open` runs from /Applications or from an App Translocation folder.
# Gatekeeper translocates only when assessments are on. With them off, step 2 proves nothing about
# translocation, so it reports SKIP and names that reason instead of passing.
#
#   check-temporary-copy-macos.sh <Cotal.dmg>
set -euo pipefail
dmg=${1:?usage: check-temporary-copy-macos.sh <Cotal.dmg>}
app=/Applications/Cotal.app
[ ! -e "$app" ] || { echo "$app exists. Run this on a Mac without Cotal installed." >&2; exit 2; }
work=$(mktemp -d "${TMPDIR:-/tmp}/cotal-temporary-copy.XXXXXX")
out="${RUNNER_TEMP:-$work}/desktop-temporary-copy"
mkdir -p "$out"
mount="$work/image"
mkdir -p "$mount"
cleanup() {
  /usr/bin/osascript -e 'tell application id "ai.cotal.desktop" to quit' 2>/dev/null || true
  pkill -f '/Contents/MacOS/cotal-desktop' 2>/dev/null || true
  hdiutil detach "$mount" -quiet 2>/dev/null || true
  rm -rf "$app"
}
trap cleanup EXIT

checks=0 failures=0
check() { checks=$((checks + 1)); if [ "$2" = "$3" ]; then echo "ok   $1"; else failures=$((failures + 1)); echo "FAIL $1: expected [$3], got [$2]"; fi; }

# Gatekeeper's state first: it decides whether step 2 can say anything.
spctl --status 2>&1 | tee "$out/spctl-status.txt"
assessments=$(grep -q 'assessments enabled' "$out/spctl-status.txt" && echo on || echo off)

# 1. The live mount table, read by the bundled runtime's own temporaryCopy.
hdiutil attach "$dmg" -readonly -mountpoint "$mount" -nobrowse -quiet
/sbin/mount | tee "$out/mount.txt" >/dev/null
node_bin="$mount/Cotal.app/Contents/MacOS/cotal-node"
module="$mount/Cotal.app/Contents/Resources/runtime/dist/daemon/temporary-copy.js"
judge() {
  "$node_bin" --input-type=module -e "const { pathToFileURL } = await import('node:url'); const m = await import(pathToFileURL(process.argv[1]).href); console.log(m.temporaryCopy(process.argv[2]) ? 'temporary' : 'ordinary')" "$module" "$1"
}
check "the copy on the mounted disk image is temporary" "$(judge "$mount/Cotal.app/Contents/Resources/runtime/dist/cotal.js")" temporary
/usr/bin/ditto "$mount/Cotal.app" "$app"
check "the copy in /Applications is ordinary" "$(judge "$app/Contents/Resources/runtime/dist/cotal.js")" ordinary
check "the app runtime marker is present, so a new registration from the image is refused" "$([ -f "$mount/Cotal.app/Contents/Resources/runtime/desktop-runtime.json" ] && echo yes || echo no)" yes
hdiutil detach "$mount" -quiet

# 2. Quarantine a copy, move it as Move to Applications does, reopen it, and see where it runs.
rm -rf "$app"
staged="$work/Downloads/Cotal.app"
mkdir -p "$(dirname "$staged")"
hdiutil attach "$dmg" -readonly -mountpoint "$mount" -nobrowse -quiet
/usr/bin/ditto "$mount/Cotal.app" "$staged"
hdiutil detach "$mount" -quiet
xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;" "$staged"
/usr/bin/ditto "$staged" "$app"
xattr -p com.apple.quarantine "$app" > "$out/quarantine-after-ditto.txt" 2>&1 || echo "(none)" > "$out/quarantine-after-ditto.txt"
echo "quarantine on the moved copy: $(cat "$out/quarantine-after-ditto.txt")"
pkill -f '/Contents/MacOS/cotal-desktop' 2>/dev/null || true
sleep 1
/usr/bin/open -n "$app" --args --relocated
running=
for _ in $(seq 1 40); do
  # Only the instance just opened: nothing else may run while it starts (pkill above).
  running=$(pgrep -fl '/Contents/MacOS/cotal-desktop' | head -1 || true)
  [ -n "$running" ] && break
  sleep 1
done
echo "$running" | tee "$out/reopened.txt"
case "$running" in
  *AppTranslocation*) where=translocated ;;
  *"$app/Contents/MacOS/cotal-desktop"*) where=applications ;;
  "") where=not-running ;;
  *) where=elsewhere ;;
esac
echo "the reopened copy runs from: $where" | tee "$out/reopened-where.txt"
if [ "$assessments" = off ]; then
  echo "SKIP the reopened copy is not translocated: Gatekeeper assessments are off on this runner (spctl --status), so a reopen here proves nothing about translocation"
else
  check "the quarantined copy moved to /Applications reopens from /Applications, not translocated" "$where" applications
fi

echo "$checks checks, $failures failed"
[ "$failures" -eq 0 ]
