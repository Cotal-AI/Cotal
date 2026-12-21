#!/usr/bin/env bash
# The real-APT control for the package worker's pin reading (AGTEC-9355 item 5). On real APT, with a real dpkg install and a
# signed local repository, the worker's own APT reads are run under each pin case, and APT's exact words are recorded so the
# worker suite's stand-in can answer with them.
#
#   control-apt-pin.sh <tree> <out>
#
# <tree> is a read-only export of main a8b87b0d34; it is mounted read-only. <out> must be an existing empty directory; nothing
# is written anywhere else. The host needs only docker. One container per image is created under a unique name prefix and
# removed on exit. Each container installs its tools from the network during setup, then is disconnected from every network
# before any case runs, so the cases read only the file:// repository.
#
# The repository is built by the shipped desktop/scripts/build-linux-repository.sh with a throwaway key, holding cotal 0.206.0
# and 0.207.0 (amd64). Its source is in the form prepare-linux-repository.mjs writes: Types, URIs, Suites stable, Components main,
# Signed-By the key file. cotal 0.206.0 is installed for real with dpkg.
#
# What is driven is the shipped worker's own code: apt_candidate, apt_policy_candidate, apt_proxy_options, run, installed_version,
# version and newer are cut from package-update by name and sourced, and so is the held decision's block, cut from
# `if [[ $kind == deb && $policy_candidate != "$target" ]]; then` to its `fi`. Stubbed, none of them an APT call: fail and record
# (write a word to the case's log), app (the folder holding the lab's cotal.sources), kind=deb.
#   P0  no preferences.
#   P1  a pin keeping cotal at 0.206.0: Package: cotal, Pin: version 0.206.0, Pin-Priority: 1001.
#   P2  a pin for another package only: Package: libother, Pin: version 1.0, Pin-Priority: 1001.
# Per case and image it records APT's `policy cotal` under the pins and with preferences off, both as the worker runs them,
# the two values the worker derives (policy_candidate and newest), and the decision: held, or newer when it goes on.
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

IMAGES=(debian:12 ubuntu:noble-20261214)
# package-update at main a8b87b0d34892a230ef2e0b418fefd8e9b702ce4.
EXPECTED_SHA256=161f838d938f173adfc412dafc29701ceb71f727d9dd13d06faf391928cf5d25

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
worker=$1/desktop/src-tauri/installers/linux-update/package-update
[[ -f $worker && -f $1/desktop/scripts/build-linux-repository.sh ]] || setup_failed "$1 is not a tree with the worker and the repository builder"
[[ $(sha256sum < "$worker" | cut -c1-64) == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold package-update of a8b87b0d34'
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=aptpin-$(date -u +%Y%m%d%H%M%S)-$$
boxes=()
cleanup() { local b; for b in "${boxes[@]}"; do docker rm -f "$b" > /dev/null 2>&1 || :; done; }
trap cleanup EXIT

read -r -d '' setup <<'SETUP' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends gnupg apt-utils dpkg-dev > /dev/null
apt-get --version | head -n 1
root=/lab
mkdir -m 755 $root
export GNUPGHOME=$root/gnupg COTAL_LINUX_REPO_SIGNING_FINGERPRINT
mkdir -m 700 "$GNUPGHOME"
gpg --batch --passphrase '' --quick-generate-key 'Cotal APT Lab <lab@example.invalid>' rsa2048 sign 1d 2> /dev/null
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !n++ { print $10 }')
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > $root/cotal-archive.asc
for v in 0.206.0 0.207.0; do
  mkdir -p $root/pkg-$v/DEBIAN $root/pkg-$v/usr/share/cotal-lab
  echo $v > $root/pkg-$v/usr/share/cotal-lab/version
  printf 'Package: cotal\nVersion: %s\nArchitecture: amd64\nMaintainer: Lab <lab@example.invalid>\nDescription: lab package\n' "$v" > $root/pkg-$v/DEBIAN/control
  dpkg-deb --root-owner-group -b $root/pkg-$v $root/cotal_${v}_amd64.deb > /dev/null
done
bash /tree/desktop/scripts/build-linux-repository.sh $root/repo $root/cotal_0.206.0_amd64.deb $root/cotal_0.207.0_amd64.deb
chmod -R a+rX $root/repo $root/cotal-archive.asc
mkdir -m 755 $root/app
printf 'Types: deb\nURIs: file://%s/repo/apt\nSuites: stable\nComponents: main\nSigned-By: %s/cotal-archive.asc\n' "$root" "$root" > $root/app/cotal.sources
dpkg -i $root/cotal_0.206.0_amd64.deb > /dev/null
[[ $(dpkg-query -W -f='${Version}' cotal) == 0.206.0 ]]
[[ ! -e /etc/apt/preferences && -z $(ls -A /etc/apt/preferences.d) ]]

# The worker's code, cut from package-update by name. A one-line function is its own line; any other runs from "name() {" to
# the first "}" at column 0.
shipped=/tree/desktop/src-tauri/installers/linux-update/package-update
cut_function() {
  awk -v name="$1" '
    !on && index($0, name "() {") == 1 { if ($0 ~ /\}$/) { print; exit } on = 1 }
    on { print } on && /^\}$/ { exit }' "$shipped"
}
for name in apt_candidate apt_policy_candidate apt_proxy_options run installed_version version newer; do
  cut_function $name > $root/fn-$name.sh
  [[ -s $root/fn-$name.sh ]]
