#!/bin/bash
# Released packages only: the package's own updater, Cotal's signed repository, the system's own DNF and systemd.
set -uo pipefail
export LC_ALL=C DO_NOT_TRACK=1 COTAL_TELEMETRY=off
bad=0; state=/var/lib/cotal-package-update; old=$1; new=$2
ok() { if [ "$2" = "$3" ]; then echo "ok   $1: $2"; else echo "BAD  $1: $2 (wanted $3)"; bad=1; fi; }
. /etc/os-release; echo "info $PRETTY_NAME, $(readlink -f /usr/bin/dnf), $(rpm -qf --queryformat '%{VERSION}' "$(readlink -f /usr/bin/dnf)")"
have() { rpm -q --queryformat '%{VERSION}' cotal; }
keys() { rpm -q gpg-pubkey --queryformat '%{VERSION}\n' 2>/dev/null | sort | tr '\n' ' '; }
unit() {
  local before; before=$(ls $state/runs 2>/dev/null | sort); local began=$(date +%s)
  systemctl start "cotal-package-update@$1.service" 2>/dev/null; took=$(( $(date +%s) - began ))
  local file; file=$(comm -13 <(echo "$before") <(ls $state/runs 2>/dev/null | sort) | head -1)
  answer=$( [ -n "$file" ] && python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("/".join(str(r[k]) for k in ("outcome","code","stage","changed")))' "$state/runs/$file" || echo no-record)/$(have)
  echo "info $1 took $took s: $answer"; journalctl -u "cotal-package-update@$1.service" -n 12 --no-pager -o cat | cut -c1-200
}
install() { dnf install -y "/packages/Cotal-$1-1.x86_64.signed.rpm" > /tmp/o 2>&1 || { tail -5 /tmp/o; exit 1; }; systemctl daemon-reload; systemctl stop cotal-package-update.timer; echo "info timer $(systemctl is-enabled cotal-package-update.timer)"; }
if [ "$FROM_OLD" = yes ]; then
  install "$old"; before=$(keys)
  unit check; ok 'the released older package sees the new one' "$answer" "newer-available/None/check/no/$old"
  unit scheduled; ok 'its daily run installs it' "$answer" "installed/None/install/yes/$new"
else
  install "$old"; unit check; ok 'the older package answers that it cannot use this DNF' "${answer##*/}" "$old"
  dnf install -y "/packages/Cotal-$new-1.x86_64.signed.rpm" > /tmp/o 2>&1 || tail -5 /tmp/o; systemctl daemon-reload; systemctl stop cotal-package-update.timer; before=$(keys)
  ok 'installed by hand' "$(have)" "$new"
fi
runuser -u nobody -- bash /usr/lib/Cotal/package-update supported; ok 'an ordinary user asks whether this system is supported' $? 0
unit check; ok 'the new package looks and finds nothing newer' "$answer" "none/None/check/no/$new"
unit admin-install; ok 'an administrator starts it with nothing newer to install' "$answer" "none/None/check/no/$new"
ok 'the package is whole' "$(rpm -V cotal | head -3)" ''
ok 'no key went into the system keyring' "$(keys)" "$before"
ok 'the program answers' "$(cotal --version 2>/dev/null | head -1 | grep -o "$new" | head -1)" "$new"
exit $bad
