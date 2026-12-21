#!/usr/bin/env bash
# LAB, not product and not gated: measure how DNF and RPM answer a same-version reinstall of cotal under signature, and what the
# shipped worker's own rpm functions read from it. Predictions: lab/9435/PREDICTIONS.md, committed before this file.
#
# Runs as root inside a disposable Fedora or CentOS Stream container only, started by lab/9435/run-container.sh. Usage:
#   measure.sh <worker file> <output directory>
# It builds a throwaway signing key and the packages cotal 1.2.2, 1.2.3 and 1.2.4. It signs them and their repository as
# desktop/scripts/build-linux-repository.sh does, and writes the product's form of source file. Each row starts from a clean
# install of 1.2.3. It writes one raw file per row to the output directory (the command's exit, its untranslated output, and the
# fields the row reads), and a summary.txt with one line per row.
set -uo pipefail
# The untranslated messages, as the worker reads them.
export LC_ALL=C
unset LANGUAGE LANG
[[ $# -eq 2 ]] || { echo "usage: $0 <worker file> <output directory>" >&2; exit 2; }
worker=$1 out=$2
[[ $EUID -eq 0 ]] || { echo "run as root in a disposable container" >&2; exit 2; }
[[ -f /.dockerenv || -f /run/.containerenv ]] || { echo "run only inside a disposable container" >&2; exit 2; }
mkdir -p "$out"

root=$(mktemp -d /var/tmp/lab-9435.XXXXXX)
chmod 755 "$root"
arch=$(rpm -E '%{_arch}')
summary=$out/summary.txt
: > "$summary"
note() { printf '%s\n' "$*" >> "$summary"; }

# --- the worker's DNF pick, cut from package-update by name -----------------------------------------------------------------------
cut_function() { awk -v name="$1" '$0 ~ "^"name"\\(\\) \\{" { on = 1 } on { print } on && /^}/ { exit }' "$worker"; }
work=$root/work; mkdir -p "$work"
eval "$(cut_function rpm_dnf)"
eval "$(cut_function rpm_decision)"
declare -F rpm_dnf rpm_decision > /dev/null || { echo "could not cut rpm_dnf or rpm_decision from $worker" >&2; exit 2; }
resolved=$(readlink -f -- "$(command -v dnf)" 2>/dev/null)
if rpm_dnf; then picks=$dnf; else picks="none (rpm_dnf returned 1)"; fi
note "image=$(. /etc/os-release; echo "$ID-$VERSION_ID") dnf_resolves_to=$resolved worker_picks=$picks"
# On a system the worker refuses, the M rows still run, with the DNF there is, for the record.
dnf=${dnf:-$resolved}

# --- a throwaway key, signed packages and a signed repository ----------------------------------------------------------------------
export GNUPGHOME=$root/gnupg
mkdir -m 700 "$GNUPGHOME"
gpg --batch --passphrase '' --quick-generate-key 'Cotal Lab 9435 <lab@example.invalid>' rsa2048 sign 1d 2> /dev/null
fpr=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')
gpg --batch --armor --export "$fpr" > "$root/key.asc"
rpm --import "$root/key.asc"
cat > "$root/cotal.spec" <<'SPEC'
Name: cotal
Version: %{v}
Release: 1
Summary: Disposable lab package
License: MIT
%description
A package for the reinstall lab.
%install
mkdir -p %{buildroot}/usr/share/cotal-repo-test
echo %{v} > %{buildroot}/usr/share/cotal-repo-test/version
%files
/usr/share/cotal-repo-test/version
SPEC
for v in 1.2.2 1.2.3 1.2.4; do
  rpmbuild --quiet --define "_topdir $root/rpmbuild" --define "v $v" -bb "$root/cotal.spec" > /dev/null 2>&1 || { echo "rpmbuild $v failed" >&2; exit 2; }
done
pkgs=$root/rpmbuild/RPMS/$arch
for f in "$pkgs"/*.rpm; do rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${fpr}!" --resign "$f" > /dev/null 2>&1; done
publish() {  # publish <versions...>: a fresh signed repository holding exactly these versions
  rm -rf "$root/repo"; mkdir -p "$root/repo"
  for v in "$@"; do cp "$pkgs/cotal-$v-1.$arch.rpm" "$root/repo/"; done
  createrepo_c --quiet "$root/repo"
  gpg --batch --yes --local-user "$fpr" --detach-sign --armor --output "$root/repo/repodata/repomd.xml.asc" "$root/repo/repodata/repomd.xml"
}
mkdir -p "$root/repos"
printf '[cotal-desktop]\nname=Cotal Desktop\nbaseurl=file://%s/repo\nenabled=0\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s/key.asc\nincludepkgs=cotal\nskip_if_unavailable=0\n' \
  "$root" "$root" > "$root/repos/cotal.repo"
# The worker's own dnf options (rpm_candidate), in this scratch folder.
dnf_base=(--setopt="reposdir=$root/repos" --setopt="cachedir=$work/cache" --setopt="system_cachedir=$work/cache"
  --setopt="logdir=$work" --setopt=plugins=0 --repo=cotal-desktop)

# --- per-row state --------------------------------------------------------------------------------------------------------------------
fresh() {  # a clean 1.2.3 install, no lock and no exclude, and the repository holding the given versions
  rpm -e --nodeps cotal > /dev/null 2>&1
  rm -f /etc/dnf/versionlock.toml /etc/dnf/plugins/versionlock.list
  sed -i '/^excludepkgs=/d' /etc/dnf/dnf.conf 2> /dev/null
  rm -rf "$work/cache"
  publish "$@"
  rpm -U "$pkgs/cotal-1.2.3-1.$arch.rpm" > /dev/null 2>&1 || { echo "could not install 1.2.3" >&2; exit 2; }
}
lock() {  # a versionlock entry for cotal at a version, in the form the system's DNF reads
  if [[ ${dnf##*/} == dnf5 ]]; then
    printf 'version = "1.0"\n[[packages]]\nname = "cotal"\n[[packages.conditions]]\nkey = "evr"\ncomparator = "="\nvalue = "%s-1"\n' "$1" > /etc/dnf/versionlock.toml
  else
    mkdir -p /etc/dnf/plugins; printf 'cotal-0:%s-1.*\n' "$1" > /etc/dnf/plugins/versionlock.list
  fi
}
exclude() { grep -q '^\[main\]' /etc/dnf/dnf.conf 2> /dev/null || printf '[main]\n' >> /etc/dnf/dnf.conf; printf 'excludepkgs=cotal\n' >> /etc/dnf/dnf.conf; }
stamp() { printf 'installtime=%s installtid=%s inode=%s' "$(rpm -q --queryformat '%{INSTALLTIME}' cotal)" "$(rpm -q --queryformat '%{INSTALLTID}' cotal)" \
  "$(stat -c %i /usr/share/cotal-repo-test/version)"; }

