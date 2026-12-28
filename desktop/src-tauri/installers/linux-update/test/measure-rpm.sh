#!/bin/bash
# Run inside a fresh Fedora container, never against the host package database.
set -euo pipefail
export LC_ALL=C
[[ -f /run/.containerenv || -f /.dockerenv ]] || { echo 'A fresh Fedora container is required.' >&2; exit 2; }
grep -qx 'ID=fedora' /etc/os-release
dnf5 -y install rpm-build python3 util-linux-script createrepo_c
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
for version in 1.0.0 1.0.1; do
  cat > "$work/probe.spec" <<EOF
Name: cotal-lock-measurement
Version: $version
Release: 1
Summary: Package transaction measurement
License: MIT
BuildArch: noarch
%description
Measures RPM transaction and reinstall behaviour.
%install
install -d %{buildroot}/usr/share/cotal-lock-measurement
echo %{version} > %{buildroot}/usr/share/cotal-lock-measurement/version
%files
/usr/share/cotal-lock-measurement/version
EOF
  rpmbuild -bb --define "_topdir $work" "$work/probe.spec" > "$work/rpmbuild.log" 2>&1 || { cat "$work/rpmbuild.log"; exit 1; }
done
old=$work/RPMS/noarch/cotal-lock-measurement-1.0.0-1.noarch.rpm
new=$work/RPMS/noarch/cotal-lock-measurement-1.0.1-1.noarch.rpm
rpm --nosignature -U "$old"
lock=$(rpm --eval '%{_rpmlock_path}')
[[ $lock == /* ]]

measure() {
  local label=$1 status=0 started
  shift
  started=$(date +%s%3N)
  "$@" </dev/null || status=$?
  printf '%s: exit=%s elapsed-ms=%s\n' "$label" "$status" "$(( $(date +%s%3N) - started ))"
}
with_lock() {
  rm -f "$work/locked"
  python3 - "$lock" "$work/locked" <<'PY' &
import fcntl, sys, time
from pathlib import Path
with open(sys.argv[1], 'a') as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX)
    Path(sys.argv[2]).touch()
    time.sleep(8)
PY
  local holder=$!
  while [[ ! -e $work/locked ]]; do kill -0 "$holder"; sleep 0.05; done
  measure "$@"
  wait "$holder"
}
with_lock 'rpm stdin /dev/null' rpm --nosignature -F "$new"
with_lock 'rpm stdin terminal' script -qec "rpm --nosignature -F '$new'" /dev/null
rpm --nosignature -U --oldpackage "$old"
with_lock 'dnf5 install stdin /dev/null' dnf5 -y install "$new"
[[ $(rpm -q --queryformat '%{VERSION}' cotal-lock-measurement) == 1.0.1 ]] || rpm --nosignature -U "$new"

createrepo_c "$work/RPMS/noarch"
repo=(--repofrompath="probe,file://$work/RPMS/noarch" --repo=probe)
measure 'dnf5 same-version upgrade' dnf5 "${repo[@]}" --assumeno upgrade cotal-lock-measurement-1.0.1
measure 'dnf5 same-version reinstall' dnf5 "${repo[@]}" --assumeno reinstall cotal-lock-measurement-1.0.1
measure 'dnf5 same-version reinstall with exclude' dnf5 "${repo[@]}" --exclude=cotal-lock-measurement --assumeno reinstall cotal-lock-measurement-1.0.1
dnf5 "${repo[@]}" versionlock exclude cotal-lock-measurement-1.0.1
measure 'dnf5 same-version reinstall with versionlock' dnf5 "${repo[@]}" --assumeno reinstall cotal-lock-measurement-1.0.1
dnf5 versionlock clear
identity() { rpm -q --queryformat '%{VERSION} %{DBINSTANCE} %{INSTALLTID}\n' cotal-lock-measurement; }
echo "before: $(identity)"
measure 'same-version freshen' rpm --nosignature -F "$new"
echo "after freshen: $(identity)"
measure 'same-version freshen with replacepkgs' rpm --nosignature --replacepkgs -F "$new"
echo "after freshen with replacepkgs: $(identity)"
measure 'same-version upgrade with replacepkgs' rpm --nosignature --replacepkgs -U "$new"
echo "after upgrade with replacepkgs: $(identity)"
