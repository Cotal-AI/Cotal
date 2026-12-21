#!/bin/bash
# The Linux updater's lock file, measured: who can hold it, what the worker does while it waits, and what each proposed change
# leaves. Predictions: lab/9451/PREDICTIONS.md. Design: lab/9451/DESIGN.md.
#
# Each row runs in its own disposable container (debian:12 pinned by digest, --network none), removed by its recorded id at the
# end. The worker is the real package-update from this checkout, run as root with INVOCATION_ID set and no systemd. The package
# tools it calls for a deb check are small stand-ins. No product file is edited; the options are applied by hand inside the
# containers. Every printed line is a fixed label or a count.
#
# Needs docker. Run from anywhere: bash lab/9451/lab.sh
set -o pipefail

IMAGE=debian@sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6
ROWS=11
STATE=/var/lib/cotal-package-update
NOBODY=65534
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
WORKER=$repo/desktop/src-tauri/installers/linux-update/package-update
PRERM=$repo/desktop/src-tauri/installers/command-line/linux-prerm

passed=0 failed=0 unreached=0
boxes=()
scratch=$(mktemp -d)
cleanup() {
  local box
  for box in "${boxes[@]}"; do docker rm -f "$box" > /dev/null 2>&1; done
  rm -rf -- "$scratch"
}
trap cleanup EXIT

row() { if [[ $2 == yes ]]; then passed=$((passed + 1)); echo "  ✓ $1"; else failed=$((failed + 1)); echo "  ✗ FAIL: $1"; fi; }
not_reached() { unreached=$((unreached + 1)); echo "  NOT REACHED $1: $2"; }
tally() { echo "lab-9451: rows=$ROWS passed=$passed failed=$failed not-reached=$unreached"; }

if ! command -v docker > /dev/null || ! docker version > /dev/null 2>&1; then
  echo "docker is not available"; unreached=$ROWS; tally; exit 1
fi
if ! docker pull -q "$IMAGE" > /dev/null; then
  echo "the pinned image could not be pulled"; unreached=$ROWS; tally; exit 1
fi

# The stand-in for every package tool a deb check calls: cotal 0.214.1 installed and offered, so a run past the lock ends none.
# systemctl answers every unit inactive. Any other call fails closed.
cat > "$scratch/stand-in" <<'EOF'
#!/bin/bash
case ${0##*/} in
  dpkg-query) printf 'installed 0.214.1\n'; exit 0 ;;
  apt-config) exit 0 ;;
  apt-get) case " $* " in *" update "*) exit 0 ;; esac ;;
  apt-cache) case " $* " in *" policy cotal "*) printf 'cotal:\n  Installed: 0.214.1\n  Candidate: 0.214.1\n'; exit 0 ;; esac ;;
  systemctl) case " $* " in *" show "*) printf 'ActiveState=inactive\nInvocationID=\n'; exit 0 ;; esac ;;
esac
exit 1
EOF

rid() { od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }

# A container with the worker at /usr/lib/Cotal, its state folder, a key file, the stand-ins, and linux-prerm at /run. Sets BOX to
# its id. It runs in this shell, never in $(...), so the id reaches the cleanup list.
BOX=''
prepare() {
  local format=$1 box
  box=$(docker run -d --network none "$IMAGE" sleep infinity 2> /dev/null) || return 1
  [[ $box =~ ^[0-9a-f]{64}$ ]] || return 1
  boxes+=("$box")
  docker exec "$box" install -d -m 755 /usr/lib/Cotal "$STATE" /usr/share/keyrings > /dev/null 2>&1 || return 1
  docker cp "$WORKER" "$box:/usr/lib/Cotal/package-update" > /dev/null 2>&1 || return 1
  docker cp "$PRERM" "$box:/run/linux-prerm" > /dev/null 2>&1 || return 1
  docker cp "$scratch/stand-in" "$box:/run/stand-in" > /dev/null 2>&1 || return 1
  docker exec "$box" bash -c "printf '%s\n' $format > /usr/lib/Cotal/package-format && : > /usr/share/keyrings/cotal-archive.asc &&
    for tool in apt-get apt-cache apt-config dpkg-query systemctl; do install -m 755 /run/stand-in /usr/bin/\$tool; done" > /dev/null 2>&1 ||
    return 1
  BOX=$box
}

