#!/bin/bash
# Reproduces, on a real Mac, what Move to Applications does with a temporary copy:
#   1. temporaryCopy, run by the app's own bundled runtime against the live mount table, calls the
#      copy on the mounted disk image temporary and /Applications ordinary.
#   2. A quarantined copy moved to /Applications with ditto and reopened with `open`: what a person sees,
#      and where the reopened copy runs. Three variants:
#        plain     the quarantine a download leaves (0083, never opened), with nothing removed. Recorded:
#                  macOS reopens it from App Translocation, the loop Move must not leave a person in;
#        approved  the state an approved first launch leaves (flag bit 0x40 set: 0083 -> 00c3), also
#                  nothing removed. Recorded the same way.
#                  Source: Howard Oakley, "Ventura has changed app quarantine with a new xattr",
#                  The Eclectic Light Company, 13 March 2023 (a cleared flag gains 0x40; AirDrop's
#                  0081 becomes 00c1).
#        moved     what Move to Applications does: ditto, then com.apple.quarantine removed from the
#                  moved bundle folder only (the app's removexattr on that folder, the same as `xattr -d`
#                  on it). This must reopen from /Applications, through the move's own reopen and
#                  through Open Cotal from Applications.
#      Phase 2 runs on a notarized app. If this build isn't notarized (`spctl -a` rejects it), it
#      runs on the released 0.185.4 dmg instead: translocation is macOS behaviour, not this PR's code.
# Every outside call is bounded and names itself when it runs out. A reopen that doesn't return
# within 60 s is reported as that observation, with a screenshot, and the step fails. It never
# passes or skips on that.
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
# Set only once this run has made /Applications/Cotal.app, so cleanup never removes a copy it didn't make.
created=
# The processes this run started. Any other Cotal on the machine is never quit or killed.
opened=
cleanup() {
  [ -z "$opened" ] || kill $opened 2>/dev/null || true
  hdiutil detach "$mount" -quiet -force 2>/dev/null || true
  [ -z "$created" ] || rm -rf "$app"
}
trap cleanup EXIT
# Matched by process name, so a shell whose command line mentions the path is never counted.
cotal_pids() { pgrep -x cotal-desktop | sort || true; }

checks=0 failures=0
check() { checks=$((checks + 1)); if [ "$2" = "$3" ]; then echo "ok   $1"; else failures=$((failures + 1)); echo "FAIL $1: expected [$3], got [$2]"; fi; }
# Run "$@" for at most $1 seconds. On expiry it prints which call ran out and returns 124.
bounded() {
  local limit=$1 label=$2; shift 2
  "$@" & local pid=$!
  ( sleep "$limit"; kill -TERM "$pid" 2>/dev/null ) & local timer=$!
  local status=0
  wait "$pid" || status=$?
  kill "$timer" 2>/dev/null || true
  wait "$timer" 2>/dev/null || true
  if [ "$status" -eq 143 ]; then echo "TIMEOUT $label did not return within ${limit}s"; return 124; fi
  return "$status"
}
attach() { bounded 120 "hdiutil attach $1" hdiutil attach "$1" -readonly -mountpoint "$mount" -nobrowse -quiet; }
detach() { bounded 60 "hdiutil detach" bash "$(dirname "$0")/detach-image.sh" "$mount"; }

# Gatekeeper's state first: it decides whether phase 2 can say anything.
bounded 30 "spctl --status" spctl --status 2>&1 | tee "$out/spctl-status.txt"
assessments=$(grep -q 'assessments enabled' "$out/spctl-status.txt" && echo on || echo off)

# 1. The live mount table, read by the bundled runtime's own temporaryCopy.
attach "$dmg"
bounded 30 "mount" /sbin/mount > "$out/mount.txt"
node_bin="$mount/Cotal.app/Contents/MacOS/cotal-node"
module="$mount/Cotal.app/Contents/Resources/runtime/dist/daemon/temporary-copy.js"
judge() {
  bounded 60 "cotal-node temporaryCopy($1)" "$node_bin" --input-type=module -e "const { pathToFileURL } = await import('node:url'); const m = await import(pathToFileURL(process.argv[1]).href); console.log(m.temporaryCopy(process.argv[2]) ? 'temporary' : 'ordinary'); process.exit(0)" "$module" "$1"
}
check "the copy on the mounted disk image is temporary" "$(judge "$mount/Cotal.app/Contents/Resources/runtime/dist/cotal.js")" temporary
bounded 300 "ditto to /Applications" /usr/bin/ditto "$mount/Cotal.app" "$app"
created=1
check "the copy in /Applications is ordinary" "$(judge "$app/Contents/Resources/runtime/dist/cotal.js")" ordinary
check "the app runtime marker is present, so a new registration from the image is refused" "$([ -f "$mount/Cotal.app/Contents/Resources/runtime/desktop-runtime.json" ] && echo yes || echo no)" yes
detach
rm -rf "$app"; created=

