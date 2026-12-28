#!/bin/bash
# What DNF4 answers to the questions the Cotal updater asks. Runs as root in a throwaway container.
set -uo pipefail
export LC_ALL=C
. /etc/os-release
say() { printf 'fact %s\n' "$*"; }
say "system $PRETTY_NAME"
say "dnf $(dnf --version 2>/dev/null | head -1), program $(readlink -f "$(command -v dnf)"), rpm $(rpm --version)"
say "plugins present: $(rpm -qa 'python3-dnf-plugin*' 'dnf-plugins-core' 'libdnf*' | sort | tr '\n' ' ')"
say "rpm lock path $(rpm -E '%{_rpmlock_path}')"
old=/packages/Cotal-0.243.1-1.x86_64.signed.rpm
say "needs: $(rpm -qp --requires "$old" 2>/dev/null | grep -v '^rpmlib' | tr '\n' ' ')"
try() { local label=$1; shift; "$@" > /tmp/o 2>&1; local rc=$?; say "$label: exit $rc"; [ $rc = 0 ] || grep -iE 'nothing provides|error|problem|conflict' /tmp/o | sort -u | head -8 | sed 's/^/     /'; return $rc; }
installed=no
if try 'install from its own repositories' dnf install -y "$old"; then installed=plain
else
  case " $ID ${ID_LIKE:-} " in *rhel*|*centos*) dnf install -y epel-release dnf-plugins-core > /tmp/o 2>&1 || dnf install -y "https://dl.fedoraproject.org/pub/epel/epel-release-latest-${VERSION_ID%%.*}.noarch.rpm" dnf-plugins-core > /tmp/o 2>&1; dnf config-manager --set-enabled crb > /dev/null 2>&1 || dnf config-manager --set-enabled powertools > /dev/null 2>&1;; esac
  try 'install with EPEL and CRB' dnf install -y "$old" && installed=epel
fi
if [ $installed = no ]; then
  # The questions about DNF itself can still be asked: the package alone, its needs ignored.
  try 'package alone, needs ignored' rpm -i --nosignature --nodeps "$old"