# Runs a shell command in the box as <user>, with INVOCATION_ID set unless the id is -, and prints "<exit> <milliseconds>".
timed() {
  local box=$1 user=$2 id=$3 command=$4 env=()
  [[ $id != - ]] && env=(-e "INVOCATION_ID=$id")
  docker exec -u "$user" ${env[@]+"${env[@]}"} "$box" bash -c \
    's=$(date +%s%3N); '"$command"' > /dev/null 2>&1; r=$?; printf "%s %s\n" "$r" "$(( $(date +%s%3N) - s ))"'
}
worker() { timed "$1" 0 "$2" "bash /usr/lib/Cotal/package-update $3"; }
# A worker run left running in the background; its "<exit> <milliseconds>" lands in /tmp/<id>.done when it ends.
worker_bg() {
  docker exec -d -e "INVOCATION_ID=$2" "$1" bash -c 's=$(date +%s%3N); bash /usr/lib/Cotal/package-update '"$3"' > /dev/null 2>&1; r=$?
    printf "%s %s\n" "$r" "$(( $(date +%s%3N) - s ))" > /tmp/'"$2"'.new; mv /tmp/'"$2"'.new /tmp/'"$2"'.done'
}
done_of() { docker exec "$1" cat "/tmp/$2.done" 2> /dev/null; }
wait_done() {
  local box=$1 id=$2 limit=$3 i
  for ((i = 0; i < limit; i++)); do done_of "$box" "$id" && return 0; sleep 1; done
  return 1
}
run_file() { docker exec "$1" cat "$STATE/runs/$2.json" 2> /dev/null; }
# Whether a run file holds each "field":value pair given, written as it appears in the file.
holds() { local text=$1 pair; shift; for pair in "$@"; do [[ $text == *"$pair"* ]] || return 1; done; }
run_count() { docker exec "$1" bash -c "ls -A $STATE/runs | grep -cE '^[0-9a-f]{32}\.json$'" 2> /dev/null; }
exists() { docker exec "$1" test -e "$2"; }
# flock -n's exit code for <user> on <file>, with any extra flock options.
try_lock() { docker exec -u "$2" "$1" bash -c "flock -n $4 '$3' true 2> /dev/null; echo \$?"; }

# A holder: `flock <kind> -o <file> sleep <seconds>` as <user>, in the background. Held once a root flock -n on the file fails.
hold() {
  local box=$1 user=$2 kind=$3 file=$4 seconds=$5 tag=$6 i
  docker exec -d -u "$user" "$box" bash -c "echo \$\$ > /tmp/hold-$tag.pid; exec flock $kind -o '$file' sleep $seconds" || return 1
  for ((i = 0; i < 50; i++)); do [[ $(try_lock "$box" 0 "$file") == 1 ]] && return 0; sleep 0.1; done
  return 1
}
release() {
  local box=$1 tag=$2 file=$3 i
  docker exec "$box" bash -c "kill \"\$(cat /tmp/hold-$tag.pid)\"" > /dev/null 2>&1
  for ((i = 0; i < 50; i++)); do [[ $(try_lock "$box" 0 "$file") == 0 ]] && return 0; sleep 0.1; done
  return 1
}
seed_paused() {
  docker exec "$1" bash -c "printf '%s\n' '{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"$(rid)\"}' > $STATE/last-install.json"
}
# The lock file, made the way the worker makes it: one check. Prints that check's "<exit> <milliseconds>".
first_check() { worker "$1" "$(rid)" check; }
ok_none() { holds "$1" '"state":"ended"' '"outcome":"none"'; }

LOCK=$STATE/lock

echo "lab-9451: the Linux updater's lock file"
echo "Main, as shipped"

# R1: the repro.
r1() {
  local box id1 id2 c1 m1 mode5 file5 done2 status2 ms2 file2 runs ok=yes
  prepare deb && box=$BOX || { not_reached R1 "the container could not be prepared"; return; }
  id1=$(rid); read -r c1 m1 <<< "$(worker "$box" "$id1" check)"
  mode5=$(docker exec "$box" stat -c '%a %U:%G' "$LOCK" 2> /dev/null)
  ok_none "$(run_file "$box" "$id1")" && [[ $c1 == 0 && $m1 -lt 10000 && $mode5 == "644 root:root" ]] || ok=no
  hold "$box" $NOBODY -s "$LOCK" 20 r1 || { not_reached R1 "the non-root holder did not take the lock"; return; }
  id2=$(rid); worker_bg "$box" "$id2" check || { not_reached R1 "the blocked check could not be started"; return; }
  sleep 5
  file5=$(run_file "$box" "$id2")
  done_of "$box" "$id2" > /dev/null && ok=no
  holds "$file5" '"state":"waiting"' '"stage":"lock"' '"outcome":null' || ok=no
  wait_done "$box" "$id2" 60 > /dev/null || { not_reached R1 "the blocked check did not end"; return; }
  read -r status2 ms2 <<< "$(done_of "$box" "$id2")"
  file2=$(run_file "$box" "$id2")
  runs=$(run_count "$box")
  ok_none "$file2" && [[ $status2 == 0 && $ms2 -ge 14000 && $runs == 2 ]] || ok=no
  echo "  COUNT R1 control_exit=$c1 control_ms=$m1 lock_mode=${mode5// /_} held_exit=$status2 held_ms=$ms2 run_files=$runs"
  row "R1 a non-root holder stalls a check until it lets go" $ok
}

