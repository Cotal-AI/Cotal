#!/usr/bin/env bash
# The item 4 fix-head run: repro-dnf-logdir.sh's four cases against lane/linux-worker-dnf-logdir 5e4b9f71ec, where every
# worker dnf5 call, rpm_dnf's --version included, passes --setopt=logdir=$work. W, the worker as shipped at the fix head,
# must write nothing to /var/log and must log into its own $work. In one disposable fedora:44 container, as root.
#
#   fixhead-4.sh <tree> <out>
#
# <tree> is a read-only export of lane/linux-worker-dnf-logdir 5e4b9f71ec; desktop/src-tauri/installers/linux-update is mounted read-only. <out>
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
# The worker makes four dnf5 calls here: rpm_dnf's `dnf5 --version`, rpm_candidate's repoquery --refresh, rpm_decision's
# --assumeno upgrade, and the download. At the fix head all four carry --setopt=logdir=$work.
#   W   as shipped at the fix head. Its $work/dnf5.log is copied to <out> as W.work.dnf5.log before $work is removed.
#   C   --setopt=logdir=<scratch> appended to dnf_base after the shipped logdir, so the last three carry both.
#   C2  --config=<file> appended to dnf_base instead, the file setting logdir=<scratch2>.
#   C3  as C, and the same --setopt=logdir=<scratch3> on rpm_dnf's --version call too, after the shipped logdir.
# C, C2 and C3 stay as they were in the repro, so their lines read side by side with it. Whichever logdir dnf5 takes when
# two are given, none of them is /var/log.
# For each case, every /var/log/dnf* file is listed with size, mtime and owner after each of the four calls, and every
# /var/log/dnf* file and scratch file is copied to <out> as <case>.var-log.<file> and <case>.scratch.<file>. dnf5 starts
# each run's log with a line naming its arguments ("DNF5 launched with arguments"), so the copies show which call wrote
# where. The worker's answers are recorded too, so a call that failed early is visible.
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

FEDORA_IMAGE=fedora:44
# package-update at the fix head 5e4b9f71ec9c421314610e21d08a7866a24ea768.
EXPECTED_SHA256=161f838d938f173adfc412dafc29701ceb71f727d9dd13d06faf391928cf5d25

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
worker=$1/desktop/src-tauri/installers/linux-update/package-update
[[ -f $worker ]] || setup_failed "$1 has no desktop/src-tauri/installers/linux-update/package-update"
[[ $(sha256sum < "$worker" | cut -c1-64) == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold package-update of 5e4b9f71ec'
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=fixhead4-$(date -u +%Y%m%d%H%M%S)-$$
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
dnf --version | tee /out/dnf5-version.txt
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

# drive <case> <extra dnf_base option or nothing> <extra --version option or nothing>: the worker's rpm path from rpm_dnf to
# the download, in a new $work, with a /var/log listing after each dnf call.
drive() {
  local case=$1 extra=${2:-} vextra=${3:-}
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
    for name in run newer rpm_decision version; do source $root/fn-$name.sh; done
    if [[ -n $vextra ]]; then
      # C3 only: the one --version line of the cut rpm_dnf carries the option too. The rest of the function is the shipped text.
      local orig new
      orig='  report=$(timeout -k 5 30 env -u LANGUAGE -u LANG LC_ALL=C "$resolved" --setopt="logdir=$work" --version 2>/dev/null) || return 1'
      new='  report=$(timeout -k 5 30 env -u LANGUAGE -u LANG LC_ALL=C "$resolved" --setopt="logdir=$work" '"$vextra"' --version 2>/dev/null) || return 1'
      grep -Fxq -- "$orig" $root/fn-rpm_dnf.sh || fail version-line-not-found
      awk -v orig="$orig" -v new="$new" '$0 == orig { print new; next } { print }' $root/fn-rpm_dnf.sh > $root/fn-rpm_dnf.$case.sh
      [[ $(diff $root/fn-rpm_dnf.sh $root/fn-rpm_dnf.$case.sh | grep -c '^>') == 1 ]] || fail version-control-not-applied
      source $root/fn-rpm_dnf.$case.sh
    else
      source $root/fn-rpm_dnf.sh
    fi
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
    snapshot /out/$case.after-1-version
    rpm_candidate
    echo "candidate $candidate_version from $from" >> "$log"
    snapshot /out/$case.after-2-repoquery
    echo "decision $(rpm_decision)" >> "$log"
    snapshot /out/$case.after-3-decision
    source $root/download-line.sh
    snapshot /out/$case.after-4-download
    shopt -s nullglob
    files=(*.rpm)
    echo "downloaded ${#files[@]} ${files[*]}" >> "$log"
    echo "dnf_base ${dnf_base[*]}" >> "$log"
    if [[ -f $work/dnf5.log ]]; then cp -- "$work/dnf5.log" "/out/$case.work.dnf5.log"; fi
    rm -rf -- "$work"
  )
}

# snapshot <file>: every file under /var/log whose name starts with dnf, with its size, mtime and owner.
snapshot() {
  find /var/log -maxdepth 2 -name 'dnf*' -type f -printf '%p size=%s mtime=%T@ owner=%u\n' 2> /dev/null | sort > "$1"
}

printf '[main]\nlogdir=%s/scratch-C2\n' "$root" > $root/c2.conf

# run_case <case> <scratch dir or nothing> <dnf_base option or nothing> <--version option or nothing>
run_case() {
  local case=$1 scratch=$2 code=0 f
  step "case $case"
  # Setup's own dnf calls, and the case before, wrote /var/log; every dnf file there is removed, so each case starts from none.
  find /var/log -maxdepth 2 -name 'dnf*' -type f -delete
  [[ -z $scratch ]] || mkdir -m 755 "$scratch"
  snapshot /out/$case.before
  drive "$case" "$3" "$4" || code=$?
  echo "$code" > /out/$case.exit
  for f in /var/log/dnf*; do if [[ -f $f ]]; then cp -- "$f" "/out/$case.var-log.${f##*/}"; fi; done
  if [[ -n $scratch ]]; then
    find "$scratch" -type f -printf '%f size=%s\n' | sort > /out/$case.scratch
    for f in "$scratch"/*; do if [[ -f $f ]]; then cp -- "$f" "/out/$case.scratch.${f##*/}"; fi; done
  fi
  [[ ! -f $root/fn-rpm_candidate.$case.sh ]] || diff $root/fn-rpm_candidate.sh $root/fn-rpm_candidate.$case.sh >> /out/$case.control-diff || :
  [[ ! -f $root/fn-rpm_dnf.$case.sh ]] || diff $root/fn-rpm_dnf.sh $root/fn-rpm_dnf.$case.sh >> /out/$case.control-diff || :
  cat /out/$case.before /out/$case.after-* /out/$case.worker.log
}
run_case W '' '' ''
run_case C $root/scratch-C "--setopt=logdir=$root/scratch-C" ''
run_case C2 $root/scratch-C2 "--config=$root/c2.conf" ''
run_case C3 $root/scratch-C3 "--setopt=logdir=$root/scratch-C3" "--setopt=logdir=$root/scratch-C3"
touch /out/ready
LAB

