#!/usr/bin/env bash
# rpm and dnf5 under a held transaction lock, for the rpm half of AGTEC-9388. Every part of PREDICTIONS.md beside this script is
# run on Fedora 44 and compared with its prediction.
#
#   run-container.sh <out>
#
# <out> must be an existing empty directory; nothing is written anywhere else. The host needs only docker. One container runs
# under a unique name prefix and is removed on exit. Setup installs rpm-build, perl and util-linux-script from Fedora, then the
# container is disconnected from every network before any row runs.
#
# Rows and the tally are printed only when setup succeeded. A part whose own setup failed (the holder never held its lock, or
# cotal 1.0.0 could not be put back) is reported as SETUP FAILED and is not compared.
set -euo pipefail

IMAGE=fedora@sha256:15da97ed9aa94dd3d92c3925eb89520f6c80e07ea7ee24cba848d1f8b6912b3e
PARTS=20
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
predictions=$here/PREDICTIONS.md

setup_failed() { printf 'SETUP FAILED: %s. No row is reported.\n' "$*" >&2; exit 3; }

(( $# == 1 )) || { printf 'Usage: %s <out>\n' "$0" >&2; exit 2; }
[[ -d $1 && -z $(ls -A -- "$1") ]] || setup_failed "$1 is not an existing empty directory"
[[ -f $predictions ]] || setup_failed "no PREDICTIONS.md beside the script"
out=$(cd -- "$1" && pwd -P)

mapfile -t predicted < <(awk -F'|' '$2 ~ /^ R[0-9] $/ { for (i = 2; i <= 4; i++) gsub(/^ +| +$/, "", $i); print $2, $3, $4 }' "$predictions")
(( ${#predicted[@]} == PARTS )) || setup_failed "PREDICTIONS.md has ${#predicted[@]} parts, not $PARTS"

box=rpmlock-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() { docker rm -f "$box" > /dev/null 2>&1 || :; }
trap cleanup EXIT

read -r -d '' setup <<'SETUP' || :
set -euo pipefail
export LC_ALL=C
dnf5 -y -q --setopt=install_weak_deps=False install rpm-build perl-interpreter util-linux-script > /dev/null
rpm --version | sed -n 1p
dnf5 --version | sed -n 1p
for tool in rpmbuild perl script sha256sum; do command -v $tool > /dev/null; done
root=/lab
mkdir -m 755 $root $root/pkgs $root/build
# The slice plan's hook, as it is (lab/9388/SLICE-PLAN.md).
install -d -m 755 /usr/lib/Cotal
cat > /usr/lib/Cotal/package-update-pre-invoke <<'HOOK'
#!/bin/sh
# Run by apt as DPkg::Pre-Invoke just before it starts dpkg, as root, with the run's id as $1. dpkg runs only after
# last-install.json names this run; a hook that cannot make it so exits non-zero, and apt then starts no dpkg.
set -e
state=/var/lib/cotal-package-update
case $1 in *[!0-9a-f]* | "") exit 1 ;; esac
[ ${#1} -eq 32 ]
if [ -e "$state/last-install.new" ]; then mv -fT -- "$state/last-install.new" "$state/last-install.json"; fi
[ "$(cat -- "$state/last-install.json")" = "{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"$1\"}" ]
HOOK
chmod 644 /usr/lib/Cotal/package-update-pre-invoke
build() { # build <version> <variant> <%pre body, or empty>
  local spec=$root/build/cotal-$1-$2.spec
  {
    printf 'Name: cotal\nVersion: %s\nRelease: 1\nSummary: lab package\nLicense: MIT\nBuildArch: noarch\n\n' "$1"
    printf '%%description\nlab package\n\n%%install\nmkdir -p %%{buildroot}/usr/share/cotal-lab\necho %s > %%{buildroot}/usr/share/cotal-lab/version-%s\n\n' "$1" "$1"
    printf '%%files\n/usr/share/cotal-lab/version-%s\n' "$1"
    if [[ -n $3 ]]; then printf '\n%%pre\n%s\n' "$3"; fi
  } > "$spec"
  rpmbuild -bb --quiet --define "_topdir $root/build/top-$1-$2" "$spec" > /dev/null
  cp "$root"/build/top-$1-$2/RPMS/noarch/cotal-$1-1.noarch.rpm "$root/pkgs/cotal-$1-$2.rpm"
}
build 1.0.0 base ''
build 1.0.1 plain ''
build 1.0.1 probe 'env > /lab/pre-env; touch /lab/pre-ran'
build 1.0.1 fail 'exit 1'
build 1.0.1 publish 'if [ -n "${COTAL_PACKAGE_UPDATE_RUN:-}" ]; then /bin/sh /usr/lib/Cotal/package-update-pre-invoke "$COTAL_PACKAGE_UPDATE_RUN" || exit 1; fi'
ls $root/pkgs | wc -l | grep -qx 5
# A holder takes a POSIX write lock with fcntl(F_SETLK), as rpm takes its transaction lock, writes its ready file, and keeps
# the lock until it is killed or its time runs out. struct flock on Linux x86_64 and aarch64.
cat > $root/hold.pl <<'PERL'
use strict; use Fcntl qw(:DEFAULT :seek);
my ($path, $ready, $seconds) = @ARGV;
sysopen(my $fh, $path, O_RDWR | O_CREAT, 0644) or die "open $path: $!";
my $lock = pack('s s x4 q q i x4', F_WRLCK, SEEK_SET, 0, 0, 0);
fcntl($fh, F_SETLK, $lock) or die "lock $path: $!";
open(my $r, '>', $ready) or die; close $r;
sleep $seconds;
PERL
rpm -E '%{_rpmlock_path}' > $root/lock-path
[[ -s $root/lock-path && $(cat $root/lock-path) == /* ]]
rpm -i --nosignature $root/pkgs/cotal-1.0.0-base.rpm
[[ $(rpm -q --qf '%{VERSION}' cotal) == 1.0.0 ]]
touch $root/ready
SETUP

read -r -d '' rows <<'ROWS' || :
set -uo pipefail
export LC_ALL=C
root=/lab
lock=$(cat $root/lock-path)
state=/var/lib/cotal-package-update
RUN=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
P='{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
R="{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"$RUN\"}"
holder_pid=''
hold() { # hold <seconds>: start a holder on rpm's lock and wait until it holds it
  rm -f $root/holder-ready
  perl $root/hold.pl "$lock" $root/holder-ready "$1" 2>> $root/holder.err &
  holder_pid=$!
  for _ in $(seq 50); do [[ -e $root/holder-ready ]] && return 0; sleep 0.1; done
  return 1
}
release() { [[ -n $holder_pid ]] && { kill "$holder_pid" 2> /dev/null; wait "$holder_pid" 2> /dev/null; }; holder_pid=''; }
reset() { # cotal 1.0.0 installed, the state folder at P with R pending, no probe files
  release
  rpm -e --nodeps cotal > /dev/null 2>&1
  rpm -i --nosignature $root/pkgs/cotal-1.0.0-base.rpm > /dev/null 2>&1 || return 1
  [[ $(rpm -q --qf '%{VERSION}' cotal 2> /dev/null) == 1.0.0 ]] || return 1
  rm -f $root/pre-env $root/pre-ran
  rm -rf $state; install -d -m 755 $state
  printf '%s\n' "$P" > $state/last-install.json
  printf '%s\n' "$R" > $state/last-install.new
}
rpm_f() { rpm --nosignature -F "$root/pkgs/cotal-1.0.1-$1.rpm" < /dev/null; }
rpm_f_run() { COTAL_PACKAGE_UPDATE_RUN=$RUN rpm --nosignature -F "$root/pkgs/cotal-1.0.1-$1.rpm" < /dev/null; }
rpm_f_tty() { script -qec "rpm --nosignature -F $root/pkgs/cotal-1.0.1-$1.rpm" /dev/null < /dev/null; }
dnf_install() { dnf5 -y --nogpgcheck --disablerepo='*' install "$root/pkgs/cotal-1.0.1-$1.rpm" < /dev/null; }
retry() { # the design's loop: rpm -F with the run id, again only on a lock refusal with the pointer still on P
  local n=0 code
  while :; do
    n=$((n + 1)); echo "$n" > $root/attempts
    rpm_f_run publish > $root/attempt.out 2>&1; code=$?
    cat $root/attempt.out
    (( code == 0 )) && return 0
    grep -qF "can't create transaction lock on $lock (Resource temporarily unavailable)" $root/attempt.out || return $code
    [[ $(cat $state/last-install.json) == "$P" ]] || return $code
    (( n < 6 )) || return $code
    sleep 10
  done
}
yesno() { if "$@"; then echo yes; else echo no; fi; }

measure() { # measure <row> <part> <command…>
  local id=$1.$2; shift 2
  local res=/out/$id list_before db_before start code end
  list_before=$(rpm -ql cotal | sha256sum)
  db_before=$(rpm -q --qf '%{VERSION}-%{RELEASE} %{INSTALLTIME}' cotal)
  rm -f $root/attempts
  start=$(date +%s)
  ( "$@" ) > $res.output 2>&1; code=$?
  end=$(date +%s)
  {
    echo "exit=$code"
    echo "version=$(rpm -q --qf '%{VERSION}' cotal 2> /dev/null)"
    echo "list=$([[ $(rpm -ql cotal | sha256sum) == "$list_before" ]] && echo equal || echo differs)"
    echo "rpmdb=$([[ $(rpm -q --qf '%{VERSION}-%{RELEASE} %{INSTALLTIME}' cotal) == "$db_before" ]] && echo equal || echo differs)"
    echo "lockline=$(yesno grep -qF "can't create transaction lock on $lock (Resource temporarily unavailable)" $res.output)"
    echo "waitline=$(yesno grep -qF "waiting for transaction lock on $lock" $res.output)"
    echo "marker=$([[ -e $root/pre-ran ]] && echo present || echo absent)"
    echo "envvar=$(yesno grep -qx "COTAL_PACKAGE_UPDATE_RUN=$RUN" $root/pre-env)"
    echo "pointer=$(case $(cat $state/last-install.json 2> /dev/null) in "$P") echo P ;; "$R") echo R ;; *) echo other ;; esac)"
    echo "new=$([[ -e $state/last-install.new ]] && echo present || echo absent)"
    echo "attempts=$(cat $root/attempts 2> /dev/null || echo 0)"
    echo "seconds=$((end - start))"
  } > $res.facts
}
setup_part_failed() { echo "SETUP FAILED: $3" > /out/$1.$2.facts; release; }

part() { # part <row> <part> <holder seconds, or 0> <command…>
  local row=$1 which=$2 seconds=$3; shift 3
  reset || { setup_part_failed $row $which 'cotal 1.0.0 could not be put back'; return; }
  if (( seconds > 0 )); then hold "$seconds" || { setup_part_failed $row $which 'the holder did not hold'; return; }; fi
  measure $row $which "$@"
  release
}

part R0 case 60 rpm_f plain
part R0 control 0 rpm_f plain
part R1 case 5 rpm_f_tty plain
part R1 control 5 rpm_f plain
part R2 case 60 dnf_install plain
part R2 control 0 dnf_install plain
part R3 case 0 rpm_f_run probe
part R3 control 0 rpm_f probe
part R4 case 60 rpm_f probe
part R4 control 0 rpm_f probe
part R5 case 0 rpm_f fail
part R5 control 0 rpm_f plain
part R6 case 0 rpm_f_run publish
part R6 control 0 rpm_f publish
part R7 case 60 rpm_f_run publish
part R7 control 0 rpm_f_run publish
part R8 case 25 retry
part R8 control 0 retry
part R9 case 0 rpm_f publish
part R9 control 0 rpm_f_run publish
cat $root/holder.err 2> /dev/null
touch /out/done
ROWS

docker run -d --name "$box" -v "$out:/out" "$IMAGE" sleep infinity > /dev/null || setup_failed "could not start $IMAGE"
docker exec "$box" bash -c "$setup" < /dev/null > "$out/setup.log" 2>&1 && docker exec "$box" test -f /lab/ready \
  || setup_failed "the setup stopped; see $out/setup.log"
for network in $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$box"); do
  docker network disconnect "$network" "$box" || setup_failed "could not disconnect from $network"
done
[[ -z $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$box") ]] || setup_failed "the container is still on a network"
docker exec "$box" bash -c "$rows" < /dev/null > "$out/rows.log" 2>&1
docker exec "$box" test -f /out/done || setup_failed "the rows stopped; see $out/rows.log"
docker exec "$box" chown -R "$(id -u):$(id -g)" /out > /dev/null 2>&1 || :

fact() { sed -n "s/^$2=//p" "$1"; }
measured=0 matched=0 mismatched=0 unreached=0
: > "$out/tally.txt"
for line in "${predicted[@]}"; do
  read -r row which checks <<< "$line"
  facts=$out/$row.$which.facts
  if [[ ! -f $facts ]] || grep -q '^SETUP FAILED' "$facts"; then
    unreached=$((unreached + 1))
    printf '%s %s SETUP FAILED: %s\n' "$row" "$which" "$(cat "$facts" 2> /dev/null || echo 'no facts')" >> "$out/tally.txt"
    continue
  fi
  measured=$((measured + 1))
  wrong=()
  IFS=';' read -r -a pairs <<< "$checks"
  for pair in "${pairs[@]}"; do
    key=${pair%%=*} want=${pair#*=} got=$(fact "$facts" "${pair%%=*}")
    case $key=$want in
      exit=!0) [[ $got != 0 ]] || wrong+=("exit=$got predicted !0") ;;
      seconds=*) (( got >= ${want%-*} && got <= ${want#*-} )) || wrong+=("seconds=$got predicted $want") ;;
      *) [[ $got == "$want" ]] || wrong+=("$key=$got predicted $want") ;;
    esac
  done
  recorded="exit=$(fact "$facts" exit) seconds=$(fact "$facts" seconds) attempts=$(fact "$facts" attempts)"
  if (( ${#wrong[@]} == 0 )); then
    matched=$((matched + 1)); printf '%s %s as predicted (%s)\n' "$row" "$which" "$recorded" >> "$out/tally.txt"
  else
    mismatched=$((mismatched + 1)); printf '%s %s MISMATCH: %s (%s)\n' "$row" "$which" "$(IFS=';'; echo "${wrong[*]}")" "$recorded" >> "$out/tally.txt"
  fi
done
printf 'parts %d: measured %d, as predicted %d, mismatched %d, setup failed %d\n' \
  "$PARTS" "$measured" "$matched" "$mismatched" "$unreached" >> "$out/tally.txt"
cat "$out/tally.txt"
(cd "$out" && sha256sum ./*.facts ./*.output tally.txt) > "$out/SHA256SUMS"
(( measured + unreached == PARTS )) || { echo "part count is $((measured + unreached)), not $PARTS" >&2; exit 1; }
(( unreached == 0 )) || exit 3
(( mismatched == 0 )) || exit 1