# 2. Which app to reopen: this build if Gatekeeper accepts it, otherwise the notarized release.
source_dmg=$dmg
attach "$dmg"
echo "== this build: codesign -dv"; bounded 30 "codesign -dv" codesign -dv "$mount/Cotal.app" 2>&1 | grep -E "^(Identifier|Authority|TeamIdentifier|Timestamp|Notarization)" || true
echo "== this build: spctl -a -vv"
if bounded 60 "spctl -a -vv" spctl -a -vv -t exec "$mount/Cotal.app" > "$out/spctl-build.txt" 2>&1; then accepted=yes; else accepted=no; fi
cat "$out/spctl-build.txt"
detach
if [ "$accepted" = no ]; then
  echo "this build is not accepted by Gatekeeper; phase 2 uses the notarized 0.185.4 release"
  source_dmg="$work/Cotal-0.185.4.dmg"
  bounded 300 "download 0.185.4 dmg" gh release download v0.185.4 --repo "${GITHUB_REPOSITORY:-Cotal-AI/Cotal}" --pattern "*$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')*.dmg" --output "$source_dmg"
  attach "$source_dmg"
  echo "== 0.185.4: spctl -a -vv"; bounded 60 "spctl -a -vv (0.185.4)" spctl -a -vv -t exec "$mount/Cotal.app" 2>&1 || true
  detach
fi

reopen() {
  local variant=$1 flag=$2 strip=${3:-}
  echo "== variant $variant (quarantine flag $flag${strip:+, then com.apple.quarantine removed from the moved bundle, as Move does})"
  local staged="$work/$variant/Downloads/Cotal.app"
  mkdir -p "$(dirname "$staged")"
  attach "$source_dmg"
  bounded 300 "ditto from image ($variant)" /usr/bin/ditto "$mount/Cotal.app" "$staged"
  detach
  xattr -w com.apple.quarantine "$flag;$(printf '%x' "$(date +%s)");Safari;" "$staged"
  bounded 300 "ditto to /Applications ($variant)" /usr/bin/ditto "$staged" "$app"
  created=1
  # What Move to Applications does after ditto: remove the attribute from the moved bundle folder only.
  [ -z "$strip" ] || xattr -d com.apple.quarantine "$app"
  echo "quarantine on the moved copy: $(xattr -p com.apple.quarantine "$app" 2>&1 || echo '(none)')"
  observe "$variant" "--relocated" "$strip"
  # Open Cotal from Applications (open_installed_app) opens the copy already there, without --relocated.
  # It runs only once this copy has quit, so the reopen above is stopped first. For plain this records the
  # dead end without the removal; for moved it is the second button that must work.
  if [ "$variant" = plain ] || [ -n "$strip" ]; then
    [ -z "$opened" ] || kill $opened 2>/dev/null || true
    opened=
    sleep 2
    observe "$variant-open-installed" "" "$strip"
  fi
  [ -z "$opened" ] || kill $opened 2>/dev/null || true
  opened=
  rm -rf "$app"; created=
}
# One reopen of $app, judged on all three: whether `open` returned within 60 s, the reopened PID's
# real path, and whether a new App Translocation mount appeared for it. With $3 set (the move's path)
# it must run from /Applications. Without it the row is the recorded behaviour of a copy that still
# carries the attribute: translocated, which is why Move removes it; anything else is reported.
observe() {
  local label=$1 args=$2 product=${3:-}
  local mounts_before; mounts_before=$(/sbin/mount | grep -ci translocation || true)
  local before; before=$(cotal_pids)
  local result
  if bounded 60 "open -n $app ($label)" /usr/bin/open -n "$app" ${args:+--args $args}; then result=returned; else result=timeout; fi
  local running="" pid=""
  for _ in $(seq 1 20); do
    opened=$(comm -13 <(echo "$before") <(cotal_pids) | tr '\n' ' ')
    pid=${opened%% *}
    [ -n "${pid// /}" ] && { running=$(ps -o command= -p "$pid" || true); break; }
    opened=
    sleep 1
  done
  /usr/sbin/screencapture -x "$out/reopen-$label.png" 2>/dev/null || true
  local mounts_after; mounts_after=$(/sbin/mount | grep -ci translocation || true)
  echo "translocation mounts: $(/sbin/mount | grep -i translocation || echo none)"
  echo "new translocation mounts for this reopen: $((mounts_after - mounts_before))"
  echo "reopened PID ${pid:-none}: ${running:-not running}"
  local where
  case "$running" in
    *AppTranslocation*) where=translocated ;;
    *"$app/Contents/MacOS/cotal-desktop"*) where=applications ;;
    "") where=not-running ;;
    *) where=elsewhere ;;
  esac
  checks=$((checks + 1))
  if [ "$assessments" = off ]; then
    checks=$((checks - 1))
    echo "SKIP $label: Gatekeeper assessments are off on this runner (spctl --status), so a reopen here proves nothing about translocation; the copy runs from: $where"
  elif [ -z "$product" ]; then
    # Recorded: without the removal macOS translocates the copy (and may leave open waiting on a prompt).
    if [ "$where" = translocated ]; then
      echo "ok   $label (recorded): with the attribute kept, macOS reopens it from App Translocation (open ${result}), which is why Move removes it"
    else
      failures=$((failures + 1))
      echo "FAIL $label (recorded): expected macOS to translocate a copy that keeps the attribute; it runs from $where, open $result. If macOS changed, this row and the removal need a new look."
    fi
  elif [ "$result" = timeout ] && [ "$where" = applications ]; then
    # A prompt without translocation is its own finding, never a pass.
    failures=$((failures + 1))
    echo "FAIL $label: the copy runs from /Applications, but open did not return within 60 s (a prompt without translocation); screenshot reopen-$label.png"
  elif [ "$result" = timeout ]; then
    failures=$((failures + 1))
    echo "FAIL open did not return within 60 s ($label); screenshot reopen-$label.png; the copy runs from: $where"
  elif [ "$where" = applications ] && [ "$((mounts_after - mounts_before))" -eq 0 ]; then
    echo "ok   $label: open returned, the copy runs from /Applications, and no translocation mount was added"
  else
    failures=$((failures + 1))
    echo "FAIL $label: expected to run from /Applications with no new translocation mount; runs from $where, new mounts $((mounts_after - mounts_before))"
  fi
}
reopen plain 0083
reopen approved 00c3
# The product path: Move's ditto, then com.apple.quarantine removed from the moved bundle only. Both the
# move's own reopen and Open Cotal from Applications must run from /Applications.
reopen moved 0083 strip