status=0
docker run --name "$prefix-lab" -v "$tree/desktop/src-tauri/installers/linux-update:/worker:ro" -v "$out:/out" \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" "$FEDORA_IMAGE" bash -c "$lab" > "$out/lab.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/ready ]] || setup_failed "the lab stopped with exit $status; see $out/lab.log"

# Per case: the exit, the decision, whether the download happened, the first call after which /var/log held a dnf file,
# and how many "DNF5 launched with arguments" lines each log copy holds, with how many of them are the --version call.
launches() { if [[ -f $1 ]]; then grep -c 'DNF5 launched with arguments' "$1" || :; else echo 0; fi; }
version_launches() { if [[ -f $1 ]]; then grep 'DNF5 launched with arguments' "$1" | grep -c -- '--version' || :; else echo 0; fi; }
first_write() {
  local call
  for call in 1-version 2-repoquery 3-decision 4-download; do
    [[ -s $out/$1.after-$call ]] && { echo "${call#*-}"; return; }
  done
  echo none
}
: > "$out/cases.txt"
for case in W C C2 C3; do
  printf '%s exit=%s decision="%s" downloaded=%s /var/log first written after=%s /var/log/dnf5.log launches=%s (--version %s) work dnf5.log launches=%s (--version %s) scratch dnf5.log launches=%s (--version %s) scratch files=[%s]\n' \
    "$case" "$(cat "$out/$case.exit")" "$(sed -n 's/^decision //p' "$out/$case.worker.log")" "$(grep -c '^downloaded 1 ' "$out/$case.worker.log" || :)" \
    "$(first_write $case)" "$(launches "$out/$case.var-log.dnf5.log")" "$(version_launches "$out/$case.var-log.dnf5.log")" \
    "$(launches "$out/$case.work.dnf5.log")" "$(version_launches "$out/$case.work.dnf5.log")" \
    "$(launches "$out/$case.scratch.dnf5.log")" "$(version_launches "$out/$case.scratch.dnf5.log")" \
    "$( [[ -f $out/$case.scratch ]] && awk '{ print $1 }' "$out/$case.scratch" | paste -sd' ' )" >> "$out/cases.txt"
done
writes() { [[ $(first_write "$1") != none ]] && echo yes || echo no; }
ran() { [[ $(cat "$out/$1.exit") == 0 && $(grep -c '^downloaded 1 ' "$out/$1.worker.log" || :) == 1 ]] && echo yes || echo no; }
printf 'ran W=%s C=%s C2=%s C3=%s\nwrites /var/log W=%s C=%s C2=%s C3=%s\n' "$(ran W)" "$(ran C)" "$(ran C2)" "$(ran C3)" \
  "$(writes W)" "$(writes C)" "$(writes C2)" "$(writes C3)" > "$out/tally.txt"
cat "$out/dnf5-version.txt" "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum lab.log dnf5-version.txt cases.txt tally.txt)
