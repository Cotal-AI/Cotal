#!/usr/bin/env bash
# Run only as root in a clean, disposable container or VM with systemd as PID 1, polkitd and logind.
# Installs the package's polkit rule from the tree, makes a throwaway administrator, authorizes one start of the
# administrator install as a local active session, and then asks polkitd about two other units for the same process
# with no agent to answer. Prints fixed words only and exits 0 when both later checks still need authentication.
#
# Usage: check-linux-package-rule.sh <desktop source tree>
set -euo pipefail
export LC_ALL=C
[[ $EUID == 0 && $# == 1 && -d /run/systemd/system ]] || { echo 'refused: run as root on systemd with the desktop tree'; exit 2; }
systemd-detect-virt --quiet || { echo 'refused: not a disposable container or VM'; exit 2; }
for tool in pkcheck pkttyagent loginctl systemd-run; do
  command -v "$tool" >/dev/null || { echo "refused: $tool is missing"; exit 2; }
done
rule=$(realpath "$1")/src-tauri/installers/linux-update/49-cotal-package-update.rules
target=/usr/share/polkit-1/rules.d/49-cotal-package-update.rules
[[ -f $rule && ! -e $target ]] || { echo 'refused: the rule is missing from the tree or already installed'; exit 2; }

admin=cotal-rule-admin
user=cotal-rule-user
group=$(getent group sudo >/dev/null && echo sudo || echo wheel)
password=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')
work=$(mktemp -d)
cleanup() {
  [[ -n ${session_unit:-} ]] && systemctl stop "$session_unit" 2>/dev/null || :
  rm -f -- "$target"
  userdel -r "$admin" 2>/dev/null || :
  userdel -r "$user" 2>/dev/null || :
  rm -rf -- "$work"
}
trap cleanup EXIT
install -m 644 -- "$rule" "$target"
useradd -m -G "$group" "$admin"
useradd -m "$user"
printf '%s:%s\n' "$admin" "$password" | chpasswd
# polkitd rereads rules.d on change; give it a moment to load the new file.
sleep 2

# The subject: a process in a session that logind opened for the user, so polkit sees its seat, locality and activity.
session_unit=cotal-rule-subject
systemd-run --quiet --unit="$session_unit" --property=PAMName=login --property=User="$user" --property=TTYPath=/dev/tty9 \
  --property=StandardInput=tty-force /bin/sleep 600
sleep 2
subject=$(systemctl show -p MainPID --value "$session_unit")
[[ $subject =~ ^[0-9]+$ && $subject != 0 ]] || { echo 'subject: unread'; exit 1; }
session=$(loginctl show-user "$user" -p Sessions --value | awk '{ print $1 }')
local=$(loginctl show-session "$session" -p Remote --value 2>/dev/null | sed 's/^no$/yes/; s/^yes$/no/')
active=$(loginctl show-session "$session" -p Active --value 2>/dev/null)
echo "subject: local=${local:-unread} active=${active:-unread}"
# Our rule answers only a local active subject. Anywhere else this check cannot reach it, and must not pass.
[[ $local == yes && $active == yes ]] || { echo 'result: NOT REACHED (the subject is not a local active session)'; exit 1; }

check() {
  local unit=$1
  shift
  pkcheck --process "$subject" --action-id org.freedesktop.systemd1.manage-units --detail unit "$unit" --detail verb start "$@" \
    >/dev/null 2>&1
}
word() { case $1 in 0) echo authorized ;; 2) echo authentication-required ;; 3) echo dismissed ;; *) echo "other" ;; esac; }

# The control: before any approval, the switch's unit needs authentication.
status=0; check cotal-package-update@disable.service || status=$?
control=$(word "$status")
echo "control: $control"

# One approved start of the administrator install, answered by a text agent for the subject.
printf '%s\n' "$password" > "$work/answer"
status=0
pkttyagent --process "$subject" --fallback < "$work/answer" >/dev/null 2>&1 &
agent=$!
sleep 1
check cotal-package-update@admin-install.service --allow-user-interaction || status=$?
kill "$agent" 2>/dev/null || :
wait "$agent" 2>/dev/null || :
first=$(word "$status")
echo "first: $first"
[[ $first == authorized ]] || { echo 'result: NOT REACHED (the first authorization did not succeed)'; exit 1; }

# With no agent registered, the same process asks about two other units.
status=0; check cotal-package-update@disable.service || status=$?
disable_after=$(word "$status")
status=0; check ssh.service || status=$?
other_after=$(word "$status")
echo "disable after: $disable_after"
echo "other unit after: $other_after"
if [[ $control == authentication-required && $disable_after == authentication-required && $other_after == authentication-required ]]; then
  echo 'result: PASS'
else
  echo 'result: FAIL'
  exit 1
fi
