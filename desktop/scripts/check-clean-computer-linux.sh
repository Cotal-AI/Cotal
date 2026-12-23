#!/bin/bash
# Checks the Cotal deb on a computer that has no Node, no npm, no other package manager for them and no Cotal files.
# Runs as an ordinary user on a disposable GitHub-hosted runner with a systemd user manager. It deletes Node and the
# package managers from that runner first.
#
#   check-clean-computer-linux.sh first-install <new.deb>
#   check-clean-computer-linux.sh older-version <new.deb> <old.deb>
#
# first-install: the package goes on, the background service starts and Cotal sets up its connections to the agent apps.
# older-version: a published version that needed npm ran here first, failed to set up those connections and recorded the
# failure. The new package goes on over it and reaches the same end with no repair.
# Signing in, a Manager and a started agent need a test account and are not part of this.
set -euo pipefail
mode=${1:-} new=${2:-} old=${3:-}
case "$mode:$#" in
  first-install:2) total=6 ;;
  older-version:3) total=8 ;;
  *) echo "usage: $0 first-install <new.deb> | older-version <new.deb> <old.deb>" >&2; exit 2 ;;
esac
[ "$(id -u)" -ne 0 ] || { echo "Run as an ordinary user, not root." >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "This deletes Node and installs Cotal: run it only on a disposable runner." >&2; exit 2; }
new=$(realpath -e "$new")
[ -z "$old" ] || old=$(realpath -e "$old")
want=$(dpkg-deb -f "$new" Version)

passed=0 step=""
begin() { step=$1; echo; echo "== $step"; }
pass() { passed=$((passed + 1)); echo "ok   $step"; }
finish() {
  status=$?
  echo
  if [ "$status" = 0 ] && [ "$passed" = "$total" ]; then echo "$passed of $total steps passed"; exit 0; fi
  echo "$passed of $total steps passed. The first that did not: $step" >&2
  exit 1
}
trap finish EXIT

tools=(node nodejs npm npx corepack yarn yarnpkg pnpm pnpx bun bunx deno n nvm fnm volta asdf mise brew)
default_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
config=$HOME/.config/cotal

# What a person's session gives the app: none of the runner's own variables.
person() {
  env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL=/bin/bash LANG=C.UTF-8 PATH="$default_path" DO_NOT_TRACK=1 \
    XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" "$@"
}
# The app starts these same two files, in both versions.
cotal() { person timeout 900 /usr/bin/cotal-node /usr/lib/Cotal/runtime/dist/cotal.js "$@"; }
app() { printf '%s\n' "$1" | cotal daemon desktop; }

