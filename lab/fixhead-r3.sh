#!/usr/bin/env bash
# The fix-head run for the third review round: fetch-published-rpms.sh decides absence from the bucket listing.
#
#   fixhead-r3.sh <tree> <out>
#
# <tree> is a read-only export of the fold head; it is mounted read-only. <out> must be an existing empty directory;
# nothing is written anywhere else. The host needs only docker. One network and two containers are created under one
# unique name prefix and removed on exit.
#
# Each case runs the fetcher into a new output directory, against moto:
#   N1  a bucket that does not exist: exit 1 on the listing, "Could not list <key> in the bucket.", no file left.
#   N2  an existing empty bucket: exit 0, "The bucket holds no <key>.", no file.
#   N3  the key present: exit 0, "Fetched the published <key>.", one file whose sha256 equals the uploaded one.
#   N4  the bucket holds only <key>.asc, which has <key> as a prefix: exit 0, "The bucket holds no <key>.", no file.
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
# Only the corrected head lists the bucket and matches the key with no tr pipe, which pipefail could turn into an absence.
grep -Fq 'list-objects-v2' "$fetcher" && ! grep -Fq "tr '\\t'" "$fetcher" || setup_failed "$1 is not the fold head"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=fixheadr3-$(date -u +%Y%m%d%H%M%S)-$$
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
apt-get install -y -qq --no-install-recommends awscli rpm ca-certificates > /dev/null
aws --version

step 'the S3 stand-in'
export AWS_ACCESS_KEY_ID=lab AWS_SECRET_ACCESS_KEY=lab AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
mkdir -p ~/.aws
printf '[default]\ns3 =\n  addressing_style = path\n' > ~/.aws/config
export COTAL_LINUX_REPOSITORY_ENDPOINT=http://$S3_HOST:5000
s3() { aws --endpoint-url "$COTAL_LINUX_REPOSITORY_ENDPOINT" s3api "$@"; }
for try in $(seq 60); do s3 list-buckets > /dev/null 2>&1 && break; (( try < 60 )) || exit 1; sleep 1; done

step 'a package, and the buckets'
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
name=${package##*/} key=rpm/$(rpm -qp --queryformat '%{ARCH}' "$package")/${package##*/}
if s3 head-bucket --bucket lab-missing > /dev/null 2>&1; then echo 'lab-missing exists' >&2; exit 1; fi
s3 create-bucket --bucket lab-empty > /dev/null
s3 create-bucket --bucket lab-present > /dev/null
s3 put-object --bucket lab-present --key "$key" --body "$package" > /dev/null
s3 create-bucket --bucket lab-prefix > /dev/null
printf 'a signature, not the package\n' > $root/prefix-only
s3 put-object --bucket lab-prefix --key "$key.asc" --body $root/prefix-only > /dev/null
# Premise of N4: a listing under the key's prefix does return the longer key, so only the exact match keeps it out.
[[ $(s3 list-objects-v2 --bucket lab-prefix --prefix "$key" --query 'Contents[].Key' --output text) == "$key.asc" ]]
echo "$name" > /out/name.txt
echo "$key" > /out/key.txt
sha256sum < "$package" | cut -c1-64 > /out/uploaded.txt

# case_run <name> <bucket>: the fetcher into a new directory, keeping its output, its bare exit code and what it left.
case_run() {
  local code=0
  printf '\n== case %s: bucket %s\n' "$1" "$2"
  COTAL_LINUX_REPOSITORY_BUCKET=$2 bash "$fetcher" "$root/$1" "$package" > "/out/$1.log" 2>&1 || code=$?
  cat "/out/$1.log"
  printf 'exit=%s\n' "$code"
  echo "$code" > "/out/$1.exit"
  { ls -A "$root/$1" 2> /dev/null || :; } | tee "/out/$1.files"
  if [[ -f $root/$1/$name ]]; then sha256sum < "$root/$1/$name" | cut -c1-64 > "/out/$1.sha"; else : > "/out/$1.sha"; fi
}
case_run N1 lab-missing
case_run N2 lab-empty
case_run N3 lab-present
case_run N4 lab-prefix
FETCH

status=0
docker run --name "$prefix-fetch" --network "$prefix-net" -v "$tree:/tree:ro" -v "$out:/out" \
  -e S3_HOST="$prefix-s3" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$DEBIAN_IMAGE" bash -c "$fetch" > "$out/fetch.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/N4.exit ]] || setup_failed "the fetch lab stopped with exit $status; see $out/fetch.log"

name=$(cat "$out/name.txt") key=$(cat "$out/key.txt") uploaded=$(cat "$out/uploaded.txt")
verdict() { # verdict <case> <expected exit> <expected line> <expected files> <expected sha or empty>
  local code line files sha ok=yes
  code=$(cat "$out/$1.exit") files=$(paste -sd' ' "$out/$1.files") sha=$(cat "$out/$1.sha")
  line=$(grep -F -m 1 -- "$3" "$out/$1.log" || grep -v '^$' "$out/$1.log" | tail -n 1 || :)
  [[ $code == "$2" && $line == *"$3"* && $files == "$4" && $sha == "$5" ]] || ok=no
  printf '%s expected: exit=%s line~"%s" files="%s" sha="%s" | observed: exit=%s line="%s" files="%s" sha="%s" -> %s\n' \
    "$1" "$2" "$3" "$4" "$5" "$code" "$line" "$files" "$sha" "$ok" >> "$out/cases.txt"
  echo $ok
}
n1=$(verdict N1 1 "Could not list $key in the bucket." '' '')
n2=$(verdict N2 0 "The bucket holds no $key." '' '')
n3=$(verdict N3 0 "Fetched the published $key." "$name" "$uploaded")
n4=$(verdict N4 0 "The bucket holds no $key." '' '')
printf 'fetch N1=%s N2=%s N3=%s N4=%s\n' "$n1" "$n2" "$n3" "$n4" > "$out/tally.txt"

cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum fetch.log N1.log N2.log N3.log N4.log cases.txt tally.txt)
