#!/bin/bash
# Checks the Cotal app package on a computer that has no Node, no npm, no other package manager for them and no Cotal files.
# Runs as an ordinary user on a disposable GitHub-hosted runner with a user session: a systemd user manager on Linux, the
# signed-in desktop on macOS. It deletes Node and the package managers from that runner first.
#
#   check-clean-computer.sh first-install <new .deb or .dmg>
#   check-clean-computer.sh older-version <new .deb or .dmg> <old .deb or .dmg>
#
# first-install: the package goes on, the background service starts and Cotal sets up its connections to the agent apps.
# older-version: a published version that needed npm ran here first, failed to set up those connections and recorded the
# failure. The new package goes on over it and reaches the same end with no repair.
# Signing in, a Manager and a started agent need a test account and are not part of this.
# macOS runs this with its own bash 3.2.
set -euo pipefail
mode=${1:-} new=${2:-} old=${3:-}
case "$mode:$#" in
  first-install:2) total=6 ;;
  older-version:3) total=8 ;;
  *) echo "usage: $0 first-install <new package> | older-version <new package> <old package>" >&2; exit 2 ;;
esac
[ "$(id -u)" -ne 0 ] || { echo "Run as an ordinary user, not root." >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "This deletes Node and installs Cotal: run it only on a disposable runner." >&2; exit 2; }
for package in "$new" ${old:+"$old"}; do
  case "$package" in /*) ;; *) echo "Name each package by its full path." >&2; exit 2 ;; esac
  [ -f "$package" ] || { echo "$package is missing." >&2; exit 2; }
done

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

config=$HOME/.config/cotal
case "$(uname -s)" in
  Linux)
    default_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    shell=/bin/bash
    session=(LANG=C.UTF-8 "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS")
    node=/usr/bin/cotal-node runtime=/usr/lib/Cotal/runtime
    places=("$HOME/.config/systemd/user/cotal-daemon.service" /usr/lib/Cotal /usr/bin/cotal-node /usr/bin/cotal-desktop)
    leftovers=(/home/linuxbrew /opt/hostedtoolcache/node /usr/local/lib/node_modules /usr/local/n)
    service_path() { systemctl --user show-environment | sed -n 's/^PATH=//p'; }
    package_version() { dpkg-deb -f "$1" Version; }
    install_package() {
      sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$1"
      test "$(dpkg-query -W -f='${Version}' cotal)" = "$(package_version "$1")"
    }
    prepare() { sudo apt-get update -qq; }
    ;;
  Darwin)
    default_path=/usr/bin:/bin:/usr/sbin:/sbin
    shell=$(/usr/bin/dscl . -read "/Users/$USER" UserShell | awk '{ print $2 }')
    session=(LANG=en_US.UTF-8 "TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)")
    app=/Applications/Cotal.app agent=$HOME/Library/LaunchAgents/ai.cotal.daemon.plist
    node=$app/Contents/MacOS/cotal-node runtime=$app/Contents/Resources/runtime
    places=("$app" "$agent" "$HOME/Library/Application Support/ai.cotal.desktop" "$(getconf DARWIN_USER_CACHE_DIR)cotal")
    leftovers=(/opt/homebrew/Cellar/node /usr/local/Cellar/node "$HOME/hostedtoolcache/node" /usr/local/lib/node_modules)
    # launchd gives the service the PATH in its plist, and before there is one, its own default.
    service_path() { if [ -f "$agent" ]; then /usr/bin/plutil -extract EnvironmentVariables.PATH raw "$agent"; else echo "$default_path"; fi; }
    work=$(mktemp -d)
    # A copy of the app from the disk image, as Finder makes it. Prints where it is.
    unpack() {
      local copy="$work/${1##*/}"
      if [ ! -d "$copy" ]; then
        mkdir "$copy" "$copy.image"
        hdiutil attach "$1" -mountpoint "$copy.image" -nobrowse -readonly -quiet
        /usr/bin/ditto "$copy.image/Cotal.app" "$copy/Cotal.app"
        hdiutil detach "$copy.image" -quiet
      fi
      echo "$copy/Cotal.app"
    }
    bundle_version() { /usr/bin/plutil -extract CFBundleShortVersionString raw "$1/Contents/Info.plist"; }
    package_version() { bundle_version "$(unpack "$1")"; }
    install_package() {
      local copy
      copy=$(unpack "$1")
      if [ -e "$app" ]; then mv "$app" "$work/replaced.app"; fi
      mv "$copy" "$app"
      rm -rf "$work/replaced.app"
      echo "installed version $(bundle_version "$app")"
    }
    prepare() { :; }
    ;;
  *) echo "This checks the Linux and macOS packages." >&2; exit 2 ;;
esac
places+=("$HOME/.cotal" "$config" "$HOME/.local/share/cotal" "$HOME/.local/state/cotal" "$HOME/.cache/cotal")
tools=(node nodejs npm npx corepack yarn yarnpkg pnpm pnpx bun bunx deno n nvm fnm volta asdf mise brew)

# What a person's session gives the app: none of the runner's own variables.
person() { env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL="$shell" PATH="$default_path" DO_NOT_TRACK=1 "${session[@]}" "$@"; }
# The app starts these same two files, in both versions.
cotal() { person /usr/bin/perl -e 'alarm shift; exec @ARGV or die "$!\n"' 900 "$node" "$runtime/dist/cotal.js" "$@"; }
app() { printf '%s\n' "$1" | cotal daemon desktop; }

no_tools() {
  local checked=0 found=0 name flags
  for flags in -lc -lic; do
    for name in "$@"; do
      checked=$((checked + 1))
      if person "$shell" "$flags" "command -v $name" < /dev/null > /dev/null 2>&1; then found=$((found + 1)); echo "still there in $shell $flags: $name" >&2; fi
    done
  done
  for name in "$@"; do
    checked=$((checked + 1))
    if (PATH=$(service_path); type -P "$name" > /dev/null); then found=$((found + 1)); echo "still on the service's PATH: $name" >&2; fi
  done
  echo "looked for $# commands in a login shell, an interactive one and on the service's PATH: $checked lookups, $found found"
  [ "$checked" = $((3 * $#)) ] && [ "$found" = 0 ]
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
  case "$dir" in /*) ;; *) continue ;; esac
  for name in "${tools[@]}" cotal; do
    if [ -e "$dir/$name" ] || [ -L "$dir/$name" ]; then sudo rm -f -- "$dir/$name"; removed=$((removed + 1)); echo "removed $dir/$name"; fi
  done
done < <({ printf '%s\n' "$PATH" "$default_path"; person "$shell" -lic 'printf "%s\n" "$PATH"' < /dev/null; service_path; } 2> /dev/null | tr : '\n' | sort -u)
echo "removed $removed commands"
for left in "${leftovers[@]}"; do
  [ ! -e "$left" ] || echo "left in place, on no search path: $left"
done
no_tools "${tools[@]}" cotal
for place in "${places[@]}"; do
  if [ -e "$place" ] || [ -L "$place" ]; then echo "already there: $place" >&2; exit 1; fi
done
pass

prepare
want=$(package_version "$new")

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
expected=$(find "$runtime/seeded-connectors" -mindepth 1 -maxdepth 1 -type d ! -name _shared | grep -c .)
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
