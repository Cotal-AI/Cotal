#!/bin/bash
# rpm, dnf5 and the Linux worker's install_rpm while another process holds rpm's transaction lock. Predictions:
# lab/9456/PREDICTIONS.md, committed before this script.
#
# A setup step, the only one with a network, builds the test packages in a fedora:44 container pinned by digest and commits
# it to a local image. Each part then runs in its own container from that image with --network none. Every container and
# the committed image are removed by their recorded ids at the end. The worker is the real package-update from this
# checkout. Every printed line is a fixed label, a code, a count or a version.
#
# Needs docker. Run from anywhere: bash lab/9456/lab.sh
set -o pipefail

IMAGE=fedora@sha256:15da97ed9aa94dd3d92c3925eb89520f6c80e07ea7ee24cba848d1f8b6912b3e
ROWS=4
STATE=/var/lib/cotal-package-update
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
WORKER=$repo/desktop/src-tauri/installers/linux-update/package-update

passed=0 failed=0 unreached=0
boxes=() lab_image=''
cleanup() {
  local box
  for box in "${boxes[@]}"; do docker rm -f "$box" > /dev/null 2>&1; done
  [[ -n $lab_image ]] && docker rmi -f "$lab_image" > /dev/null 2>&1
}
trap cleanup EXIT

row() { if [[ $2 == yes ]]; then passed=$((passed + 1)); echo "  ✓ $1"; else failed=$((failed + 1)); echo "  ✗ FAIL: $1"; fi; }
not_reached() { unreached=$((unreached + 1)); echo "  NOT REACHED $1: $2"; }
tally() { echo "lab-9456: rows=$ROWS passed=$passed failed=$failed not-reached=$unreached"; }
rid() { od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }

echo "lab-9456: rpm's transaction lock"

if ! command -v docker > /dev/null || ! docker version > /dev/null 2>&1; then
  echo "docker is not available"; unreached=$ROWS; tally; exit 1
fi
if [[ ! -f $WORKER ]]; then
  echo "the worker is not in this checkout"; unreached=$ROWS; tally; exit 1
fi
if ! docker pull -q "$IMAGE" > /dev/null; then
  echo "the pinned image could not be pulled"; unreached=$ROWS; tally; exit 1
fi