# R2 and R3: the -w 600 timeout, its record, and the installs after it.
r2_box=''
r2() {
  local box id status ms file runs c3 m3 ok=yes
  prepare deb && box=$BOX || { not_reached R2 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached R2 "the first check did not end none"; return; }
  hold "$box" $NOBODY -s "$LOCK" 640 r2 || { not_reached R2 "the non-root holder did not take the lock"; return; }
  id=$(rid); worker_bg "$box" "$id" check || { not_reached R2 "the blocked check could not be started"; return; }
  wait_done "$box" "$id" 700 > /dev/null || { not_reached R2 "the blocked check did not end within 700 s"; return; }
  read -r status ms <<< "$(done_of "$box" "$id")"
  file=$(run_file "$box" "$id")
  [[ $status == 1 && $ms -ge 600000 && $ms -le 615000 ]] || ok=no
  holds "$file" '"state":"waiting"' '"stage":"lock"' '"outcome":null' '"ended":null' || ok=no
  exists "$box" "$STATE/last-install.json" && ok=no
  exists "$box" "$STATE/last-installed.json" && ok=no
  release "$box" r2 "$LOCK" || { not_reached R2 "the holder could not be released"; return; }
  local cid; cid=$(rid); read -r c3 m3 <<< "$(worker "$box" "$cid" check)"
  ok_none "$(run_file "$box" "$cid")" && [[ $c3 == 0 ]] || ok=no
  runs=$(run_count "$box")
  [[ $runs == 3 ]] || ok=no
  echo "  COUNT R2 timed_out_exit=$status timed_out_ms=$ms control_exit=$c3 run_files=$runs"
  row "R2 the -w 600 wait ends exit 1 with the run left at waiting, stage lock" $ok
  r2_box=$box
}
r3() {
  local id status ms file box cid cstatus cms cfile ok=yes
  [[ -n $r2_box ]] || { not_reached R3 "R2's container did not reach its control"; return; }
  id=$(rid); read -r status ms <<< "$(worker "$r2_box" "$id" install)"
  file=$(run_file "$r2_box" "$id")
  ok_none "$file" && [[ $status == 0 ]] || ok=no
  prepare deb && box=$BOX || { not_reached R3 "the control's container could not be prepared"; return; }
  seed_paused "$box" || { not_reached R3 "the paused state could not be seeded"; return; }
  cid=$(rid); read -r cstatus cms <<< "$(worker "$box" "$cid" install)"
  cfile=$(run_file "$box" "$cid")
  holds "$cfile" '"state":"ended"' '"outcome":"refused"' '"code":"unresolved"' && [[ $cstatus == 0 ]] || ok=no
  echo "  COUNT R3 after_timeout_exit=$status paused_control_exit=$cstatus"
  row "R3 a timed-out run does not pause the next install" $ok
}

# R4: the paused administrator install's -n.
r4() {
  local box id status ms file cbox cid cstatus cms cfile ok=yes
  prepare lab && box=$BOX || { not_reached R4 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 1 ]] || { not_reached R4 "the first check did not end as unsupported"; return; }
  seed_paused "$box" || { not_reached R4 "the paused state could not be seeded"; return; }
  hold "$box" $NOBODY -s "$LOCK" 30 r4 || { not_reached R4 "the non-root holder did not take the lock"; return; }
  id=$(rid); read -r status ms <<< "$(worker "$box" "$id" admin-install)"
  file=$(run_file "$box" "$id")
  [[ $status == 0 && $ms -lt 5000 ]] || ok=no
  holds "$file" '"state":"ended"' '"outcome":"refused"' '"code":"unresolved"' '"stage":"check"' '"changed":"no"' || ok=no
  prepare lab && cbox=$BOX || { not_reached R4 "the control's container could not be prepared"; return; }
  read -r cstatus cms <<< "$(first_check "$cbox")"; [[ $cstatus == 1 ]] || { not_reached R4 "the control's first check did not end as unsupported"; return; }
  seed_paused "$cbox" || { not_reached R4 "the control's paused state could not be seeded"; return; }
  cid=$(rid); read -r cstatus cms <<< "$(worker "$cbox" "$cid" admin-install)"
  cfile=$(run_file "$cbox" "$cid")
  [[ $cstatus == 1 ]] || ok=no
  holds "$cfile" '"state":"ended"' '"outcome":"failed"' '"code":"unsupported"' '"stage":"check"' || ok=no
  echo "  COUNT R4 held_exit=$status held_ms=$ms control_exit=$cstatus"
  row "R4 a holder makes the paused administrator install refuse unresolved at once" $ok
}

