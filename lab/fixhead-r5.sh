#!/usr/bin/env bash
# The fix-head run for the fifth review round: fetch-published-rpms.sh reads only null or an array of strings from the
# bucket's JSON listing, and stops on any other answer.
#
#   fixhead-r5.sh <tree> <out>
#
# <tree> is a read-only export of the fold head; it is mounted read-only. <out> must be an existing empty directory;
# nothing is written anywhere else. The host needs only docker. One network and two containers are created under one
# unique name prefix and removed on exit.
#
# Each case runs the fetcher into a new output directory, against moto. <key> is rpm/<arch>/cotal-1.0.0-1.<arch>.rpm.
#   N1  a bucket that does not exist: exit 1, "Could not list <key> in the bucket.", no file left.
#   N2  an existing empty bucket: exit 0, "The bucket holds no <key>.", no file.
#   N3  the key present: exit 0, "Fetched the published <key>.", the file's sha256 equals the uploaded one.
#   N4  only <key>.asc: exit 0, "The bucket holds no <key>.", no file.
#   N5  only <key><tab>tail: exit 0, "The bucket holds no <key>.", no file. moto 5.2.7 refuses a key with a newline,
#       and a tab took the same false-present path in the text listing, which turned every tab into a newline.
#   N6  a package named cotal<tab>1.0.0-1.<arch>.rpm, held under exactly its key: exit 0, fetched, the same sha256.
#   N7  both <key> and <key><tab>x: exit 0, fetched, the sha256 of the object at <key>.
# Setup checks each premise: the JSON listing under the key returns the longer keys of N4, N5 and N7, and N6's key, with
# their tabs intact. A store that refuses or alters such a key stops the run as a setup failure. N1-N7 are the fourth
# round's cases, unchanged, with the real CLI, to show nothing regressed.
#
# The shape cases need answers the real CLI cannot be made to give. A stub aws is put first on PATH, inside the container
# only. It stands in for the CLI's output and nothing else: for s3api list-objects-v2 it prints the text of the file named
# by LAB_LISTING and exits 0, and for s3api get-object it copies the package to the given path and exits 0. The fetcher it
# drives is the shipped one; the stub does not restate the fetcher's rule.
#   S1 {}  S2 [null]  S3 [1]  S4 "x"  S5 [["<key>"]]  S6 true  S7 two values, [] []
#       each: exit 1, "Could not read the bucket's listing of <key>.", no file left.
#   C1 null: exit 0, "The bucket holds no <key>.", no file.
#   C2 []: exit 0, "The bucket holds no <key>.", no file.
#   C3 ["<key>"]: exit 0, "Fetched the published <key>.", the package's file with its sha256.
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

DEBIAN_IMAGE=debian:bookworm-20251229
MOTO_IMAGE=motoserver/moto:5.2.7

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
fetcher=$1/desktop/scripts/fetch-published-rpms.sh
[[ -f $fetcher ]] || setup_failed "$1 has no desktop/scripts/fetch-published-rpms.sh"
# Only the fifth-round head checks the shape: it requires an array of strings, and no longer iterates with .[]?.
grep -Fq -- '--output json' "$fetcher" && grep -Fq 'all(.[]; type == "string")' "$fetcher" && ! grep -Fq '.[]?' "$fetcher" \
  || setup_failed "$1 is not the fold head"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=fixheadr5-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() {
  docker rm -f "$prefix-fetch" "$prefix-s3" > /dev/null 2>&1 || :
  docker network rm "$prefix-net" > /dev/null 2>&1 || :
}
trap cleanup EXIT
docker network create "$prefix-net" > /dev/null || setup_failed 'could not create the docker network'
docker run -d --name "$prefix-s3" --network "$prefix-net" "$MOTO_IMAGE" > /dev/null || setup_failed 'could not start the S3 stand-in'

# Passed as an argument, not on stdin, so no command inside can read the rest of the script.
read -r -d '' fetch <<'FETCH' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
trap 'chown -R "$HOST_UID:$HOST_GID" /out || :' EXIT
step() { printf '\n== setup: %s\n' "$*"; }
fetcher=/tree/desktop/scripts/fetch-published-rpms.sh

step 'tools'
apt-get update -qq
apt-get install -y -qq --no-install-recommends awscli jq rpm ca-certificates > /dev/null
aws --version
jq --version

step 'the S3 stand-in'
export AWS_ACCESS_KEY_ID=lab AWS_SECRET_ACCESS_KEY=lab AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
mkdir -p ~/.aws
printf '[default]\ns3 =\n  addressing_style = path\n' > ~/.aws/config
export COTAL_LINUX_REPOSITORY_ENDPOINT=http://$S3_HOST:5000
s3() { aws --endpoint-url "$COTAL_LINUX_REPOSITORY_ENDPOINT" s3api "$@"; }
for try in $(seq 60); do s3 list-buckets > /dev/null 2>&1 && break; (( try < 60 )) || exit 1; sleep 1; done
listed() { s3 list-objects-v2 --bucket "$1" --prefix "$2" --query 'Contents[].Key' --output json; }

