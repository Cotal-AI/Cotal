#!/bin/bash
# Checks that a fresh Cotal.app gives the computer one Cotal: the cotal command a new login shell finds and the app's own
# Contents/Resources/bin/cotal are one installation and reach the same background service.
# check-command-line-macos.sh calls this after it opens the installed app once, only when COTAL_CHECK_SERVICE_MACOS=1,
# which the native build sets on its disposable GitHub-hosted runners. It starts a background service: never run it elsewhere.
# SETUP starts the service the way the app's Start service does. The cell then only reads. On the way out, even after a
# failed check, a trap removes the service SETUP made, once it has proved that service is this app's own.
#
#   check-service-macos.sh <Cotal.app> <home the app was opened with> <login shell>
set -euo pipefail
[ "$(uname -s)" = Darwin ] || { echo "This checks the macOS app." >&2; exit 2; }
[ "$(id -u)" -ne 0 ] || { echo "Run as an ordinary user, not root." >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "This starts a background service: run it only on a disposable runner." >&2; exit 2; }
[ "${COTAL_CHECK_SERVICE_MACOS:-}" = 1 ] || { echo "Set COTAL_CHECK_SERVICE_MACOS=1 to run this check." >&2; exit 2; }
app=${1:?usage: check-service-macos.sh <Cotal.app> <home> <login shell>}
home=${2:?usage: check-service-macos.sh <Cotal.app> <home> <login shell>}
shell=${3:?usage: check-service-macos.sh <Cotal.app> <home> <login shell>}
bundled=$app/Contents/Resources/bin/cotal
[ -x "$bundled" ] || { echo "$bundled is missing." >&2; exit 2; }
case "$home" in /*) ;; *) echo "The home must be an absolute path." >&2; exit 2 ;; esac
[ -d "$home" ] && [ ! -L "$home" ] || { echo "$home is not a real directory." >&2; exit 2; }
for tool in jq plutil realpath shasum getconf /usr/bin/perl /bin/launchctl; do
  command -v "$tool" > /dev/null || { echo "$tool is required." >&2; exit 2; }
done

failures=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else failures=$((failures + 1)); echo "FAIL $1: expected [$3], got [$2]"; fi; }

label=ai.cotal.daemon
uid=$(id -u)
domain=gui/$uid
plist=$home/Library/LaunchAgents/$label.plist
receipt=$home/.cotal/daemon/service-unit.json
cache=$(getconf DARWIN_USER_CACHE_DIR)
case "$cache" in /*) ;; *) echo "The user cache directory is unknown." >&2; exit 2 ;; esac
socket=${cache%/}/cotal/daemon.sock
query='{"op":"about","ownership":true}'
want=$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")

# A new Terminal window, as check-command-line-macos.sh makes one.
fresh() {
  env -i HOME="$home" USER="$(id -un)" LOGNAME="$(id -un)" SHELL="$shell" TERM=xterm-256color PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    "$shell" -l -i -c "$1" 2>/dev/null
}
bridge() { printf '%s\n' "$2" | HOME="$home" /usr/bin/perl -e 'alarm 120; exec @ARGV' "$1" daemon desktop; }
launchd_status() { local rc=0; /bin/launchctl print "$domain/$label" > /dev/null 2>&1 || rc=$?; echo "$rc"; }
absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }

owned() {
  [ -f "$plist" ] && [ ! -L "$plist" ] && [ -f "$receipt" ] && [ ! -L "$receipt" ] || return 1
  local sha recorded
  sha=$(shasum -a 256 "$plist" | cut -d' ' -f1)
  recorded=$(jq -r '.unitPath // empty' "$receipt") || return 1
  [ -n "$recorded" ] && [ "$(realpath "$recorded")" = "$(realpath "$plist")" ] || return 1
  jq -e --arg unit "$label" --arg sha "$sha" '.mechanism == "launchd-agent" and .unit == $unit and .unitSha256 == $sha' "$receipt" > /dev/null || return 1
  /usr/bin/plutil -convert json -o - "$plist" | jq -e --arg label "$label" --arg node "$app/Contents/MacOS/" --arg runtime "$app/Contents/Resources/runtime/" '
    .Label == $label and (.ProgramArguments[0] | startswith($node))
    and ([.ProgramArguments[] | select(endswith("/daemon-cwd.js"))] | length == 1)
    and ([.ProgramArguments[] | select(endswith("/daemon-cwd.js"))][0] | startswith($runtime))' > /dev/null
}

setup_started=0 cleaned=0
remove_owned_service() {
  [ "$cleaned" = 0 ] || return 0
  cleaned=1
  [ "$setup_started" = 1 ] || return 0
  echo "== cleanup: remove the service SETUP started"
  if absent "$plist" && [ "$(launchd_status)" = 113 ]; then
    echo "SETUP left no service to remove"
  else
    if ! owned; then
      failures=$((failures + 1))
      echo "FAIL cleanup: the service is not proved to be this app's, started by SETUP; nothing was removed"
      return 1
    fi
    local reply
    reply=$(bridge "$bundled" '{"op":"remove-service","confirm":true,"agents":[]}' || true)
    printf '%s\n' "$reply"
    check "cleanup: the service was removed" "$(jq -rs 'if length >= 1 and .[-1].event == "result" and .[-1].ok == true then .[-1].result.state else "no-result" end' <<< "$reply" 2> /dev/null || echo no-result)" removed
  fi
  for _ in $(seq 1 30); do
    [ "$(launchd_status)" = 113 ] && absent "$plist" && absent "$socket" && break
    sleep 1
  done
  check "cleanup: launchd has no $label job" "$(launchd_status)" 113
  check "cleanup: the plist is gone" "$(absent "$plist" && echo gone || echo present)" gone
  check "cleanup: the daemon socket is gone" "$(absent "$socket" && echo gone || echo present)" gone
  [ "$failures" = 0 ]
}
on_exit() {
  local status=$?
  trap - EXIT
  remove_owned_service || status=1
  [ "$failures" = 0 ] || status=1
  exit "$status"
}
trap on_exit EXIT

echo "== before SETUP: no service, no plist, no socket"
[ "$(launchd_status)" = 113 ] || { echo "FAIL launchctl print $domain/$label did not report an absent job: $(launchd_status)" >&2; exit 1; }
absent "$plist" || { echo "FAIL $plist exists" >&2; exit 1; }
absent "$socket" || { echo "FAIL $socket exists" >&2; exit 1; }
mkdir -p "$home/Library"

echo "== SETUP: the app's Start service request"
setup_started=1
setup=$(bridge "$bundled" '{"op":"install"}' || true)
printf '%s\n' "$setup"
installed=$(tail -n 1 <<< "$setup" | jq -c '[.event, .ok, .result.installed]' 2> /dev/null || echo no-result)
check "SETUP ends in a successful install result" "$installed" '["result",true,true]'
[ "$installed" = '["result",true,true]' ] || exit 1
plists=$(find "$home/Library/LaunchAgents" -mindepth 1 -maxdepth 1 2> /dev/null | LC_ALL=C sort || true)
check "SETUP wrote one LaunchAgent plist" "$(grep -c . <<< "$plists" || true)" 1
check "the plist is the default one, $label.plist" "$(basename "$plists")" "$label.plist"
[ "$(basename "$plists")" = "$label.plist" ] && [ "$(grep -c . <<< "$plists" || true)" = 1 ] || exit 1

snapshot() {
  echo "login_cotal=$(fresh 'command -v cotal')"
  echo "plist_sha256=$(shasum -a 256 "$plist" | cut -d' ' -f1)"
  /bin/launchctl print "$domain/$label" | awk -F' = ' '/^\t(path|state|program|pid) = / { gsub(/^\t/, "", $1); print "launchd_" $1 "=" $2 }'
  local file
  for file in .zshrc .profile .bash_profile .bash_login .bashrc .config/fish/conf.d/cotal-app.fish; do
    [ -f "$home/$file" ] && echo "path_file=$file $(shasum -a 256 < "$home/$file" | cut -d' ' -f1)"
  done
  return 0
}

echo "== cell: one installation, one service"
before=$(snapshot)
printf '%s\n' "$before"
check "a new login shell finds the app's cotal" "$(grep '^login_cotal=' <<< "$before")" "login_cotal=$bundled"
check "the service is running" "$(grep '^launchd_state=' <<< "$before")" launchd_state=running
check "the service has a process" "$(grep -Ec '^launchd_pid=[1-9][0-9]*$' <<< "$before" || true)" 1
check "the service runs from the plist SETUP wrote" "$(realpath "$(sed -n 's/^launchd_path=//p' <<< "$before")")" "$(realpath "$plist")"

entries=0 same=0
for label_of in 'a new login shell' "$bundled"; do
  entries=$((entries + 1))
  if [ "$label_of" = 'a new login shell' ]; then
    version=$(fresh 'cotal --version' | head -n 1 || true)
    reply=$(fresh "printf '%s\\n' '$query' | /usr/bin/perl -e 'alarm 120; exec @ARGV' cotal daemon desktop" || true)
  else
    version=$(HOME="$home" "$bundled" --version | head -n 1 || true)
    reply=$(bridge "$bundled" "$query" || true)
  fi
  check "$label_of: --version" "$version" "cotal-ai $want"
  printf '%s\n' "$reply"
  state=$(jq -rs 'if length == 1 and .[0].v == 1 and .[0].event == "result" and .[0].ok == true then .[0].result.ownership.state else "no-result" end' <<< "$reply" 2> /dev/null || echo no-result)
  check "$label_of: ownership" "$state" same-installation
  [ "$state" != same-installation ] || same=$((same + 1))
done

after=$(snapshot)
check "the snapshot after the cell is the one before" "$after" "$before"
check "entries checked" "$entries" 2
check "entries that answered same-installation" "$same" 2

remove_owned_service || true
[ "$failures" = 0 ] && echo "ok: 2 entries, 2 same-installation, one service" || echo "$failures check(s) failed"
[ "$failures" = 0 ]
