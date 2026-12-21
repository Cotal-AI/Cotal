#!/usr/bin/env bash
# Reproduces AGTEC-9355 item 4: the Linux package worker's dnf5 calls write /var/log as root, outside the updater's state
# folder, because dnf_base sets no logdir. In one disposable fedora:44 container, as root, as the unit runs.
#
#   repro-dnf-logdir.sh <tree> <out>
#
# <tree> is a read-only export of main 364538489d; desktop/src-tauri/installers/linux-update is mounted read-only. <out>
# must be an existing empty directory; nothing is written anywhere else. The host needs only docker. One container is
# created under a unique name prefix and removed on exit. It installs its packages over docker's default network; the dnf
# calls under test read only a local file:// repository.
#
# What is driven is the shipped worker's own code. The functions rpm_dnf, rpm_candidate and rpm_decision, and the download
# line of install_rpm, are cut from package-update by name and sourced, so their dnf arguments are the shipped ones byte for
# byte. Running the whole worker would need systemd's invocation id, the state folder and an install; instead these are
# stubbed, and none of them is a dnf call: fail, record, receipt and at_stage (write a line to the case log), app and key
# (the lab's repository file and key), installed_version (rpm -q, as shipped). run is cut from the worker unchanged.
#
#   W   the worker's calls as shipped: repoquery --refresh, the --assumeno upgrade decision, and the download.
#   C   control: the same calls, after the lab appends --setopt=logdir=<scratch> to the worker's dnf_base.
# For each, the size and mtime of every file under /var/log whose name starts with dnf are recorded before and after, and,
# for C, every file in the scratch folder. The worker's answers are recorded too, so a call that failed early is visible.
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

FEDORA_IMAGE=fedora:44
# package-update at main 364538489d1bd8ceda94d2dad8ea108f65bcc215.
EXPECTED_SHA256=a6d8b9c1032bf777bbdf52156c69506825aaddfad5ed7b9f7c2b3a93f34bdcd9

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
worker=$1/desktop/src-tauri/installers/linux-update/package-update
[[ -f $worker ]] || setup_failed "$1 has no desktop/src-tauri/installers/linux-update/package-update"
[[ $(sha256sum < "$worker" | cut -c1-64) == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold package-update of 364538489d'
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=dnflog-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() { docker rm -f "$prefix-lab" > /dev/null 2>&1 || :; }
trap cleanup EXIT

# Passed as an argument, not on stdin, so no command inside can read the rest of the script.
read -r -d '' lab <<'LAB' || :
set -euo pipefail
export LC_ALL=C
trap 'chown -R "$HOST_UID:$HOST_GID" /out || :' EXIT
step() { printf '\n== setup: %s\n' "$*"; }
shipped=/worker/package-update

step 'tools'
dnf install -y -q rpm-build rpm-sign createrepo_c gnupg2 > /dev/null
readlink -f "$(command -v dnf)"
dnf --version | head -n 1
(( EUID == 0 ))

step 'a signed local repository holding cotal 1.0.1, and cotal 1.0.0 installed'
root=/lab
mkdir -m 755 $root
export GNUPGHOME=$root/gnupg
mkdir -m 700 "$GNUPGHOME"
gpg --batch --passphrase '' --quick-generate-key 'Cotal Lab <lab@example.invalid>' rsa2048 sign 1d 2> /dev/null
fingerprint=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !n++ { print $10 }')
gpg --batch --armor --export "$fingerprint" > $root/key.asc
cat > $root/cotal.spec <<'SPEC'
Name: cotal
Version: %{fixture_version}
Release: 1
Summary: lab package
License: MIT
%description
A package for the dnf log lab.
%install
mkdir -p %{buildroot}/usr/share/cotal-lab
echo %{fixture_version} > %{buildroot}/usr/share/cotal-lab/version
%files
/usr/share/cotal-lab/version
SPEC
for v in 1.0.0 1.0.1; do
  rpmbuild --quiet --define "_topdir $root/rpmbuild" --define "debug_package %{nil}" --define "fixture_version $v" -bb $root/cotal.spec
done
arch=$(rpm -E '%{_arch}')
mkdir -p $root/repo/rpm/$arch
cp $root/rpmbuild/RPMS/$arch/cotal-1.0.1-1.$arch.rpm $root/repo/rpm/$arch/
rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${fingerprint}!" --resign $root/repo/rpm/$arch/*.rpm > /dev/null
createrepo_c -q $root/repo/rpm/$arch
gpg --batch --local-user "${fingerprint}!" --armor --output $root/repo/rpm/$arch/repodata/repomd.xml.asc --detach-sign $root/repo/rpm/$arch/repodata/repomd.xml
rpm -i --nosignature $root/rpmbuild/RPMS/$arch/cotal-1.0.0-1.$arch.rpm
[[ $(rpm -q --queryformat '%{VERSION}' cotal) == 1.0.0 ]]
# The repository file the worker reads, as prepare-linux-repository.mjs writes it, with the lab's file:// address and key.
mkdir -p $root/app
printf '[cotal-desktop]\nname=Cotal Desktop\nbaseurl=file://%s/repo/rpm/$basearch\nenabled=0\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s/key.asc\nincludepkgs=cotal\nskip_if_unavailable=0\n' \
  "$root" "$root" > $root/app/cotal.repo
# dnf5 imports a repository key into the rpm database on first use when it is asked to; the worker's -qy says yes.
cat $root/app/cotal.repo

step "the worker's code, cut from package-update by name"
# A one-line function ("name() { ...; }") is its own line; any other runs from "name() {" to the first "}" at column 0.
cut_function() {
  awk -v name="$1" '
    !on && index($0, name "() {") == 1 { if ($0 ~ /\}$/) { print; exit } on = 1 }
    on { print } on && /^\}$/ { exit }' "$shipped"
}
for name in run rpm_dnf rpm_candidate newer rpm_decision version; do
  cut_function $name > $root/fn-$name.sh
  [[ -s $root/fn-$name.sh ]] || { echo "no function $name in package-update" >&2; exit 1; }
