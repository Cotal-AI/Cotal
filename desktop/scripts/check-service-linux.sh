#!/bin/bash
# Checks that a Cotal deb gives the computer one Cotal: the cotal command a person types, /usr/bin/cotal and the
# app's own /usr/lib/Cotal/bin/cotal are one installation and reach the same background service.
# Runs as an ordinary user on a disposable GitHub-hosted runner with the deb installed and a systemd user manager
# running. SETUP starts the service the way the app's Start service does. The cell then only reads.
#
#   check-service-linux.sh
set -euo pipefail
[ "$(id -u)" -ne 0 ] || { echo "Run as an ordinary user, not root." >&2; exit 2; }
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "This starts a background service: run it only on a disposable runner." >&2; exit 2; }

failures=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else failures=$((failures + 1)); echo "FAIL $1: expected [$3], got [$2]"; fi; }
bridge() { printf '%s\n' "$2" | timeout 120 "$1" daemon desktop; }

app=/usr/lib/Cotal/bin/cotal
want=$(dpkg-query -W -f='${Version}' cotal)
check "the deb's own Node exists" "$(test -x /usr/bin/cotal-node && echo yes || echo no)" yes

echo "== SETUP: the app's Start service request"
setup=$(bridge "$app" '{"op":"install"}' || true)
printf '%s\n' "$setup"
check "SETUP ends in a successful install result" "$(tail -n 1 <<< "$setup" | jq -c '[.event, .ok, .result.installed]')" '["result",true,true]'

unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
shopt -s nullglob
units=()
for found in "$unit_dir"/cotal-daemon*.service; do
  case "$(basename "$found")" in cotal-daemon-worker-*) ;; *) units+=("$(basename "$found")") ;; esac
done
echo "service units in $unit_dir: ${units[*]:-none}"
check "SETUP wrote one service unit" "${#units[@]}" 1
[ "${#units[@]}" = 1 ] || exit 1
check "the service unit is the default one, cotal-daemon.service" "${units[0]}" cotal-daemon.service
[ "${units[0]}" = cotal-daemon.service ] || exit 1
unit_file=$unit_dir/${units[0]}
unit=$(basename "$unit_file")

snapshot() {
  echo "link=$(readlink /usr/bin/cotal)"
  echo "unit_sha256=$(sha256sum "$unit_file" | cut -d' ' -f1)"
  systemctl --user show "$unit" --property=MainPID,InvocationID,ActiveState,FragmentPath
}

echo "== cell: one installation, one service"
before=$(snapshot)
printf '%s\n' "$before"
check "/usr/bin/cotal links to the app's command" "$(grep '^link=' <<< "$before")" "link=$app"
check "the service is active" "$(grep '^ActiveState=' <<< "$before")" ActiveState=active
check "the service runs from the unit file SETUP wrote" "$(grep '^FragmentPath=' <<< "$before")" "FragmentPath=$unit_file"

entries=0 same=0
for label in 'command -v cotal' /usr/bin/cotal "$app"; do
  entry=$label
  if [ "$label" = 'command -v cotal' ]; then
    entry=$(bash --noprofile --norc -lc 'command -v cotal')
    check "a login shell finds cotal at /usr/bin/cotal" "$entry" /usr/bin/cotal
  fi
  entries=$((entries + 1))
  check "$label: --version" "$("$entry" --version | head -n 1)" "cotal-ai $want"
  reply=$(bridge "$entry" '{"op":"about","ownership":true}' || true)
  printf '%s\n' "$reply"
  state=$(jq -rs 'if length == 1 and .[0].v == 1 and .[0].event == "result" and .[0].ok == true then .[0].result.ownership.state else "no-result" end' <<< "$reply")
  check "$label: ownership" "$state" same-installation
  [ "$state" != same-installation ] || same=$((same + 1))
done

after=$(snapshot)
check "the snapshot after the cell is the one before" "$after" "$before"
check "entries checked" "$entries" 3
check "entries that answered same-installation" "$same" 3

[ "$failures" = 0 ] && echo "ok: 3 entries, 3 same-installation, one service" || echo "$failures check(s) failed"
[ "$failures" = 0 ]