row() {  # row <name> <command...>: run, record exit, output and the installed stamp before and after
  local name=$1; shift
  local before after status=0 output
  before=$(stamp)
  sleep 1.1  # so INSTALLTIME, in seconds, can change
  output=$("$@" 2>&1) || status=$?
  after=$(stamp)
  { printf 'exit=%s\nbefore: %s\nafter:  %s\n--- output ---\n%s\n' "$status" "$before" "$after" "$output"; } > "$out/$name.txt"
  local first; first=$(grep -m1 -E "Nothing to do|Reinstalling|aborted|not available|excluded|No match|Error" <<< "$output" | cut -c1-120)
  note "$name exit=$status changed=$([[ $before == "$after" ]] && echo no || echo yes) [$before] -> [$after] first=\"$first\""
}
dnfq() { "$dnf" "${dnf_base[@]}" "$@"; }

# --- the M rows -------------------------------------------------------------------------------------------------------------------
f=$pkgs/cotal-1.2.3-1.$arch.rpm
fresh 1.2.3;        row M1  dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.3;        row M2  dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.3; lock 1.2.3; row M3-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.3; lock 1.2.3; row M3-upgrade   dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.2 1.2.3; lock 1.2.2; row M4-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.2 1.2.3; lock 1.2.2; row M4-upgrade   dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.3; exclude; row M5-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.3; exclude; row M5-upgrade   dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.3;        row M6  rpm -F "$f"
fresh 1.2.3;        row M7a rpm -F --replacepkgs "$f"
fresh 1.2.3;        row M7b rpm -U --replacepkgs "$f"
fresh 1.2.4;        row M8-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.4;        row M8-upgrade   dnfq --assumeno upgrade cotal-1.2.3
# M8-tell: what the worker's own candidate query says in M4's state and in M8's.
fresh 1.2.2 1.2.3; lock 1.2.2; row M8-tell-M4state dnfq -q --setopt=disable_excludes='*' repoquery --available --queryformat '%{version}\n' cotal-1.2.3
fresh 1.2.4;                   row M8-tell-M8state dnfq -q --setopt=disable_excludes='*' repoquery --available --queryformat '%{version}\n' cotal-1.2.3
# M9 is read from M6, M7a and M7b's before/after stamps: INSTALLTIME, INSTALLTID and the file's inode.

# --- the W rows: the worker's own rpm_decision, and its install lines, as shipped -------------------------------------------------
target=1.2.3
decision() { local word; word=$(rpm_decision); printf 'word=%s\n' "$word"; }
fresh 1.2.3;                   row W1 decision
fresh 1.2.3; lock 1.2.3;       row W2 decision
fresh 1.2.2 1.2.3; lock 1.2.2; row W3 decision
fresh 1.2.3; exclude;          row W4 decision
fresh 1.2.4;                   row W5 decision
# The two install lines as package-update has them, with the staged file's name replaced by this package's path.
install_test=$(grep -m1 -E '^ *run timeout .* rpm --nosignature -F --test ' "$worker" | sed -e 's/^ *run //' -e "s|\"\./\\\${files\[0\]}\"|$f|")
install_line=$(grep -m1 -E '^ *run timeout .* rpm --nosignature -F "' "$worker" | sed -e 's/^ *run //' -e "s|\"\./\\\${files\[0\]}\"|$f|")
[[ $install_test == *"$f"* && $install_line == *"$f"* && $install_line != *--test* ]] || { echo "could not cut the install lines from $worker" >&2; exit 2; }
note "worker_install_test=$install_test"
note "worker_install_line=$install_line"
fresh 1.2.3; row W6 bash -c "$install_test" _
fresh 1.2.3; row W7 bash -c "$install_line" _
for r in W1 W2 W3 W4 W5; do sed -n 's/^word=//p' "$out/$r.txt" | head -1 | sed "s/^/$r rpm_decision=/" >> "$summary"; done

rpm -e --nodeps cotal > /dev/null 2>&1
rm -rf -- "$root"
note "done"
