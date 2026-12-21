#!/usr/bin/env bash
# LAB, not product and not gated: measure how DNF and RPM answer a same-version reinstall of cotal under signature, and what the
# shipped worker's own rpm functions read from it. Predictions: lab/9435/PREDICTIONS.md, and for the DNF rows with the worker's own
# lookup first, lab/9435/PREDICTIONS-dnf.md, each committed before the script it checks.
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
for fn in rpm_dnf rpm_decision rpm_candidate run installed_version newer; do eval "$(cut_function "$fn")"; done
eval "$(grep -m1 '^version() ' "$worker")"
declare -F rpm_dnf rpm_decision rpm_candidate run installed_version newer version > /dev/null \
  || { echo "could not cut the worker's rpm functions from $worker" >&2; exit 2; }
# The worker's own fail records the run and exits. Here a failure of the worker's lookup only names its code, so the row can read
# SETUP FAILED instead of ending the lab.
fail() { lookup_failed=$1; return 1; }
resolved=$(readlink -f -- "$(command -v dnf)" 2>/dev/null)
if rpm_dnf; then picks=$dnf; worker_dnf=yes; else picks="none (rpm_dnf returned 1)"; worker_dnf=no; fi
note "image=$(. /etc/os-release; echo "$ID-$VERSION_ID") dnf_resolves_to=$resolved worker_picks=$picks"
# On a system the worker refuses, no DNF row applies: each reads not-applicable, and only the refusal is recorded.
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
# The worker's own source file and key, where its rpm_candidate looks for them ($app/cotal.repo, linked into its scratch reposdir).
app=$root/app; mkdir -p "$app"
cp "$root/repos/cotal.repo" "$app/cotal.repo"
kind=rpm

# --- per-row state --------------------------------------------------------------------------------------------------------------------
fresh() {  # a clean 1.2.3 install, no lock and no exclude, and the repository holding the given versions
  rpm -e --nodeps cotal > /dev/null 2>&1
  rm -f /etc/dnf/versionlock.toml /etc/dnf/plugins/versionlock.list
  sed -i '/^excludepkgs=/d' /etc/dnf/dnf.conf 2> /dev/null
  publish "$@"
  newest=${*: -1}
  rpm -U "$pkgs/cotal-1.2.3-1.$arch.rpm" > /dev/null 2>&1 || { echo "could not install 1.2.3" >&2; exit 2; }
}
# The worker's own first DNF call, in a fresh scratch folder as each worker run has: rpm_candidate's refreshed repoquery, whose -y
# imports the repository's key into that folder's cache. The row's DNF calls then use the same dnf_base, so the same cache. It
# returns 0 only when rpm_candidate ended with candidate_version (its global; its own `candidate` is local) equal to the newest version
# the row published.
lookup() {
  rm -rf "$work"; mkdir -p "$work"; cd "$work" || return 1
  lookup_failed='' candidate_version='' target='' from=''
  rpm_candidate > /dev/null 2>&1
  cd / || return 1
  [[ -z $lookup_failed && $candidate_version == "$newest" ]]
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
# A DNF row: not applicable where the worker refuses its DNF; SETUP FAILED unless the worker's lookup loaded the repository;
# otherwise measured, in the lookup's cache.
dnf_row() {
  local name=$1; shift
  if [[ $worker_dnf != yes ]]; then printf 'not-applicable: the worker refuses this DNF\n' > "$out/$name.txt"; note "$name not-applicable"; return; fi
  if ! lookup; then
    printf 'SETUP FAILED: the worker lookup ended with code=%s candidate=%s, not %s\n' "${lookup_failed:-none}" "${candidate_version:-none}" "$newest" > "$out/$name.txt"
    { printf -- '--- lookup output ---\n'; cat "$work/output" "$work/error" 2> /dev/null; } >> "$out/$name.txt"
    note "$name SETUP-FAILED lookup_code=${lookup_failed:-none} candidate=${candidate_version:-none} expected=$newest"
    return
  fi
  row "$name" "$@"
}

# --- the M rows -------------------------------------------------------------------------------------------------------------------
f=$pkgs/cotal-1.2.3-1.$arch.rpm
fresh 1.2.3;                   dnf_row M1  dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.3;                   dnf_row M2  dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.3; lock 1.2.3;       dnf_row M3-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.3; lock 1.2.3;       dnf_row M3-upgrade   dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.2 1.2.3; lock 1.2.2; dnf_row M4-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.2 1.2.3; lock 1.2.2; dnf_row M4-upgrade   dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.3; exclude;          dnf_row M5-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.3; exclude;          dnf_row M5-upgrade   dnfq --assumeno upgrade cotal-1.2.3
fresh 1.2.3;                   row M6  rpm -F "$f"
fresh 1.2.3;                   row M7a rpm -F --replacepkgs "$f"
fresh 1.2.3;                   row M7b rpm -U --replacepkgs "$f"
fresh 1.2.4;                   dnf_row M8-reinstall dnfq --assumeno reinstall cotal-1.2.3
fresh 1.2.4;                   dnf_row M8-upgrade   dnfq --assumeno upgrade cotal-1.2.3
# M8-tell: what the worker's own candidate query says in M4's state and in M8's.
fresh 1.2.2 1.2.3; lock 1.2.2; dnf_row M8-tell-M4state dnfq -q --setopt=disable_excludes='*' repoquery --available --queryformat '%{version}\n' cotal-1.2.3
fresh 1.2.4;                   dnf_row M8-tell-M8state dnfq -q --setopt=disable_excludes='*' repoquery --available --queryformat '%{version}\n' cotal-1.2.3
# M9 is read from M6, M7a and M7b's before/after stamps: INSTALLTIME, INSTALLTID and the file's inode.

# --- the W rows: the worker's own rpm_decision, and its install lines, as shipped -------------------------------------------------
# Each asks about the installed version: rpm_candidate set target to the newest published, so it is set back to 1.2.3.
decision() { local word; target=1.2.3; word=$(rpm_decision); printf 'word=%s\n' "$word"; }
fresh 1.2.3;                   dnf_row W1 decision
fresh 1.2.3; lock 1.2.3;       dnf_row W2 decision
fresh 1.2.2 1.2.3; lock 1.2.2; dnf_row W3 decision
fresh 1.2.3; exclude;          dnf_row W4 decision
fresh 1.2.4;                   dnf_row W5 decision
# The two install lines as package-update has them, with the staged file's name replaced by this package's path.
install_test=$(grep -m1 -E '^ *run timeout .* rpm --nosignature -F --test ' "$worker" | sed -e 's/^ *run //' -e "s|\"\./\\\${files\[0\]}\"|$f|")
install_line=$(grep -m1 -E '^ *run timeout .* rpm --nosignature -F "' "$worker" | sed -e 's/^ *run //' -e "s|\"\./\\\${files\[0\]}\"|$f|")
[[ $install_test == *"$f"* && $install_line == *"$f"* && $install_line != *--test* ]] || { echo "could not cut the install lines from $worker" >&2; exit 2; }
note "worker_install_test=$install_test"
note "worker_install_line=$install_line"
fresh 1.2.3; row W6 bash -c "$install_test" _
fresh 1.2.3; row W7 bash -c "$install_line" _
for r in W1 W2 W3 W4 W5; do
  word=$(sed -n 's/^word=//p' "$out/$r.txt" | head -1)
  note "$r rpm_decision=${word:-$(head -c 40 "$out/$r.txt")}"
done

rpm -e --nodeps cotal > /dev/null 2>&1
rm -rf -- "$root"
note "done"