fi
say "installed: $(rpm -q cotal)"
say "its Node starts: $(/usr/bin/cotal-node --version 2>&1 | head -1)"
say "its command starts: $(COTAL_TELEMETRY=off /usr/bin/cotal --version 2>&1 | head -1)"
app=/usr/lib/Cotal; mkdir -p /w/repos; ln -s $app/cotal.repo /w/repos/cotal.repo; arch=$(rpm -E '%{_arch}')
base=(--setopt=reposdir=/w/repos --setopt=cachedir=/w/cache --setopt=system_cachedir=/w/cache --setopt=logdir=/w --repo=cotal-desktop)
ask() { local label=$1; shift; "$@" < /dev/null > /tmp/o 2>&1; local rc=$?; printf 'ask  %s: exit %s\n' "$label" "$rc"; head -c 1500 /tmp/o | sed 's/^/     /'; }
newest=$(dnf -qy "${base[@]}" --setopt=plugins=0 --refresh --setopt=disable_excludes='*' repoquery --available --latest-limit=1 --arch="$arch" --queryformat '%{version}' cotal 2>/tmp/o); say "newest signed version: $newest"; head -5 /tmp/o | sed 's/^/     /'
say "all versions: $(dnf -qy "${base[@]}" --setopt=plugins=0 repoquery --showduplicates --arch="$arch" --queryformat '%{version}' cotal 2>/dev/null | tr '\n' ' ')"
none=("${base[@]}" --setopt=plugins=0); lock=("${base[@]}" '--disableplugin=*' --enableplugin=versionlock)
ask 'upgrade, no plugins' dnf "${none[@]}" --assumeno upgrade "cotal-$newest"
ask 'upgrade, versionlock allowed but not installed' dnf "${lock[@]}" --assumeno upgrade "cotal-$newest"
ask 'reinstall of a version that is not there' dnf "${none[@]}" --assumeno reinstall "cotal-0.243.1"
echo 'exclude=cotal' >> /etc/dnf/dnf.conf
ask 'upgrade, exclude in dnf.conf' dnf "${none[@]}" --assumeno upgrade "cotal-$newest"
sed -i '/^exclude=cotal$/d' /etc/dnf/dnf.conf
try 'install versionlock' dnf install -y python3-dnf-plugin-versionlock || try 'install versionlock, other name' dnf install -y 'dnf-command(versionlock)'
ask 'lock the installed version' dnf versionlock add cotal
ask 'upgrade, locked, no plugins' dnf "${none[@]}" --assumeno upgrade "cotal-$newest"
ask 'upgrade, locked, versionlock read' dnf "${lock[@]}" --assumeno upgrade "cotal-$newest"
ask 'newest with every exclude lifted, versionlock read' dnf -qy "${lock[@]}" --setopt=disable_excludes='*' repoquery --available --latest-limit=1 --arch="$arch" --queryformat '%{version}' cotal
dnf versionlock clear > /dev/null 2>&1
ask 'exclude by versionlock' dnf versionlock exclude "cotal-$newest"
ask 'upgrade, excluded by versionlock' dnf "${lock[@]}" --assumeno upgrade "cotal-$newest"
dnf versionlock clear > /dev/null 2>&1
ask 'upgrade, versionlock installed and empty' dnf "${lock[@]}" --assumeno upgrade "cotal-$newest"
mkdir -p /w/d1 /w/d2; cd /w/d1
ask 'download command, no plugins' dnf -qy "${none[@]}" download --arch="$arch" "cotal-$newest"; ls -la /w/d1
ask 'download with upgrade --downloadonly' dnf -y "${none[@]}" --downloadonly --downloaddir=/w/d2 upgrade "cotal-$newest"; ls -la /w/d2
ask 'location of the file' dnf -qy "${none[@]}" repoquery --location --arch="$arch" "cotal-$newest"
cd /; f=$(ls /w/d2/*.rpm 2>/dev/null | head -1)
if [ -n "$f" ]; then
  mkdir -p /w/keys; key=/usr/share/keyrings/cotal-archive.asc
  ask 'import the key into a private keyring' rpmkeys --dbpath /w/keys --import "$key"
  ask 'check the signature' rpmkeys --dbpath /w/keys --define '_pkgverify_level signature' --checksig "$f"
  ask 'same check with an empty keyring' rpmkeys --dbpath /w/none --define '_pkgverify_level signature' --checksig "$f"
  ask 'test transaction' rpm --nosignature -F --test "$f"
  p=$(rpm -E '%{_rpmlock_path}'); python3 --version > /dev/null 2>&1 && py=python3 || py=/usr/libexec/platform-python
  $py - "$p" <<'P' &
import fcntl, sys, time
with open(sys.argv[1], 'a') as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX); open('/w/locked','w').close(); time.sleep(8)
P
  for _ in $(seq 100); do [ -e /w/locked ] && break; sleep .1; done
  ask 'install while another program holds the lock' rpm --nosignature -F "$f"; wait
  ask 'header before' rpm -q --queryformat '%{VERSION} %{DBINSTANCE}\n' cotal
  ask 'install' rpm --nosignature -F "$f"
  ask 'header after' rpm -q --queryformat '%{VERSION} %{DBINSTANCE}\n' cotal
  ask 'reinstall of the newest' dnf "${none[@]}" --assumeno reinstall "cotal-$newest"
  dnf versionlock add cotal > /dev/null 2>&1; ask 'reinstall of the newest, locked to it' dnf "${lock[@]}" --assumeno reinstall "cotal-$newest"; dnf versionlock clear > /dev/null 2>&1
  dnf versionlock exclude "cotal-$newest" > /dev/null 2>&1; ask 'reinstall of the newest, excluded' dnf "${lock[@]}" --assumeno reinstall "cotal-$newest"
fi
say done
