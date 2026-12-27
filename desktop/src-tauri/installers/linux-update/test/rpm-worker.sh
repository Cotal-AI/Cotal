#!/bin/bash
# Run inside a fresh Debian container with this directory's parent mounted at /updater.
set -euo pipefail
[[ -f /.dockerenv || -f /run/.containerenv ]] || exit 2
app=/usr/lib/Cotal
state=/var/lib/cotal-package-update
fixture=/run/cotal-worker-fixture
[[ ! -e $app && ! -e $state ]] || exit 2
install -d "$app" "$state/runs" "$fixture"
install /updater/package-update "$app/package-update"
echo rpm > "$app/package-format"
touch "$app/cotal.repo" /usr/share/keyrings/cotal-archive.asc

cat > "$fixture/tool" <<'STANDIN'
#!/bin/bash
f=/run/cotal-worker-fixture
read -r installed instance < "$f/installed"
read -r candidate < "$f/candidate"
read -r scenario < "$f/scenario"
case ${0##*/} in
  dnf5)
    case " $* " in
      *' --version '*) echo 'dnf5 version 5.4.6.0' ;;
      *' repoquery '*) printf '%s' "$candidate" ;;
      *' --assumeno upgrade '*)
        if [[ $candidate == "$installed" ]]; then echo 'Nothing to do.'; exit 0; fi
        printf 'Upgrading:\n cotal x86_64 %s-1 cotal-desktop 1 KiB\n' "$candidate"
        exit 1 ;;
      *' --assumeno reinstall '*)
        if [[ $scenario == held ]]; then echo 'only packages excluded by versionlock'; exit 1; fi
        printf 'Reinstalling:\n cotal x86_64 %s-1 cotal-desktop 1 KiB\n' "$candidate"
        exit 1 ;;
      *' download '*) touch cotal.rpm ;;
      *) exit 2 ;;
    esac ;;
  rpm)
    case " $* " in
      *' -E '*'%{_arch}'*) echo x86_64 ;;
      *' -E '*'%{_rpmlock_path}'*) echo /usr/lib/sysimage/rpm/.rpm.lock ;;
      *' -q '*'%{DBINSTANCE}'*) printf '%s %s\n' "$installed" "$instance" ;;
      *' -q '*) printf '%s' "$installed" ;;
      *' -qp --obsoletes '*) exit 0 ;;
      *' -qp --queryformat '*) printf 'cotal %s x86_64' "$candidate" ;;
      *' --test '*) exit 0 ;;
      *' -F '*|*' -U '*)
        case $scenario in
          busy|drift)
            if [[ $scenario == drift ]]; then echo '1.0.2 11' > "$f/installed"; fi
            echo "error: can't create transaction lock on /usr/lib/sysimage/rpm/.rpm.lock (Resource temporarily unavailable)" >&2
            exit 1 ;;
          no-op) exit 0 ;;
        esac
        [[ $candidate != "$installed" || " $* " == *' --replacepkgs '* && " $* " == *' -U '* ]] || exit 0
        printf '%s %s\n' "$candidate" "$((instance + 1))" > "$f/installed"
        echo install >> "$f/events" ;;
      *) exit 2 ;;
    esac ;;
  rpmkeys) exit 0 ;;
  systemctl) printf 'ActiveState=inactive\nInvocationID=\n' ;;
  mv)
    /usr/bin/mv "$@" || exit
    case ${!#} in
      */last-installed.json)
        echo pointer >> "$f/events"
        if [[ $scenario == killed-before-end ]]; then kill -KILL "$PPID"; fi ;;
      */runs/*.json)
        if grep -q '"outcome":"installed"' "${!#}"; then echo ended >> "$f/events"; fi ;;
    esac ;;
esac
STANDIN
for tool in dnf5 rpm rpmkeys systemctl mv; do
  install "$fixture/tool" "/usr/local/bin/$tool"
  ln -s "/usr/local/bin/$tool" "/usr/sbin/$tool"
done
ln -s dnf5 /usr/sbin/dnf

prior=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
run=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
printf '{"kind":"cotal-linux-package-update-run","schema":1,"run":"%s","mode":"install","started":1,"state":"ended","stage":"install","outcome":"installed","code":null,"changed":"yes","installedBefore":"0.9.9","candidate":"1.0.0","installedAfter":"1.0.0","resolvedBy":null,"ended":2}\n' "$prior" > "$state/runs/$prior.json"
pointer() { printf '{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"%s"}\n' "$1"; }
fails=0
case_run() {
  local scenario=$1 version=$2 mode=$3 pending=$4 expected=$5 result=0 observed
  printf '1.0.0 10\n' > "$fixture/installed"
  echo "$version" > "$fixture/candidate"
  echo "$scenario" > "$fixture/scenario"
  : > "$fixture/events"
  pointer "$pending" > "$state/last-install.json"
  pointer "$prior" > "$state/last-installed.json"
  rm -f "$state/runs/$run.json"
  INVOCATION_ID=$run bash "$app/package-update" "$mode" > "$fixture/log" 2>&1 || result=$?
  local outcome code changed install installed events
  outcome=$(sed -n 's/.*"outcome":"\([^"]*\)".*/\1/p' "$state/runs/$run.json")
  code=$(sed -n 's/.*"code":\("[^"]*"\|null\).*/\1/p' "$state/runs/$run.json" | tr -d '"')
  changed=$(sed -n 's/.*"changed":"\([^"]*\)".*/\1/p' "$state/runs/$run.json")
  install=$(sed -n 's/.*"run":"\(.\).*/\1/p' "$state/last-install.json")
  installed=$(sed -n 's/.*"run":"\(.\).*/\1/p' "$state/last-installed.json")
  events=$(paste -sd , "$fixture/events")
  observed="$result/$outcome/$code/$changed/$install/$installed/$events"
  printf '%s: %s\n' "$scenario" "$observed"
  if [[ $observed != "$expected" ]]; then
    printf 'wanted: %s\n' "$expected"
    cat "$fixture/log"
    fails=$((fails + 1))
  fi
}