manager_path() { systemctl --user show-environment | sed -n 's/^PATH=//p'; }
no_tools() {
  local checked=0 found=0 name flags
  for flags in -lc -lic; do
    for name in "$@"; do
      checked=$((checked + 1))
      if person bash "$flags" "type -t $name" > /dev/null 2>&1; then found=$((found + 1)); echo "still there in bash $flags: $name" >&2; fi
    done
  done
  for name in "$@"; do
    checked=$((checked + 1))
    if (PATH=$(manager_path); type -P "$name" > /dev/null); then found=$((found + 1)); echo "still on the service's PATH: $name" >&2; fi
  done
  echo "looked for $# commands in a login shell, an interactive one and the user manager: $checked lookups, $found found"
  [ "$checked" = $((3 * $#)) ] && [ "$found" = 0 ]
}

install_package() {
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$1"
  test "$(dpkg-query -W -f='${Version}' cotal)" = "$(dpkg-deb -f "$1" Version)"
}
start_service() {
  local reply
  reply=$(app '{"op":"install"}' || true)
  printf '%s\n' "$reply"
  tail -n 1 <<< "$reply" | jq -e '.event == "result" and .ok == true and .result.installed == true' > /dev/null
}
service_version() { app '{"op":"status"}' 2> /dev/null | tail -n 1 | jq -r 'select(.ok == true) | .result.version'; }

begin "the computer has no Node, no npm and no Cotal"
rm -rf -- "$HOME/.nvm"
removed=0
while IFS= read -r dir; do
  [[ $dir == /* ]] || continue
  for name in "${tools[@]}" cotal; do
    if [ -e "$dir/$name" ] || [ -L "$dir/$name" ]; then sudo rm -f -- "$dir/$name"; removed=$((removed + 1)); echo "removed $dir/$name"; fi
  done
done < <({ printf '%s\n' "$PATH" "$default_path"; person bash -lc 'printf "%s\n" "$PATH"'; manager_path; } | tr : '\n' | sort -u)
echo "removed $removed commands"
for left in /home/linuxbrew /opt/hostedtoolcache/node /usr/local/lib/node_modules /usr/local/n; do
  [ ! -e "$left" ] || echo "left in place, on no search path: $left"
done
no_tools "${tools[@]}" cotal
for place in "$HOME/.cotal" "$config" "$HOME/.local/share/cotal" "$HOME/.local/state/cotal" "$HOME/.cache/cotal" \
  "$HOME/.config/systemd/user/cotal-daemon.service" /usr/lib/Cotal /usr/bin/cotal-node /usr/bin/cotal-desktop; do
  if [ -e "$place" ] || [ -L "$place" ]; then echo "already there: $place" >&2; exit 1; fi
done
pass

sudo apt-get update -qq

if [ "$mode" = older-version ]; then
  begin "the older version is installed and its background service starts"
  install_package "$old"
  start_service
  pass

  begin "the older version cannot set up its connections without npm, and records that"
  log=$(mktemp)
  if cotal ext seed 2> "$log"; then echo "the older version did not fail, so there is nothing to recover from" >&2; exit 1; fi
  cat "$log"
  grep -q 'npm is not on PATH' "$log"
  jq -e '.failed | test("npm is not on PATH")' "$config/seed/reconcile.cursor.json" > /dev/null
  pass
fi

begin "the package installs"
install_package "$new"
pass

if [ "$mode" = older-version ]; then
  begin "the background service moves to the new version by itself"
  answered=
  for ((i = 0; i < 60; i++)); do
    answered=$(service_version || true)
    [ "$answered" != "$want" ] || break
    sleep 5
  done
  echo "the service answers as version ${answered:-none}"
  test "$answered" = "$want"
  pass
else
  begin "the background service starts"
  start_service
  test "$(service_version)" = "$want"
  pass
fi

begin "Cotal sets up its connections to the agent apps"
cotal ext seed
expected=$(find /usr/lib/Cotal/runtime/seeded-connectors -mindepth 1 -maxdepth 1 -type d ! -name _shared | wc -l)
listing=$(cotal ext list --json)
jq -r '.result.items[] | "\(.pkg) \(.version)"' <<< "$listing"
test "$expected" -gt 0
jq -e --argjson expected "$expected" --arg want "$want" \
  '(.result.items | length) == $expected and all(.result.items[]; .version == $want) and (.warnings // [] | length) == 0' <<< "$listing" > /dev/null
# Each installed version keeps its connections in a folder of its own. The stamp there says they are complete.
stamp=$(find "$config/installs" -path "*/sets/$want/*/seed/stamp.json")
echo "complete: ${stamp:-no stamp}"
test "$(grep -c . <<< "$stamp")" = 1
test "$(jq -r .generation "$stamp")" = "$want"
test ! -e "${stamp%/*}/reconcile.cursor.json"
pass

begin "the app lists the agent apps it can install"
apps=$(app '{"op":"agent-apps"}' | tail -n 1)
jq -r '.result.apps[] | "\(.name) \(.state)"' <<< "$apps"
jq -e '.ok == true and (.result.apps | length) > 0' <<< "$apps" > /dev/null
pass

begin "there is still no Node and no npm on the computer"
no_tools "${tools[@]}"
pass