done
grep -x '  run timeout -k 15 300 "$dnf" "${dnf_opts\[@\]}" download --arch="$arch" "cotal-$target"' "$shipped" > $root/download-line.sh
[[ $(wc -l < $root/download-line.sh) == 1 ]]
installed_line=$(grep -c '^    rpm -q --queryformat '"'"'%{VERSION}'"'"' cotal$' "$shipped")
[[ $installed_line == 1 ]]
wc -l $root/fn-*.sh $root/download-line.sh
# Each cut is exactly the shipped text: a one-line function is one line, the others end at their own closing brace.
[[ $(wc -l < $root/fn-newer.sh) == 1 && $(wc -l < $root/fn-version.sh) == 1 ]]
for name in run rpm_dnf rpm_candidate rpm_decision; do [[ $(tail -n 1 $root/fn-$name.sh) == '}' ]]; done
grep -Fxq '  dnf_opts=(-qy "${dnf_base[@]}")' $root/fn-rpm_candidate.sh

# drive <case> <extra dnf_base option or nothing>: the worker's rpm path from rpm_dnf to the download, in a new $work.
drive() {
  local case=$1 extra=${2:-}
  (
    set -euo pipefail
    work=$(mktemp -d)
    chmod 755 "$work"
    cd "$work"
    app=$root/app key=$root/key.asc kind=rpm
    log=/out/$case.worker.log
    fail() { echo "fail $1" >> "$log"; exit 1; }
    record() { echo "record $*" >> "$log"; }
    receipt() { echo "receipt $*" >> "$log"; }
    at_stage() { echo "stage $1" >> "$log"; }
    installed_version() { rpm -q --queryformat '%{VERSION}' cotal; }
    for name in run rpm_dnf newer rpm_decision version; do source $root/fn-$name.sh; done
    if [[ -n $extra ]]; then
      # The control: one line is inserted into the cut rpm_candidate, just before the shipped dnf_opts line, so dnf_base
      # holds the extra option before any dnf call reads it. The rest of the function is the shipped text.
      awk -v add="  dnf_base+=($extra)" '$0 == "  dnf_opts=(-qy \"${dnf_base[@]}\")" { print add } { print }' \
        $root/fn-rpm_candidate.sh > $root/fn-rpm_candidate.$case.sh
      [[ $(diff $root/fn-rpm_candidate.sh $root/fn-rpm_candidate.$case.sh | grep -c '^>') == 1 ]] || fail control-not-applied
      source $root/fn-rpm_candidate.$case.sh
    else
      source $root/fn-rpm_candidate.sh
    fi
    rpm_dnf || fail unsupported
    echo "dnf $dnf" >> "$log"
    rpm_candidate
    echo "candidate $candidate_version from $from" >> "$log"
    echo "decision $(rpm_decision)" >> "$log"
    source $root/download-line.sh
    shopt -s nullglob
    files=(*.rpm)
    echo "downloaded ${#files[@]} ${files[*]}" >> "$log"
    echo "dnf_base ${dnf_base[*]}" >> "$log"
    rm -rf -- "$work"
  )
}