# R5: removal while a user holds the lock.
r5() {
  local box status ms cbox cstatus cms ok=yes
  prepare deb && box=$BOX || { not_reached R5 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached R5 "the first check did not end none"; return; }
  hold "$box" $NOBODY -s "$LOCK" 30 r5 || { not_reached R5 "the non-root holder did not take the lock"; return; }
  read -r status ms <<< "$(timed "$box" 0 - "sh /run/linux-prerm remove")"
  [[ $status == 1 && $ms -ge 10000 && $ms -le 15000 ]] || ok=no
  exists "$box" "$STATE/removing" && ok=no
  prepare deb && cbox=$BOX || { not_reached R5 "the control's container could not be prepared"; return; }
  read -r cstatus cms <<< "$(timed "$cbox" 0 - "sh /run/linux-prerm remove")"
  [[ $cstatus == 0 && $cms -lt 5000 ]] || ok=no
  exists "$cbox" "$STATE/removing" || ok=no
  echo "  COUNT R5 held_exit=$status held_ms=$ms control_exit=$cstatus control_ms=$cms"
  row "R5 a held lock makes the package's removal fail after 10 s" $ok
}

echo "Option (a): a 0600 lock file"

a1() {
  local box status ms before after id cstatus cms ok=yes
  prepare deb && box=$BOX || { not_reached A1 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached A1 "the first check did not end none"; return; }
  before=$(try_lock "$box" $NOBODY "$LOCK" -s)
  docker exec "$box" chmod 600 "$LOCK" || { not_reached A1 "the lock file could not be narrowed"; return; }
  after=$(try_lock "$box" $NOBODY "$LOCK" -s)
  id=$(rid); read -r cstatus cms <<< "$(worker "$box" "$id" check)"
  [[ $before == 0 && $after == 66 && $cstatus == 0 && $cms -lt 10000 ]] || ok=no
  ok_none "$(run_file "$box" "$id")" || ok=no
  echo "  COUNT A1 nobody_at_644=$before nobody_at_600=$after check_exit=$cstatus check_ms=$cms"
  row "A1 at 0600 a non-root open is refused and the worker still runs" $ok
}

a2() {
  local box status ms probe id file5 status2 ms2 ok=yes
  prepare deb && box=$BOX || { not_reached A2 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached A2 "the first check did not end none"; return; }
  hold "$box" $NOBODY -s "$LOCK" 25 a2 || { not_reached A2 "the non-root holder did not take the lock"; return; }
  docker exec "$box" chmod 600 "$LOCK" || { not_reached A2 "the lock file could not be narrowed"; return; }
  probe=$(try_lock "$box" $NOBODY "$LOCK" -s)
  id=$(rid); worker_bg "$box" "$id" check || { not_reached A2 "the check could not be started"; return; }
  sleep 5
  file5=$(run_file "$box" "$id")
  done_of "$box" "$id" > /dev/null && ok=no
  holds "$file5" '"state":"waiting"' '"stage":"lock"' || ok=no
  wait_done "$box" "$id" 60 > /dev/null || { not_reached A2 "the check did not end"; return; }
  read -r status2 ms2 <<< "$(done_of "$box" "$id")"
  [[ $probe == 66 && $status2 == 0 && $ms2 -ge 14000 ]] || ok=no
  ok_none "$(run_file "$box" "$id")" || ok=no
  echo "  COUNT A2 new_nobody_open=$probe check_exit=$status2 check_ms=$ms2"
  row "A2 a descriptor opened before the chmod still stalls the worker" $ok
}