# A downloaded disk image: the .dmg file itself carries the download mark (written here by hand with the flag
# a browser sets), the image is attached, and the app is copied with ditto straight from the mount, as Move
# copies from a copy run off the image. Then the mark is removed from the bundle folder only, with xattr -d,
# which is the same removal Move makes (this phase runs the notarized release, not this build's Move), and
# the copy is reopened both ways. Every entry inside the copy keeps its mark.
downloaded() {
  echo "== variant downloaded (the .dmg itself marked 0083, copied from the mount, only the bundle folder's mark removed)"
  local image="$work/downloaded/Cotal.dmg"
  mkdir -p "$(dirname "$image")"
  cp "$source_dmg" "$image"
  xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;" "$image"
  echo "quarantine on the image: $(xattr -p com.apple.quarantine "$image" 2>&1 || echo '(none)')"
  attach "$image"
  echo "mount: $(/sbin/mount | grep -F " on $mount " || echo '(not listed)')"
  bounded 300 "ditto from the marked image" /usr/bin/ditto "$mount/Cotal.app" "$app"
  created=1
  detach
  local entry
  for entry in "$app" "$app/Contents" "$app/Contents/Info.plist" "$app/Contents/MacOS/cotal-desktop" "$app/Contents/Resources"; do
    echo "after the copy, ${entry#$app}: $(xattr -p com.apple.quarantine "$entry" 2>&1 || echo '(none)')"
  done
  echo "entries in the copy carrying the mark: $(find "$app" -exec sh -c 'xattr -p com.apple.quarantine "$1" >/dev/null 2>&1 && echo x' _ {} \; | wc -l | tr -d ' ') of $(find "$app" | wc -l | tr -d ' ')"
  xattr -d com.apple.quarantine "$app" 2>/dev/null || true
  echo "quarantine on the moved bundle folder: $(xattr -p com.apple.quarantine "$app" 2>&1 || echo '(none)')"
  observe downloaded "--relocated" product
  [ -z "$opened" ] || kill $opened 2>/dev/null || true
  opened=
  sleep 2
  observe downloaded-open-installed "" product
  [ -z "$opened" ] || kill $opened 2>/dev/null || true
  opened=
  rm -rf "$app"; created=
}
downloaded

echo "$checks checks, $failures failed"
[ "$failures" -eq 0 ]