# The setup, run once with the network. The holder package's %pre runs inside its own rpm transaction, so rpm's
# transaction lock is held from the moment /lab/held appears until the sleep ends.
read -r -d '' SETUP <<'SETUP'
set -euo pipefail
export LC_ALL=C
dnf5 -y -q --setopt=install_weak_deps=False install rpm-build util-linux-script util-linux-core gawk > /dev/null
for tool in rpmbuild script flock awk timeout; do command -v $tool > /dev/null; done
mkdir -p /lab/pkgs /lab/build /opt/lab
build() { # build <name> <version> <arch line> <%pre body>
  local spec=/lab/build/$1-$2.spec
  {
    printf 'Name: %s\nVersion: %s\nRelease: 1\nSummary: lab package\nLicense: MIT\n%s\n%%global debug_package %%{nil}\n\n' "$1" "$2" "$3"
    printf '%%description\nlab package\n\n%%install\nmkdir -p %%{buildroot}/usr/share/%s-lab\necho %s > %%{buildroot}/usr/share/%s-lab/version-%s\n\n' "$1" "$2" "$1" "$2"
    printf '%%files\n/usr/share/%s-lab/version-%s\n' "$1" "$2"
    [[ -z $4 ]] || printf '\n%%pre\n%s\n' "$4"
  } > "$spec"
  rpmbuild -bb --quiet --define "_topdir /lab/build/top-$1-$2" "$spec" > /dev/null
  local built=(/lab/build/top-$1-$2/RPMS/*/$1-$2-1.*.rpm)
  [[ ${#built[@]} == 1 && -f ${built[0]} ]]
  cp "${built[0]}" "/lab/pkgs/$1-$2.rpm"
}
build cotal 1.0.0 '' ''
build cotal 1.0.1 '' ''
build lockholder 1.0 'BuildArch: noarch' 'touch /lab/held; sleep "$(cat /lab/hold-seconds)"'
[[ $(rpm -qp --queryformat '%{NAME} %{VERSION} %{ARCH}' /lab/pkgs/cotal-1.0.1.rpm) == "cotal 1.0.1 $(rpm -E '%{_arch}')" ]]
rpm -i --nosignature /lab/pkgs/cotal-1.0.0.rpm < /dev/null
[[ $(rpm -q --queryformat '%{VERSION}' cotal) == 1.0.0 ]]
rpm -E '%{_rpmlock_path}' > /lab/lock-path
[[ $(cat /lab/lock-path) == /* ]]
printf '%s %s\n' "$(rpm --version | awk '{ print $3 }')" "$(dnf5 --version | sed -n '1s/^dnf5 version //p')" > /lab/versions
# R3's stand-ins: DNF5's lookups and download, and rpmkeys. Linked in only in R3's containers.
cat > /opt/lab/dnf5 <<'DNF'
#!/bin/bash
arch=$(rpm -E '%{_arch}')
case " $* " in
  *" --version "*) echo "dnf5 version 5.2.17.0"; exit 0 ;;
  *" repoquery "*) printf '1.0.1'; exit 0 ;;
  *" download "*) cp /lab/pkgs/cotal-1.0.1.rpm "./cotal-1.0.1-1.$arch.rpm"; exit 0 ;;
  *" --assumeno upgrade "*) printf 'Package Arch Version Repository Size\nUpgrading:\n cotal %s 1.0.1-1 cotal-desktop 1.0 KiB\n' "$arch"; exit 1 ;;
esac
exit 1
DNF
printf '#!/bin/sh\nexit 0\n' > /opt/lab/rpmkeys
chmod 755 /opt/lab/dnf5 /opt/lab/rpmkeys
test -f /lab/package-update
touch /lab/ready
SETUP

setup_box=$(docker run -d "$IMAGE" sleep infinity 2> /dev/null)
if [[ $setup_box =~ ^[0-9a-f]{64}$ ]]; then boxes+=("$setup_box"); else setup_box=''; fi
if [[ -z $setup_box ]] || ! docker exec "$setup_box" mkdir -p /lab > /dev/null 2>&1 \
  || ! docker cp "$WORKER" "$setup_box:/lab/package-update" > /dev/null 2>&1 \
  || ! docker exec "$setup_box" bash -c "$SETUP" < /dev/null > /dev/null 2>&1 \
  || ! docker exec "$setup_box" test -f /lab/ready; then
  echo "SETUP FAILED: the test packages could not be built"; unreached=$ROWS; tally; exit 1
fi
lab_image=$(docker commit "$setup_box" 2> /dev/null)
if [[ ! $lab_image =~ ^sha256:[0-9a-f]{64}$ ]]; then
  lab_image=''; echo "SETUP FAILED: the setup could not be committed"; unreached=$ROWS; tally; exit 1
fi
read -r rpm_version dnf_version <<< "$(docker exec "$setup_box" cat /lab/versions)"
docker rm -f "$setup_box" > /dev/null 2>&1
echo "  COUNT setup rpm=$rpm_version dnf5=$dnf_version"

# A part's own container, with no network. Sets BOX to its id. It runs in this shell, never in $(...), so the id reaches the
# cleanup list.
BOX='' LOCK=''
prepare() {
  local box
  BOX=''
  box=$(docker run -d --network none "$lab_image" sleep infinity 2> /dev/null) || return 1
  [[ $box =~ ^[0-9a-f]{64}$ ]] || return 1
  boxes+=("$box")
  [[ $(docker inspect -f '{{.HostConfig.NetworkMode}}' "$box" 2> /dev/null) == none ]] || return 1
  LOCK=$(docker exec "$box" cat /lab/lock-path 2> /dev/null) || return 1
  BOX=$box
}
discard() { docker rm -f "$1" > /dev/null 2>&1; }

# The holder: a real rpm transaction whose %pre sleeps <seconds>. Held once /lab/held appears; /lab/holder-done appears
# when that transaction has ended.
hold() {
  local box=$1 seconds=$2 i
  docker exec "$box" bash -c "echo $seconds > /lab/hold-seconds" || return 1
  docker exec -d "$box" bash -c 'rpm -i --nosignature /lab/pkgs/lockholder-1.0.rpm < /dev/null > /dev/null 2>&1; echo $? > /lab/holder-done' ||
    return 1
  for ((i = 0; i < 100; i++)); do docker exec "$box" test -e /lab/held && return 0; sleep 0.1; done
  return 1
}
holder_done() {
  local box=$1 i
  for ((i = 0; i < 60; i++)); do docker exec "$box" test -e /lab/holder-done && return 0; sleep 1; done
  return 1
}

# Runs a command in the box, stdin /dev/null, its output kept in /lab/<tag>.out. Prints "<exit> <milliseconds>".
timed() {
  local box=$1 tag=$2 command=$3; shift 3
  docker exec "$@" "$box" bash -c \
    's=$(date +%s%3N); ( '"$command"' ) < /dev/null > /lab/'"$tag"'.out 2>&1; r=$?; printf "%s %s\n" "$r" "$(( $(date +%s%3N) - s ))"'
}
version_of() { docker exec "$1" rpm -q --queryformat '%{VERSION}' cotal 2> /dev/null; }
has_line() { if docker exec "$1" grep -qF -- "$3" "/lab/$2.out" 2> /dev/null; then echo yes; else echo no; fi; }
lockline() { has_line "$1" "$2" "can't create transaction lock on $LOCK (Resource temporarily unavailable)"; }
waitline() { has_line "$1" "$2" "waiting for transaction lock on $LOCK"; }

RPM_F='rpm --nosignature -F /lab/pkgs/cotal-1.0.1.rpm'
RPM_F_TTY="script -qec '$RPM_F' /dev/null"
DNF_INSTALL="dnf5 -y --nogpgcheck --disablerepo='*' install /lab/pkgs/cotal-1.0.1.rpm"

# One part of R0 to R2: <row> <part> <holder seconds, or 0> <command>. Sets P_EXIT, P_MS, P_VERSION, P_LOCK, P_WAIT, or
# P_UNREACHED with the reason.
P_EXIT='' P_MS='' P_VERSION='' P_LOCK='' P_WAIT='' P_UNREACHED=''
part() {
  local seconds=$3 command=$4 box
  P_UNREACHED=''
  prepare && box=$BOX || { P_UNREACHED="the $2's container could not be prepared"; return; }
  if (( seconds > 0 )); then hold "$box" "$seconds" || { P_UNREACHED="the $2's holder did not hold"; discard "$box"; return; }; fi
  read -r P_EXIT P_MS <<< "$(timed "$box" part "$command")"
  P_VERSION=$(version_of "$box") P_LOCK=$(lockline "$box" part) P_WAIT=$(waitline "$box" part)
  discard "$box"
}

r0() {
  local ok=yes ce cm cv cl cw
  part R0 case 30 "$RPM_F"; [[ -z $P_UNREACHED ]] || { not_reached R0 "$P_UNREACHED"; return; }
  ce=$P_EXIT cm=$P_MS cv=$P_VERSION cl=$P_LOCK cw=$P_WAIT
  [[ $ce == 1 && $cm -le 3000 && $cv == 1.0.0 && $cl == yes && $cw == no ]] || ok=no
  part R0 control 0 "$RPM_F"; [[ -z $P_UNREACHED ]] || { not_reached R0 "$P_UNREACHED"; return; }
  [[ $P_EXIT == 0 && $P_MS -le 10000 && $P_VERSION == 1.0.1 && $P_LOCK == no ]] || ok=no
  echo "  COUNT R0 case_exit=$ce case_ms=$cm case_version=$cv case_lockline=$cl case_waitline=$cw control_exit=$P_EXIT control_ms=$P_MS control_version=$P_VERSION control_lockline=$P_LOCK"
  row "R0 rpm -F with stdin /dev/null gives up at once on a held lock" $ok
}

r1() {
  local ok=yes ce cm cv cl cw
  part R1 case 8 "$RPM_F_TTY"; [[ -z $P_UNREACHED ]] || { not_reached R1 "$P_UNREACHED"; return; }
  ce=$P_EXIT cm=$P_MS cv=$P_VERSION cl=$P_LOCK cw=$P_WAIT
  [[ $ce == 0 && $cm -ge 4000 && $cm -le 20000 && $cv == 1.0.1 && $cw == yes ]] || ok=no
  part R1 control 0 "$RPM_F_TTY"; [[ -z $P_UNREACHED ]] || { not_reached R1 "$P_UNREACHED"; return; }
  [[ $P_EXIT == 0 && $P_MS -le 10000 && $P_VERSION == 1.0.1 && $P_WAIT == no ]] || ok=no
  echo "  COUNT R1 case_exit=$ce case_ms=$cm case_version=$cv case_lockline=$cl case_waitline=$cw control_exit=$P_EXIT control_ms=$P_MS control_version=$P_VERSION control_waitline=$P_WAIT"
  row "R1 rpm -F under a terminal waits for the lock" $ok
}

r2() {
  local ok=yes ce cm cv cl cw
  part R2 case 30 "$DNF_INSTALL"; [[ -z $P_UNREACHED ]] || { not_reached R2 "$P_UNREACHED"; return; }
  ce=$P_EXIT cm=$P_MS cv=$P_VERSION cl=$P_LOCK cw=$P_WAIT
  [[ $ce == 1 && $cm -le 15000 && $cv == 1.0.0 ]] || ok=no
  part R2 control 0 "$DNF_INSTALL"; [[ -z $P_UNREACHED ]] || { not_reached R2 "$P_UNREACHED"; return; }
  [[ $P_EXIT == 0 && $P_MS -le 30000 && $P_VERSION == 1.0.1 ]] || ok=no
  echo "  COUNT R2 case_exit=$ce case_ms=$cm case_version=$cv case_lockline=$cl case_waitline=$cw control_exit=$P_EXIT control_ms=$P_MS control_version=$P_VERSION"
  row "R2 dnf5 install does not wait for a held lock" $ok
}

# R3: the worker, as shipped, with DNF5's lookups and rpmkeys stood in and the real rpm.
worker_ready() {
  docker exec "$1" bash -c "install -d -m 755 /usr/lib/Cotal $STATE /usr/share/keyrings &&
    install -m 755 /lab/package-update /usr/lib/Cotal/package-update && printf 'rpm\n' > /usr/lib/Cotal/package-format &&
    : > /usr/share/keyrings/cotal-archive.asc && : > /usr/lib/Cotal/cotal.repo &&
    ln -sfn /opt/lab/dnf5 /usr/bin/dnf && install -m 755 /opt/lab/rpmkeys /usr/bin/rpmkeys" > /dev/null 2>&1
}
worker() { timed "$1" "$2" 'bash /usr/lib/Cotal/package-update install' -e "INVOCATION_ID=$2"; }
run_file() { docker exec "$1" cat "$STATE/runs/$2.json" 2> /dev/null; }
# A run file field as the worker wrote it, without quotes: a fixed word or null.
field() { sed -n 's/.*"'"$2"'":\("[a-z-]*"\|null\).*/\1/p' <<< "$1" | tr -d '"'; }
# Which run a pointer names: run1, another, or absent.
names() {
  local text
  text=$(docker exec "$1" cat "$STATE/$2" 2> /dev/null) || { echo absent; return; }
  [[ $text == "{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"$3\"}" ]] && echo run1 || echo another
}

# One part of R3: <part> <holder seconds, or 0>. Sets the W_ values, or W_UNREACHED with the reason.
W_UNREACHED=''
r3_part() {
  local which=$1 seconds=$2 box id1 id2 file1 file2
  W_UNREACHED=''
  prepare && box=$BOX || { W_UNREACHED="the $which's container could not be prepared"; return; }
  worker_ready "$box" || { W_UNREACHED="the $which's worker could not be set up"; discard "$box"; return; }
  if (( seconds > 0 )); then hold "$box" "$seconds" || { W_UNREACHED="the $which's holder did not hold"; discard "$box"; return; }; fi
  id1=$(rid); read -r W1_EXIT W1_MS <<< "$(worker "$box" "$id1")"
  file1=$(run_file "$box" "$id1")
  W1_STATE=$(field "$file1" state) W1_STAGE=$(field "$file1" stage) W1_OUTCOME=$(field "$file1" outcome)
  W1_CODE=$(field "$file1" code) W1_CHANGED=$(field "$file1" changed) W1_LOCK=$(lockline "$box" "$id1")
  W1_INSTALL=$(names "$box" last-install.json "$id1") W1_INSTALLED=$(names "$box" last-installed.json "$id1")
  W1_VERSION=$(version_of "$box")
  if (( seconds > 0 )); then holder_done "$box" || { W_UNREACHED="the $which's holder did not end"; discard "$box"; return; }; fi
  id2=$(rid); read -r W2_EXIT W2_MS <<< "$(worker "$box" "$id2")"
  file2=$(run_file "$box" "$id2")
  W2_OUTCOME=$(field "$file2" outcome) W2_CODE=$(field "$file2" code)
  discard "$box"
}
w_count() {
  echo "  COUNT R3 $1 run1_exit=$W1_EXIT run1_ms=$W1_MS run1_state=$W1_STATE run1_stage=$W1_STAGE run1_outcome=$W1_OUTCOME run1_code=$W1_CODE run1_changed=$W1_CHANGED run1_lockline=$W1_LOCK last_install=$W1_INSTALL last_installed=$W1_INSTALLED version=$W1_VERSION run2_exit=$W2_EXIT run2_outcome=$W2_OUTCOME run2_code=$W2_CODE"
}

r3() {
  local ok=yes
  r3_part case 30; [[ -z $W_UNREACHED ]] || { not_reached R3 "$W_UNREACHED"; return; }
  [[ $W1_EXIT == 1 && $W1_MS -le 20000 && $W1_LOCK == yes && $W1_STATE == ended && $W1_STAGE == install && $W1_OUTCOME == failed
    && $W1_CODE == install && $W1_CHANGED == maybe && $W1_INSTALL == run1 && $W1_INSTALLED == absent && $W1_VERSION == 1.0.0
    && $W2_EXIT == 0 && $W2_OUTCOME == refused && $W2_CODE == unresolved ]] || ok=no
  w_count case
  r3_part control 0; [[ -z $W_UNREACHED ]] || { not_reached R3 "$W_UNREACHED"; return; }
  [[ $W1_EXIT == 0 && $W1_MS -le 30000 && $W1_STATE == ended && $W1_STAGE == install && $W1_OUTCOME == installed
    && $W1_CODE == null && $W1_CHANGED == yes && $W1_INSTALL == run1 && $W1_INSTALLED == run1 && $W1_VERSION == 1.0.1
    && $W2_EXIT == 0 && $W2_OUTCOME == none && $W2_CODE == null ]] || ok=no
  w_count control
  row "R3 the worker's rpm install on a held lock fails as may have changed, and pauses the next install" $ok
}

r0; r1; r2; r3
tally
(( passed == ROWS )) && exit 0 || exit 1
