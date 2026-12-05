#!/bin/bash
set -euo pipefail
export DO_NOT_TRACK=1 COTAL_TELEMETRY=off
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
: "${RUNNER_TEMP:?}"
out=$(mktemp -d "$RUNNER_TEMP/cotal-move-existing.XXXXXX")
mount="$out/mount"
app=/Applications/Cotal.app
test ! -e "$app"
mkdir "$mount"
dmg=$(find desktop/src-tauri/target/release/bundle/dmg -name '*.dmg' -print -quit)
test -n "$dmg"
pid=
cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  /usr/bin/osascript -e 'tell application id "ai.cotal.desktop" to quit' 2>/dev/null || true
  hdiutil detach "$mount" -quiet 2>/dev/null || true
  rm -rf "$app"
}
trap cleanup EXIT
hdiutil attach "$dmg" -mountpoint "$mount" -nobrowse -readonly -quiet
/usr/bin/ditto "$mount/Cotal.app" "$app"
binary=Contents/MacOS/cotal-desktop
before=$(shasum -a 256 "$app/$binary")
"$mount/Cotal.app/$binary" > "$out/disk-image.log" 2>&1 &
pid=$!

cat > "$out/window.applescript" <<'APPLESCRIPT'
on run argv
  set appPid to item 1 of argv as integer
  set wantedButton to item 2 of argv
  tell application "System Events"
    set matching to every application process whose unix id is appPid
    if (count of matching) is 0 then return ""
    tell (item 1 of matching)
      if not (exists window 1) then return ""
      set contentsList to entire contents of window 1
      set copyText to ""
      repeat with itemRef in contentsList
        try
          set fieldName to name of itemRef
          if class of fieldName is text then
            if role of itemRef is "AXButton" then
              if wantedButton is fieldName then
                click itemRef
                return "clicked"
              end if
              set copyText to copyText & "BUTTON: " & fieldName & linefeed
            else
              set copyText to copyText & fieldName & linefeed
            end if
          end if
        end try
        try
          set fieldValue to value of itemRef
          if class of fieldValue is text then set copyText to copyText & fieldValue & linefeed
        end try
      end repeat
      return copyText
    end tell
  end tell
end run
APPLESCRIPT

window() { /usr/bin/osascript "$out/window.applescript" "$pid" "$1"; }
click=none
for _ in $(seq 1 40); do
  kill -0 "$pid"
  click=$(window 'Move to Applications')
  if [ "$click" = clicked ]; then break; fi
  sleep 1
done
test "$click" = clicked
echo 'Clicked Move to Applications in the disk-image copy'
for _ in $(seq 1 15); do
  window '' > "$out/after-move.txt"
  if grep -Eq '^BUTTON: Open Cotal from Applications$|MOVE_DESTINATION_EXISTS:' "$out/after-move.txt"; then break; fi
  sleep 1
done
if grep -F 'MOVE_DESTINATION_EXISTS:' "$out/after-move.txt"; then
  echo 'FAIL: the disk-image move offer showed the raw refusal'; exit 1
fi
grep -Fxq 'BUTTON: Open Cotal from Applications' "$out/after-move.txt"
if grep -Eq '^BUTTON: (Move to Applications|Not now)$' "$out/after-move.txt"; then
  echo 'FAIL: the rejected move still offered its original buttons'; exit 1
fi
echo 'PASS: the failed move offers Open Cotal from Applications without a raw code'
test "$(window 'Open Cotal from Applications')" = clicked
for _ in $(seq 1 20); do
  if ! kill -0 "$pid" 2>/dev/null && pgrep -f '^/Applications/Cotal.app/Contents/MacOS/cotal-desktop' >/dev/null; then break; fi
  sleep 1
done
! kill -0 "$pid" 2>/dev/null
pgrep -f '^/Applications/Cotal.app/Contents/MacOS/cotal-desktop' >/dev/null
test "$(shasum -a 256 "$app/$binary")" = "$before"
echo 'PASS: the installed copy opened unchanged and the disk-image copy quit'
