#!/usr/bin/env bash
# The package lock under the worker's install, on real dpkg and apt (AGTEC-9388). It holds the dpkg locks the way they were
# held when AGTEC-9388 was reproduced, runs today's install command and the proposed apt install, and compares every row
# with PREDICTIONS.md beside this script.
#
#   run-container.sh <out>
#
# <out> must be an existing empty directory; nothing is written anywhere else. The host needs only docker. One container per
# image runs with --network none under a unique name prefix, and every container is removed on exit. Each container builds
# its own packages with dpkg-deb and installs nothing from a network.
#
# Row lines and the tally are printed only when the image's setup succeeded. A row whose own setup failed (the holder never
# held its lock, or cotal 1.0.0 could not be put back) is reported as SETUP FAILED and is not compared.
set -euo pipefail

IMAGES=(debian:bookworm-20261218 ubuntu:noble-20261214)
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
predictions=$here/PREDICTIONS.md

setup_failed() { printf 'SETUP FAILED: %s. No row is reported.\n' "$*" >&2; exit 3; }

(( $# == 1 )) || { printf 'Usage: %s <out>\n' "$0" >&2; exit 2; }
[[ -d $1 && -z $(ls -A -- "$1") ]] || setup_failed "$1 is not an existing empty directory"
[[ -f $predictions ]] || setup_failed "no PREDICTIONS.md beside the script"
out=$(cd -- "$1" && pwd -P)

prefix=lockwait-$(date -u +%Y%m%d%H%M%S)-$$
boxes=()
cleanup() { local b; for b in "${boxes[@]}"; do docker rm -f "$b" > /dev/null 2>&1 || :; done; }
trap cleanup EXIT

read -r -d '' setup <<'SETUP' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
apt-get --version | head -n 1
dpkg --version | head -n 1
for tool in dpkg-deb perl setsid sha256sum; do command -v $tool > /dev/null; done
root=/lab
mkdir -m 755 $root $root/pkgs
build() { # build <version> <file> <preinst exit, or empty>
  local d=$root/build-$2
  mkdir -p $d/DEBIAN $d/usr/share/cotal-lab
  echo "$1" > $d/usr/share/cotal-lab/version-$1
  printf 'Package: cotal\nVersion: %s\nArchitecture: all\nMaintainer: Lab <lab@example.invalid>\nDescription: lab package\n' "$1" > $d/DEBIAN/control
  if [[ -n $3 ]]; then printf '#!/bin/sh\nexit %s\n' "$3" > $d/DEBIAN/preinst; chmod 755 $d/DEBIAN/preinst; fi
  dpkg-deb --root-owner-group -b $d $root/pkgs/$2 > /dev/null
}
build 1.0.0 cotal_1.0.0_all.deb ''
build 1.0.1 cotal_1.0.1_all.deb ''
build 1.0.1 cotal_1.0.1_all.preinst-fails.deb 1
dpkg -i $root/pkgs/cotal_1.0.0_all.deb > /dev/null
[[ $(dpkg-query -W -f='${Version}' cotal) == 1.0.0 ]]
touch /var/log/dpkg.log
# A holder takes a POSIX write lock with fcntl(F_SETLK), as dpkg and apt take theirs, writes its ready file, and keeps the
# lock until it is killed. struct flock on Linux x86_64 and aarch64: type, whence, padding, start, len, pid, padding.
cat > $root/hold.pl <<'PERL'
use strict; use Fcntl qw(:DEFAULT :seek);
my ($path, $ready) = @ARGV;
sysopen(my $fh, $path, O_RDWR | O_CREAT, 0640) or die "open $path: $!";
my $lock = pack('s s x4 q q i x4', F_WRLCK, SEEK_SET, 0, 0, 0);
fcntl($fh, F_SETLK, $lock) or die "lock $path: $!";
open(my $r, '>', $ready) or die; close $r;
sleep 3600;
PERL
touch $root/ready
SETUP

read -r -d '' rows <<'ROWS' || :
set -uo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
root=/lab
P='{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
R='{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'
holder_pid=''
hold() { # hold <lock file>: start a holder and wait until it holds the lock
  rm -f $root/holder-ready
  perl $root/hold.pl "$1" $root/holder-ready 2> $root/holder.err &
  holder_pid=$!
  for _ in $(seq 50); do [[ -e $root/holder-ready ]] && return 0; sleep 0.1; done
  return 1
}
release() { [[ -n $holder_pid ]] && { kill "$holder_pid" 2> /dev/null; wait "$holder_pid" 2> /dev/null; }; holder_pid=''; }
reset() { # cotal 1.0.0 installed, nothing else of the lab left
  release
  dpkg -P cotal > /dev/null 2>&1
  dpkg -i $root/pkgs/cotal_1.0.0_all.deb > /dev/null 2>&1 || return 1
  [[ $(dpkg-query -W -f='${db:Status-Abbrev} ${Version}' cotal 2> /dev/null | tr -d ' ') == ii1.0.0 ]] || return 1
  rm -rf $root/work $root/state
  # The worker's work folder: mktemp -d, mode 755, lists and no-config inside, APT_CONFIG pointing at its own apt.conf.
  mkdir -m 755 $root/work
  mkdir -p $root/work/lists/partial $root/work/archives/partial $root/work/no-config
  printf 'Dir::Etc::Parts "%s/no-config";\nDir::Etc::Main "/dev/null";\n' $root/work > $root/work/apt.conf
  mkdir -m 755 $root/state
  printf '%s\n' "$P" > $root/state/last-install.json
  printf '%s\n' "$R" > $root/state/last-install.new
}
hook() { # hook <kind>: the Pre-Invoke script, plain, publishing the pointer, or failing
  case $1 in
    plain) printf '#!/bin/sh\ntouch %s/work/dpkg-started && echo x >> %s/work/hooks\n' $root $root ;;
    publish) printf '#!/bin/sh\n{ [ ! -e %s/state/last-install.new ] || mv -fT %s/state/last-install.new %s/state/last-install.json; } && touch %s/work/dpkg-started && echo x >> %s/work/hooks\n' $root $root $root $root $root ;;
    fails) printf '#!/bin/sh\nexit 1\n' ;;
  esac > $root/hook.sh
  chmod 755 $root/hook.sh
}
apt_install() { # apt_install <deb file name>: the worker's simulated install, run for real, from the work folder
  cp $root/pkgs/$1 $root/work/
  cd $root/work
  APT_CONFIG=$root/work/apt.conf timeout -k 30 900 apt-get -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=- \
    -o Dir::State::lists=$root/work/lists -o Dir::Cache=$root/work -o Acquire::AllowInsecureRepositories=false -y \
    -o DPkg::Lock::Timeout=20 -o DPkg::ConfigurePending=false -o DPkg::Pre-Invoke::=$root/hook.sh \
    --only-upgrade --no-remove --no-install-recommends install "./$1" < /dev/null
}
dpkg_install() { cp $root/pkgs/$1 $root/work/; cd $root/work; timeout -k 30 600 dpkg --refuse-downgrade --install "./$1" < /dev/null; }
yesno() { if "$@"; then echo yes; else echo no; fi; }