step 'the packages'
root=/lab
mkdir -m 755 $root
cat > $root/cotal.spec <<'SPEC'
Name: cotal
Version: 1.0.0
Release: 1
Summary: lab package
License: MIT
%description
A package for the fetch lab.
%install
mkdir -p %{buildroot}/usr/share/cotal-lab
echo 1.0.0 > %{buildroot}/usr/share/cotal-lab/version
%files
/usr/share/cotal-lab/version
SPEC
rpmbuild --quiet --define "_topdir $root/rpmbuild" --define "debug_package %{nil}" -bb $root/cotal.spec
package=$(find $root/rpmbuild/RPMS -name 'cotal-1.0.0-1.*.rpm')
arch=$(rpm -qp --queryformat '%{ARCH}' "$package")
key=rpm/$arch/${package##*/}
mkdir $root/tabbed
tabbed=$root/tabbed/cotal$'\t'1.0.0-1.$arch.rpm
cp "$package" "$tabbed"
tab_key=rpm/$arch/${tabbed##*/}
printf 'not the package\n' > $root/decoy

step 'the buckets'
if s3 head-bucket --bucket lab-missing > /dev/null 2>&1; then echo 'lab-missing exists' >&2; exit 1; fi
for bucket in lab-empty lab-present lab-prefix lab-tab-tail lab-tab lab-both; do s3 create-bucket --bucket $bucket > /dev/null; done
s3 put-object --bucket lab-present --key "$key" --body "$package" > /dev/null
s3 put-object --bucket lab-prefix --key "$key.asc" --body $root/decoy > /dev/null
s3 put-object --bucket lab-tab-tail --key "$key"$'\t'tail --body $root/decoy > /dev/null
s3 put-object --bucket lab-tab --key "$tab_key" --body "$tabbed" > /dev/null
s3 put-object --bucket lab-both --key "$key" --body "$package" > /dev/null
s3 put-object --bucket lab-both --key "$key"$'\t'x --body $root/decoy > /dev/null

step 'premises: each JSON listing under the key returns exactly the keys put there, tabs intact'
premise() { # premise <bucket> <listing prefix> <jq array of the expected keys, built from $a and $b>
  listed "$1" "$2" | jq -e --arg a "$key" --arg b "$tab_key" "sort == ($3 | sort)" > /dev/null \
    || { echo "premise failed for $1" >&2; listed "$1" "$2" >&2; exit 1; }
  echo "premise holds for $1"
}
premise lab-prefix "$key" '[$a + ".asc"]'
premise lab-tab-tail "$key" '[$a + "\t" + "tail"]'
premise lab-tab "$tab_key" '[$b]'
premise lab-both "$key" '[$a, $a + "\t" + "x"]'

# case_run <name> <bucket> <package>: the fetcher into a new directory. It keeps the output, the bare exit code, the files
# left, the sha256 of the package's file if one was written, and the name and uploaded sha256 a fetch would have to match.
case_run() {
  local code=0 name=${3##*/}
  printf '\n== case %s: bucket %s\n' "$1" "$2"
  COTAL_LINUX_REPOSITORY_BUCKET=$2 bash "$fetcher" "$root/$1" "$3" > "/out/$1.log" 2>&1 || code=$?
  cat "/out/$1.log"
  printf 'exit=%s\n' "$code"
  echo "$code" > "/out/$1.exit"
  { ls -A "$root/$1" 2> /dev/null || :; } > "/out/$1.files"
  if [[ -f $root/$1/$name ]]; then sha256sum < "$root/$1/$name" | cut -c1-64 > "/out/$1.sha"; else : > "/out/$1.sha"; fi
  printf '%s' "$name" > "/out/$1.name"
  sha256sum < "$3" | cut -c1-64 > "/out/$1.uploaded"
  printf '%s' "rpm/$arch/$name" > "/out/$1.key"
}
case_run N1 lab-missing "$package"
case_run N2 lab-empty "$package"
case_run N3 lab-present "$package"
case_run N4 lab-prefix "$package"
case_run N5 lab-tab-tail "$package"
case_run N6 lab-tab "$tabbed"
case_run N7 lab-both "$package"

step 'the stub aws, first on PATH in this container only'
mkdir $root/stub $root/listings
cat > $root/stub/aws <<'STUB'
#!/usr/bin/env bash
# Stands in for the AWS CLI's output only: prints the listing text the lab chose, or copies the package for get-object.
set -euo pipefail
args=("$@")
for (( i = 0; i < ${#args[@]}; i++ )); do
  case ${args[i]} in
    list-objects-v2) cat -- "$LAB_LISTING"; exit 0 ;;
    get-object) cp -- "$LAB_PACKAGE" "${args[${#args[@]} - 1]}"; exit 0 ;;
  esac
done
echo "stub aws: unexpected call: $*" >&2
exit 64
STUB
chmod 755 $root/stub/aws
[[ $(PATH=$root/stub:$PATH command -v aws) == "$root/stub/aws" ]]
# The listing texts, with <key> filled in by jq so a key needs no escaping by hand.
jq -cn --arg k "$key" '{}' > $root/listings/S1
jq -cn --arg k "$key" '[null]' > $root/listings/S2
jq -cn --arg k "$key" '[1]' > $root/listings/S3
jq -cn --arg k "$key" '"x"' > $root/listings/S4
jq -cn --arg k "$key" '[[$k]]' > $root/listings/S5
jq -cn --arg k "$key" 'true' > $root/listings/S6
printf '[] []\n' > $root/listings/S7
printf 'null\n' > $root/listings/C1
jq -cn --arg k "$key" '[]' > $root/listings/C2
jq -cn --arg k "$key" '[$k]' > $root/listings/C3

# stub_run <name>: the shipped fetcher with the stub first on PATH, into a new directory, recorded as case_run records.
stub_run() {
  local code=0 name=${package##*/}
  printf '\n== case %s: listing %s\n' "$1" "$(tr '\n' ' ' < "$root/listings/$1")"
  PATH=$root/stub:$PATH LAB_LISTING=$root/listings/$1 LAB_PACKAGE=$package COTAL_LINUX_REPOSITORY_BUCKET=lab-stub \
    bash "$fetcher" "$root/$1" "$package" > "/out/$1.log" 2>&1 || code=$?
  cat "/out/$1.log"
  printf 'exit=%s\n' "$code"
  echo "$code" > "/out/$1.exit"
  { ls -A "$root/$1" 2> /dev/null || :; } > "/out/$1.files"
  if [[ -f $root/$1/$name ]]; then sha256sum < "$root/$1/$name" | cut -c1-64 > "/out/$1.sha"; else : > "/out/$1.sha"; fi
  printf '%s' "$name" > "/out/$1.name"
  sha256sum < "$package" | cut -c1-64 > "/out/$1.uploaded"
  printf '%s' "$key" > "/out/$1.key"
}
for case in S1 S2 S3 S4 S5 S6 S7 C1 C2 C3; do stub_run $case; done
FETCH

status=0
docker run --name "$prefix-fetch" --network "$prefix-net" -v "$tree:/tree:ro" -v "$out:/out" \
  -e S3_HOST="$prefix-s3" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$DEBIAN_IMAGE" bash -c "$fetch" > "$out/fetch.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/C3.exit ]] || setup_failed "the fetch lab stopped with exit $status; see $out/fetch.log"

# verdict <case> <expected exit> <absent|fetched|unreadable>: an absent or unreadable case must leave no file; a fetched one
# exactly the package's file, holding the uploaded bytes. Names with a tab are shown with \t.
verdict() {
  local code key name files sha uploaded want line ok=yes
  code=$(cat "$out/$1.exit") key=$(cat "$out/$1.key") name=$(cat "$out/$1.name")
  files=$(cat "$out/$1.files") sha=$(cat "$out/$1.sha") uploaded=$(cat "$out/$1.uploaded")
  case $3 in
    absent) want="The bucket holds no $key." ;;
    fetched) want="Fetched the published $key." ;;
    unreadable) want="Could not read the bucket's listing of $key." ;;
  esac
  [[ $2 == 1 && $3 == absent ]] && want="Could not list $key in the bucket."
  line=$(grep -F -m 1 -- "$want" "$out/$1.log" || grep -v '^$' "$out/$1.log" | tail -n 1 || :)
  [[ $code == "$2" && $line == "$want" ]] || ok=no
  case $3 in
    absent | unreadable) [[ -z $files && -z $sha ]] || ok=no ;;
    fetched) [[ $files == "$name" && $sha == "$uploaded" ]] || ok=no ;;
  esac
  printf '%s expected: exit=%s line="%s" files=%s | observed: exit=%s line="%s" files="%s" sha="%s" uploaded="%s" -> %s\n' \
    "$1" "$2" "${want//$'\t'/\\t}" "$([[ $3 == fetched ]] && printf '"%s" with the uploaded sha256' "${name//$'\t'/\\t}" || echo none)" \
    "$code" "${line//$'\t'/\\t}" "$(printf '%s' "${files//$'\t'/\\t}" | paste -sd' ')" "$sha" "$uploaded" "$ok" >> "$out/cases.txt"
  echo $ok
}
n1=$(verdict N1 1 absent)
n2=$(verdict N2 0 absent)
n3=$(verdict N3 0 fetched)
n4=$(verdict N4 0 absent)
n5=$(verdict N5 0 absent)
n6=$(verdict N6 0 fetched)
n7=$(verdict N7 0 fetched)
printf 'fetch N1=%s N2=%s N3=%s N4=%s N5=%s N6=%s N7=%s\n' "$n1" "$n2" "$n3" "$n4" "$n5" "$n6" "$n7" > "$out/tally.txt"
shapes=() controls=()
for case in S1 S2 S3 S4 S5 S6 S7; do shapes+=("$case=$(verdict $case 1 unreadable)"); done
controls+=("C1=$(verdict C1 0 absent)" "C2=$(verdict C2 0 absent)" "C3=$(verdict C3 0 fetched)")
printf 'shapes %s\ncontrols %s\n' "${shapes[*]}" "${controls[*]}" >> "$out/tally.txt"

cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum fetch.log N?.log S?.log C?.log cases.txt tally.txt)
