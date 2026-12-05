#!/bin/bash
set -euo pipefail
export DO_NOT_TRACK=1 COTAL_TELEMETRY=off
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
: "${RUNNER_TEMP:?}"
out=$(mktemp -d "$RUNNER_TEMP/cotal-unsupported-shell.XXXXXX")
home="$out/home"
mkdir "$home"
app=$(find desktop/src-tauri/target/release/bundle/macos -maxdepth 1 -name '*.app' -print -quit)
test -n "$app"
user="/Users/$(id -un)"
original=$(/usr/bin/dscl . -read "$user" UserShell | cut -d ' ' -f 2-)
test -n "$original"
test "$original" != /bin/tcsh
pid=
stop_app() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; pid=; fi
}
cleanup() {
  stop_app
  if [ "$(/usr/bin/dscl . -read "$user" UserShell)" = 'UserShell: /bin/tcsh' ]; then
    sudo -n /usr/bin/dscl . -change "$user" UserShell /bin/tcsh "$original"
  fi
}
trap cleanup EXIT
sudo -n /usr/bin/dscl . -change "$user" UserShell "$original" /bin/tcsh
test "$(node -p 'require("node:os").userInfo().shell')" = /bin/tcsh
echo 'Login shell: /bin/tcsh (unsupported)'

cat > "$out/window.applescript" <<'APPLESCRIPT'
on run argv
  set appPid to item 1 of argv as integer
  tell application "System Events"
    set matching to every application process whose unix id is appPid
    if (count of matching) is 0 then return ""
      tell (item 1 of matching)
      if not (exists window 1) then return ""
      set contentsList to entire contents of window 1
      set copyText to ""
      repeat with itemRef in contentsList
        try
          set fieldValue to value of itemRef
          if class of fieldValue is text then set copyText to copyText & fieldValue & linefeed
        end try
        try
          set fieldName to name of itemRef
          if class of fieldName is text then set copyText to copyText & fieldName & linefeed
        end try
      end repeat
      return copyText
    end tell
  end tell
end run
APPLESCRIPT

start_app() {
  HOME="$home" COTAL_HOME="$home/.cotal" "$app/Contents/MacOS/cotal-desktop" > "$out/app-$1.log" 2>&1 &
  pid=$!
}
window_copy() { /usr/bin/osascript "$out/window.applescript" "$pid" > "$1"; }
note="The cotal terminal command isn't set up for your shell (tcsh). Everything in Cotal works without it."
marker="$home/Library/Application Support/ai.cotal.desktop/command-line-note-shown"
start_app first
for _ in $(seq 1 40); do
  kill -0 "$pid"
  window_copy "$out/first.txt"
  if grep -Fq "$note" "$out/first.txt" || grep -Fq "in your shell's startup file" "$out/first.txt"; then break; fi
  sleep 1
done
if grep -Fq "in your shell's startup file" "$out/first.txt"; then
  echo 'FAIL: unsupported login shell shows the old startup-file instruction'
  grep -F "in your shell's startup file" "$out/first.txt"
  exit 1
fi
if ! grep -Fq "$note" "$out/first.txt" || ! test -f "$marker"; then
  echo 'FAIL: the first launch did not show and record the one-time Home note'; cat "$out/first.txt"; exit 1
fi
echo 'PASS: first launch showed and recorded the one-time Home note'
stop_app
start_app second
for _ in $(seq 1 12); do
  kill -0 "$pid"
  window_copy "$out/second.txt"
  if grep -Fq "$note" "$out/second.txt" || grep -Fq "in your shell's startup file" "$out/second.txt"; then
    echo 'FAIL: the second launch repeated the terminal command note'; exit 1
  fi
  sleep 1
done
if ! grep -Eq "Welcome to Cotal|Can't reach the background service|The background service|Set up Cotal|Start service" "$out/second.txt"; then
  echo 'FAIL: the second launch did not reach Home'; cat "$out/second.txt"; exit 1
fi
echo 'PASS: second launch reached Home without the note'