measure() { # measure <row> <command…>: run it, then record the row's facts
  local row=$1; shift
  local res=/out/$IMAGE_LABEL.$row
  local list_before log_before start code end
  list_before=$(sha256sum < /var/lib/dpkg/info/cotal.list)
  log_before=$(wc -l < /var/log/dpkg.log)
  start=$(date +%s)
  ( "$@" ) > $res.output 2>&1; code=$?
  end=$(date +%s)
  local new_lines status_version others
  new_lines=$(tail -n +$((log_before + 1)) /var/log/dpkg.log)
  status_version=$(dpkg-query -W -f='${db:Status-Abbrev}|${Version}' cotal 2> /dev/null)
  others=$(awk '$3 ~ /^(install|upgrade|remove|purge|configure|trigproc)$/ { p = $4 } $3 == "status" { p = $5 }
    p != "" && p !~ /^cotal:/ && !(p in seen) { seen[p] = 1; n++ } { p = "" } END { print n + 0 }' <<< "$new_lines")
  {
    echo "exit=$code"
    echo "marker=$([[ -e $root/work/dpkg-started ]] && echo present || echo absent)"
    echo "status=$(printf '%s' "${status_version%%|*}" | tr -d ' ')"
    echo "version=${status_version#*|}"
    echo "list=$([[ $(sha256sum < /var/lib/dpkg/info/cotal.list 2> /dev/null) == "$list_before" ]] && echo equal || echo differs)"
    echo "dpkglog=$([[ -n $new_lines ]] && echo some || echo none)"
    echo "hooks=$(wc -l < $root/work/hooks 2> /dev/null || echo 0)"
    echo "seconds=$((end - start))"
    echo "dpkgmsg=$(yesno eval 'grep -q "dpkg frontend lock" $res.output && grep -q locked $res.output')"
    echo "regex=$(yesno grep -Eiq 'lock (file|directory)|lock.*held|another app|another program' $res.output)"
    echo "waiting=$(yesno grep -q 'Waiting for cache lock' $res.output)"
    echo "others=$others"
    echo "pointer=$(case $(cat $root/state/last-install.json) in "$P") echo P ;; "$R") echo R ;; *) echo other ;; esac)"
    echo "new=$([[ -e $root/state/last-install.new ]] && echo present || echo absent)"
    echo "hookfail=$(yesno grep -q 'Problem executing scripts DPkg::Pre-Invoke' $res.output)"
  } > $res.facts
  printf '%s\n' "$new_lines" > $res.dpkglog
}
setup_row_failed() { echo "SETUP FAILED: $*" > /out/$IMAGE_LABEL.$1.facts; release; }

for row in $ROWS; do
  reset || { setup_row_failed $row 'cotal 1.0.0 could not be put back'; continue; }
  case $row in
    D0)
      hold /var/lib/dpkg/lock-frontend || { setup_row_failed $row 'the frontend holder did not hold'; continue; }
      measure D0 dpkg_install cotal_1.0.1_all.deb ;;
    A0) hook plain; measure A0 apt_install cotal_1.0.1_all.deb ;;
    A1|A4)
      hook plain
      hold /var/lib/dpkg/lock-frontend || { setup_row_failed $row 'the frontend holder did not hold'; continue; }
      ( sleep 10; kill "$holder_pid" 2> /dev/null ) &
      releaser=$!
      if [[ $row == A1 ]]; then measure A1 apt_install cotal_1.0.1_all.deb
      else measure A4 setsid -w bash -c "$(declare -f apt_install); root=$root; apt_install cotal_1.0.1_all.deb"; fi
      wait $releaser 2> /dev/null ;;
    A2|A5b)
      [[ $row == A2 ]] && hook plain || hook publish
      hold /var/lib/dpkg/lock-frontend || { setup_row_failed $row 'the frontend holder did not hold'; continue; }
      measure $row apt_install cotal_1.0.1_all.deb ;;
    A3)
      hook plain
      hold /var/lib/dpkg/lock || { setup_row_failed $row 'the inner holder did not hold'; continue; }
      measure A3 apt_install cotal_1.0.1_all.deb ;;
    D1) hook plain; measure D1 apt_install cotal_1.0.1_all.preinst-fails.deb ;;
    A5a) hook publish; measure A5a apt_install cotal_1.0.1_all.deb ;;
    A5c) hook fails; measure A5c apt_install cotal_1.0.1_all.deb ;;
  esac
  release