a3() {
  local box status ms i1 i2 inplace rbox r1 r2 replaced ok=yes
  prepare deb && box=$BOX || { not_reached A3 "the in-place container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached A3 "the first check did not end none"; return; }
  hold "$box" 0 -x "$LOCK" 30 a3 || { not_reached A3 "the root holder did not take the lock"; return; }
  i1=$(docker exec "$box" stat -c %i "$LOCK"); docker exec "$box" chmod 600 "$LOCK"; i2=$(docker exec "$box" stat -c %i "$LOCK")
  inplace=$(try_lock "$box" 0 "$LOCK")
  [[ -n $i1 && $i1 == "$i2" && $inplace == 1 ]] || ok=no
  prepare deb && rbox=$BOX || { not_reached A3 "the replacing container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$rbox")"; [[ $status == 0 ]] || { not_reached A3 "the replacing first check did not end none"; return; }
  hold "$rbox" 0 -x "$LOCK" 30 a3 || { not_reached A3 "the replacing root holder did not take the lock"; return; }
  r1=$(docker exec "$rbox" stat -c %i "$LOCK")
  docker exec "$rbox" bash -c "install -m 600 /dev/null $LOCK.new && mv -f $LOCK.new $LOCK" || { not_reached A3 "the lock file could not be replaced"; return; }
  r2=$(docker exec "$rbox" stat -c %i "$LOCK")
  replaced=$(try_lock "$rbox" 0 "$LOCK")
  [[ -n $r1 && -n $r2 && $r1 != "$r2" && $replaced == 0 ]] || ok=no
  echo "  COUNT A3 in_place_same_inode=$([[ $i1 == "$i2" ]] && echo 1 || echo 0) in_place_lock=$inplace replaced_same_inode=$([[ $r1 == "$r2" ]] && echo 1 || echo 0) replaced_lock=$replaced"
  row "A3 inside a locked install a chmod keeps one lock, and replacing the file splits it" $ok
}

echo "Option (b): the lock in a root-only folder"

make_lock_dir() { docker exec "$1" bash -c "install -d -m 700 $STATE/lock.d && install -m 644 /dev/null $STATE/lock.d/lock"; }

b1() {
  local box status ms before after ok=yes
  prepare deb && box=$BOX || { not_reached B1 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached B1 "the first check did not end none"; return; }
  before=$(try_lock "$box" $NOBODY "$LOCK" -s)
  make_lock_dir "$box" || { not_reached B1 "the root-only folder could not be made"; return; }
  after=$(try_lock "$box" $NOBODY "$STATE/lock.d/lock" -s)
  [[ $before == 0 && $after == 66 ]] || ok=no
  echo "  COUNT B1 nobody_old_path=$before nobody_new_path=$after"
  row "B1 in a 0700 folder a non-root open is refused" $ok
}

b2() {
  local box status ms old new ok=yes
  prepare deb && box=$BOX || { not_reached B2 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached B2 "the first check did not end none"; return; }
  hold "$box" $NOBODY -s "$LOCK" 30 b2 || { not_reached B2 "the non-root holder did not take the lock"; return; }
  make_lock_dir "$box" || { not_reached B2 "the root-only folder could not be made"; return; }
  old=$(try_lock "$box" 0 "$LOCK"); new=$(try_lock "$box" 0 "$STATE/lock.d/lock")
  [[ $old == 1 && $new == 0 ]] || ok=no
  echo "  COUNT B2 root_old_path=$old root_new_path=$new"
  row "B2 a stale descriptor on the old path holds nothing at the new one" $ok
}

b3() {
  local box status ms new old ok=yes
  prepare deb && box=$BOX || { not_reached B3 "the container could not be prepared"; return; }
  read -r status ms <<< "$(first_check "$box")"; [[ $status == 0 ]] || { not_reached B3 "the first check did not end none"; return; }
  hold "$box" 0 -x "$LOCK" 30 b3 || { not_reached B3 "the root holder did not take the lock"; return; }
  make_lock_dir "$box" || { not_reached B3 "the root-only folder could not be made"; return; }
  new=$(try_lock "$box" 0 "$STATE/lock.d/lock"); old=$(try_lock "$box" 0 "$LOCK")
  [[ $new == 0 && $old == 1 ]] || ok=no
  echo "  COUNT B3 new_path_only=$new old_path_first=$old"
  row "B3 a new worker that takes only the new path runs beside the old one" $ok
}

r1; r2; r3; r4; r5
a1; a2; a3
b1; b2; b3
echo "Option (c): not measured here (no systemd in the containers); see DESIGN.md section 2"
tally
(( passed == ROWS )) && exit 0 || exit 1