if [[ $# == 0 || $1 == busy ]]; then
  case_run busy 1.0.1 install "$prior" '1/failed/busy/no/a/a/'
  case_run drift 1.0.1 install "$prior" '1/failed/install/maybe/b/a/'
fi
if [[ $# == 0 || $1 == reinstall ]]; then
  case_run no-op 1.0.0 admin-install cccccccccccccccccccccccccccccccc '1/failed/install/no/b/a/'
  case_run held 1.0.0 admin-install cccccccccccccccccccccccccccccccc '0/refused/held/no/c/a/'
  case_run reinstall 1.0.0 admin-install cccccccccccccccccccccccccccccccc '0/installed/null/yes/b/b/install,pointer,ended'
  observed=$(runuser -u nobody -- bash "$app/package-update" paused)
  printf 'after reinstall: %s\n' "$observed"
  [[ $observed == clear ]] || fails=$((fails + 1))
  chmod 600 "$state/runs/$run.json"
  status=0
  observed=$(runuser -u nobody -- bash "$app/package-update" paused) || status=$?
  printf 'unreadable install record: exit=%s output=%s\n' "$status" "$observed"
  [[ $status == 1 && -z $observed ]] || fails=$((fails + 1))
  chmod 644 "$state/runs/$run.json"
fi
if [[ $# == 0 || $1 == commit ]]; then
  case_run ordered 1.0.1 install "$prior" '0/installed/null/yes/b/b/install,pointer,ended'
  case_run killed-before-end 1.0.1 install "$prior" '137//null/maybe/b/b/install,pointer'
  observed=$(bash "$app/package-update" paused)
  printf 'after crash: %s\n' "$observed"
  [[ $observed == paused ]] || fails=$((fails + 1))
fi
if [[ ${1:-} == compatibility ]]; then
  shopt -s nullglob
  workers=(/historical-workers/*)
  (( ${#workers[@]} > 0 )) || { echo 'Mount historical workers at /historical-workers.' >&2; exit 2; }
  for old in "${workers[@]}"; do
    printf '1.0.0 10\n' > "$fixture/installed"
    echo 1.0.1 > "$fixture/candidate"
    echo ordered > "$fixture/scenario"
    rm -f "$state/last-install.json" "$state/last-installed.json" "$state/runs/$run.json"
    INVOCATION_ID=$run bash "$old" install
    grep -q '"outcome":"installed"' "$state/runs/$run.json"
    observed=$(runuser -u nobody -- bash "$app/package-update" paused)
    printf 'after historical worker %s: %s\n' "${old##*/}" "$observed"
    [[ $observed == clear ]] || fails=$((fails + 1))
  done
fi
[[ $fails == 0 ]]