done
cat $root/holder.err 2> /dev/null
touch /out/$IMAGE_LABEL.done
ROWS

# The predicted rows, from the table in PREDICTIONS.md: image row exit marker status version list dpkglog hooks seconds checks.
mapfile -t predicted < <(awk -F'|' '$2 ~ /^ (debian|ubuntu) $/ {
  for (i = 2; i <= 12; i++) { gsub(/^ +| +$/, "", $i) } print $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12 }' "$predictions")
(( ${#predicted[@]} == 19 )) || setup_failed "PREDICTIONS.md has ${#predicted[@]} rows, not 19"

for image in "${IMAGES[@]}"; do
  label=${image%%:*}
  [[ $label == debian || $label == ubuntu ]] || setup_failed "unexpected image $image"
  box=$prefix-$label
  docker run -d --network none --name "$box" -v "$out:/out" "$image" sleep infinity > /dev/null || setup_failed "could not start $image"
  boxes+=("$box")
  [[ $(docker inspect -f '{{.HostConfig.NetworkMode}}' "$box") == none ]] || setup_failed "$image is not on network none"
  docker exec "$box" bash -c "$setup" > "$out/$label.setup.log" 2>&1 && docker exec "$box" test -f /lab/ready \
    || setup_failed "the $image setup stopped; see $out/$label.setup.log"
  label_rows=$(printf '%s\n' "${predicted[@]}" | awk -v l="$label" '$1 == l { printf "%s ", $2 }')
  docker exec -e IMAGE_LABEL="$label" -e ROWS="$label_rows" "$box" bash -c "$rows" < /dev/null > "$out/$label.rows.log" 2>&1
  docker exec "$box" test -f "/out/$label.done" || setup_failed "the $image rows stopped; see $out/$label.rows.log"
  docker exec "$box" chown -R "$(id -u):$(id -g)" /out > /dev/null 2>&1 || :
done

fact() { sed -n "s/^$2=//p" "$1"; }
measured=0 matched=0 mismatched=0 unreached=0
: > "$out/tally.txt"
for line in "${predicted[@]}"; do
  read -r label row exit marker status version list dpkglog hooks seconds checks <<< "$line"
  facts=$out/$label.$row.facts
  if [[ ! -f $facts ]] || grep -q '^SETUP FAILED' "$facts"; then
    unreached=$((unreached + 1))
    printf '%s %s SETUP FAILED: %s\n' "$label" "$row" "$(cat "$facts" 2> /dev/null || echo 'no facts')" >> "$out/tally.txt"
    continue
  fi
  measured=$((measured + 1))
  wrong=()
  for key in exit marker status version list dpkglog hooks; do
    [[ $(fact "$facts" $key) == "${!key}" ]] || wrong+=("$key=$(fact "$facts" $key) predicted ${!key}")
  done
  s=$(fact "$facts" seconds)
  (( s >= ${seconds%-*} && s <= ${seconds#*-} )) || wrong+=("seconds=$s predicted $seconds")
  if [[ $checks != - ]]; then
    IFS=';' read -r -a pairs <<< "$checks"
    for pair in "${pairs[@]}"; do
      [[ $(fact "$facts" "${pair%%=*}") == "${pair#*=}" ]] || wrong+=("${pair%%=*}=$(fact "$facts" "${pair%%=*}") predicted ${pair#*=}")
    done
  fi
  recorded="waiting=$(fact "$facts" waiting) regex=$(fact "$facts" regex)"
  if (( ${#wrong[@]} == 0 )); then
    matched=$((matched + 1)); printf '%s %s as predicted (%s)\n' "$label" "$row" "$recorded" >> "$out/tally.txt"
  else
    mismatched=$((mismatched + 1)); printf '%s %s MISMATCH: %s (%s)\n' "$label" "$row" "$(IFS=';'; echo "${wrong[*]}")" "$recorded" >> "$out/tally.txt"
  fi
done
printf 'rows %d: measured %d, as predicted %d, mismatched %d, setup failed %d\n' \
  "${#predicted[@]}" "$measured" "$matched" "$mismatched" "$unreached" >> "$out/tally.txt"
cat "$out/tally.txt"
(cd "$out" && sha256sum ./*.facts ./*.output tally.txt) > "$out/SHA256SUMS"
(( measured + unreached == 19 )) || { echo "row count is $((measured + unreached)), not 19" >&2; exit 1; }
(( unreached == 0 )) || exit 3
(( mismatched == 0 )) || exit 1