# snapshot <file>: every file under /var/log whose name starts with dnf, with its size, mtime and owner.
snapshot() {
  find /var/log -maxdepth 2 -name 'dnf*' -type f -printf '%p size=%s mtime=%T@ owner=%u\n' 2> /dev/null | sort > "$1"
}

step 'case W: the shipped calls'
# Setup's own dnf install wrote /var/log; every dnf file there is removed, so each case starts from none.
find /var/log -maxdepth 2 -name 'dnf*' -type f -delete
snapshot /out/W.before
code=0; drive W || code=$?
echo "$code" > /out/W.exit
snapshot /out/W.after
cat /out/W.before /out/W.after /out/W.worker.log

step 'case C: the same calls with logdir in the worker dnf_base'
find /var/log -maxdepth 2 -name 'dnf*' -type f -delete
mkdir -m 755 $root/scratch-log
snapshot /out/C.before
code=0; drive C "--setopt=logdir=$root/scratch-log" || code=$?
diff $root/fn-rpm_candidate.sh $root/fn-rpm_candidate.C.sh > /out/C.control-diff || :
echo "$code" > /out/C.exit
snapshot /out/C.after
find $root/scratch-log -type f -printf '%f size=%s\n' | sort > /out/C.scratch
cat /out/C.before /out/C.after /out/C.scratch /out/C.worker.log
touch /out/ready
LAB

status=0
docker run --name "$prefix-lab" -v "$tree/desktop/src-tauri/installers/linux-update:/worker:ro" -v "$out:/out" \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" "$FEDORA_IMAGE" bash -c "$lab" > "$out/lab.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/ready ]] || setup_failed "the lab stopped with exit $status; see $out/lab.log"

# A dnf log file is one whose name starts with dnf under /var/log.
grew() { # grew <before> <after>: the dnf log files that appeared or changed size
  join -a 2 -e none -o 2.1,1.2,2.2 <(sed 's/ mtime=.*//; s/ size=/ /' "$1" | sort) <(sed 's/ mtime=.*//; s/ size=/ /' "$2" | sort) \
    | awk '$2 != $3 { print $1 }' | paste -sd' '
}
w_grew=$(grew "$out/W.before" "$out/W.after")
c_grew=$(grew "$out/C.before" "$out/C.after")
c_scratch=$(awk '{ print $1 }' "$out/C.scratch" | paste -sd' ')
w_calls=$(grep -c '^downloaded 1 ' "$out/W.worker.log" || :)
c_calls=$(grep -c '^downloaded 1 ' "$out/C.worker.log" || :)
{
  printf 'W exit=%s downloaded=%s decision="%s" /var/log dnf files that appeared or grew: [%s]\n' "$(cat "$out/W.exit")" "$w_calls" \
    "$(sed -n 's/^decision //p' "$out/W.worker.log")" "$w_grew"
  printf 'C exit=%s downloaded=%s decision="%s" /var/log dnf files that appeared or grew: [%s] scratch: [%s]\n' "$(cat "$out/C.exit")" "$c_calls" \
    "$(sed -n 's/^decision //p' "$out/C.worker.log")" "$c_grew" "$c_scratch"
} > "$out/cases.txt"
reproduced=no control=fail
[[ $(cat "$out/W.exit") == 0 && $w_calls == 1 && $w_grew == *dnf5.log* ]] && reproduced=yes
[[ $(cat "$out/C.exit") == 0 && $c_calls == 1 && -z $c_grew && $c_scratch == *dnf5.log* ]] && control=pass
echo "reproduced item4=$reproduced control C=$control" > "$out/tally.txt"
cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum lab.log W.before W.after W.worker.log C.before C.after C.scratch C.worker.log cases.txt tally.txt)
