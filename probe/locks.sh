#!/bin/bash
# Released packages only: what the package's own updater answers when an administrator locks or excludes the package, or another program holds the package lock.
set -uo pipefail
export LC_ALL=C DO_NOT_TRACK=1 COTAL_TELEMETRY=off
bad=0; old=$1; new=$2; file=/packages/Cotal-$old-1.x86_64.signed.rpm; state=/var/lib/cotal-package-update
ok() { if [ "$2" = "$3" ]; then echo "ok   $1: $2"; else echo "BAD  $1: $2 (wanted $3)"; bad=1; fi; }
have() { rpm -q --queryformat '%{VERSION}' cotal; }
. /etc/os-release; echo "info $PRETTY_NAME, $(readlink -f /usr/bin/dnf), $(rpm -qf --queryformat '%{VERSION}' "$(readlink -f /usr/bin/dnf)")"
dnf install -y "$file" > /tmp/o 2>&1 || { tail -5 /tmp/o; exit 1; }
dnf install -y python3-dnf-plugin-versionlock > /tmp/o 2>&1 || { tail -5 /tmp/o; exit 1; }
systemctl daemon-reload; systemctl stop cotal-package-update.timer
ok 'the released updater, unchanged' "$(rpm -V cotal | head -3)" ''
fresh() { systemctl stop 'cotal-package-update@*.service' 2>/dev/null; rm -rf $state/runs/* $state/last-*.json $state/receipt.json $state/applied.json
  systemctl stop cotal-package-update.timer; dnf versionlock clear > /dev/null 2>&1; sed -i '/^exclude/d' /etc/dnf/dnf.conf; }
unit() { # <mode> [<wanted>]: outcome/code/stage/changed/installed version of that run's own record
  local before; before=$(ls $state/runs 2>/dev/null | sort); systemctl start "cotal-package-update@$1.service" 2>/dev/null
  local run; run=$(comm -13 <(echo "$before") <(ls $state/runs 2>/dev/null | sort) | head -1)
  answer=$( [ -n "$run" ] && python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("/".join(str(r[k]) for k in ("outcome","code","stage","changed")))' "$state/runs/$run" || echo no-record)/$(have)
  [ "$answer" = "${2:-$answer}" ] || journalctl -u "cotal-package-update@$1.service" -n 30 --no-pager -o cat | cut -c1-240
}
w=refused/held/check/no/$old
fresh; dnf versionlock add cotal > /tmp/o 2>&1 || tail -3 /tmp/o; for m in check install scheduled; do unit $m "$w"; ok "locked by an administrator, $m" "$answer" "$w"; done
fresh; sed -i '/^\[main\]/a excludepkgs=cotal' /etc/dnf/dnf.conf; echo "info excludepkgs lines: $(grep -c '^excludepkgs=cotal' /etc/dnf/dnf.conf)"; for m in check install scheduled; do unit $m "$w"; ok "excluded in dnf.conf, $m" "$answer" "$w"; done
fresh; sed -i '/^\[main\]/a exclude=c*l' /etc/dnf/dnf.conf; unit install "$w"; ok 'excluded with a pattern, install' "$answer" "$w"
fresh; lock=$(rpm -E '%{_rpmlock_path}')
python3 - "$lock" <<'P' &
import fcntl, os, sys, time
with open(sys.argv[1], 'a') as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX); open('/tmp/locked','w').close()
    end = time.time() + 240
    while time.time() < end and not os.path.exists('/tmp/unlock'): time.sleep(.2)
P
for _ in $(seq 100); do [ -e /tmp/locked ] && break; sleep .1; done; [ -e /tmp/locked ] && echo "info the package lock $lock is held" || { echo "BAD  the lock was not taken"; bad=1; }
systemctl start cotal-package-update@install.service 2>/dev/null; run=$(ls -t $state/runs | head -1)
answer=$(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("/".join(str(r[k]) for k in ("outcome","code","stage","changed")))' "$state/runs/$run"); touch /tmp/unlock; wait
answer=$answer/$(have); w=failed/busy/install/no/$old; ok 'another program holds the package lock' "$answer" "$w"
ok 'updates are not paused by that' "$(bash /usr/lib/Cotal/package-update paused)" clear
w=installed/None/install/yes/$new; unit scheduled "$w"; ok 'the next daily run installs the released version' "$answer" "$w"
ok 'the package is whole' "$(rpm -V cotal | head -3)" ''
exit $bad