done
[[ $(wc -l < $root/fn-version.sh) == 1 && $(wc -l < $root/fn-newer.sh) == 1 ]]
for name in apt_candidate apt_policy_candidate apt_proxy_options run installed_version; do [[ $(tail -n 1 $root/fn-$name.sh) == '}' ]]; done
awk '$0 == "if [[ $kind == deb && $policy_candidate != \"$target\" ]]; then" { on = 1 } on { print } on && /^fi$/ { exit }' "$shipped" > $root/decision.sh
[[ $(wc -l < $root/decision.sh) == 4 ]]
cat $root/decision.sh
touch /lab/ready
SETUP

read -r -d '' cases <<'CASES' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
root=/lab
pin() { # pin <case>: the preferences file for the case, or none
  rm -f /etc/apt/preferences.d/cotal-lab
  case $1 in
    P1) printf 'Package: cotal\nPin: version 0.206.0\nPin-Priority: 1001\n' > /etc/apt/preferences.d/cotal-lab ;;
    P2) printf 'Package: libother\nPin: version 1.0\nPin-Priority: 1001\n' > /etc/apt/preferences.d/cotal-lab ;;
  esac
}
for case in P0 P1 P2; do
  pin $case
  d=/out/$IMAGE_LABEL.$case
  (
    set -euo pipefail
    work=$(mktemp -d)
    chmod 755 "$work"
    cd "$work"
    app=$root/app kind=deb
    fail() { echo "fail $1" >> "$d.worker"; exit 1; }
    record() { echo "record $*" >> "$d.worker"; }
    for name in apt_candidate apt_policy_candidate apt_proxy_options run installed_version version newer; do source $root/fn-$name.sh; done
    apt_candidate
    cp "$work/output" "$d.policy-preferences-off"
    timeout -k 15 60 env -u LANGUAGE -u LANG LC_ALL=C apt-cache "${apt_opts[@]}" policy cotal > "$d.policy-under-pins" 2>&1
    printf 'policy_candidate=%s newest=%s from=%s\n' "$policy_candidate" "$newest" "$from" > "$d.values"
    # The worker's decision block: it records held and exits 0; a run that goes on past it is newer.
    decision=newer
    if ( source $root/decision.sh; exit 3 ); then decision=held; fi
    echo "$decision" > "$d.decision"
    rm -rf -- "$work"
  ) || echo "fail" > "$d.decision"
  cat "$d.values" "$d.decision" "$d.policy-under-pins" 2> /dev/null || :
done
rm -f /etc/apt/preferences.d/cotal-lab
touch /out/$IMAGE_LABEL.done
CASES

for image in "${IMAGES[@]}"; do
  label=${image%%:*}
  box=$prefix-$label
  docker run -d --name "$box" -v "$tree:/tree:ro" -v "$out:/out" "$image" sleep infinity > /dev/null \
    || setup_failed "could not start $image"
  boxes+=("$box")
  docker exec "$box" bash -c "$setup" > "$out/$label.setup.log" 2>&1 && docker exec "$box" test -f /lab/ready \
    || setup_failed "the $image setup stopped; see $out/$label.setup.log"
  for network in $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$box"); do
    docker network disconnect "$network" "$box" || setup_failed "could not disconnect $image from $network"
  done
  [[ -z $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$box") ]] || setup_failed "$image is still on a network"
  docker exec -e IMAGE_LABEL="$label" "$box" bash -c "$cases" > "$out/$label.cases.log" 2>&1 \
    && [[ -f $out/$label.done ]] || setup_failed "the $image cases stopped; see $out/$label.cases.log"
  docker exec "$box" chown -R "$(id -u):$(id -g)" /out > /dev/null 2>&1 || :
done

: > "$out/cases.txt"
for label in debian ubuntu; do
  for case in P0 P1 P2; do
    d=$out/$label.$case
    printf '%s %s %s decision=%s | under pins: %s | preferences off: %s\n' "$label" "$case" "$(cat "$d.values" 2> /dev/null || echo 'no values')" \
      "$(cat "$d.decision")" "$(grep -m 1 '^ *Candidate:' "$d.policy-under-pins" | sed 's/^ *//')" \
      "$(grep -m 1 '^ *Candidate:' "$d.policy-preferences-off" 2> /dev/null | sed 's/^ *//')" >> "$out/cases.txt"
  done
done
verdict() { # verdict <label> <case> <policy_candidate> <decision>
  [[ $(cat "$out/$1.$2.values" 2> /dev/null) == "policy_candidate=$3 newest=0.207.0 from=0.206.0" && $(cat "$out/$1.$2.decision") == "$4" ]] && echo yes || echo no
}
{
  for label in debian ubuntu; do
    printf '%s P0=%s P1=%s P2=%s\n' "$label" "$(verdict $label P0 0.207.0 newer)" "$(verdict $label P1 0.206.0 held)" "$(verdict $label P2 0.207.0 newer)"
  done
} > "$out/tally.txt"
cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum ./*.policy-under-pins ./*.policy-preferences-off cases.txt tally.txt)
