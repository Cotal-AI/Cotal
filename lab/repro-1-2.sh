#!/usr/bin/env bash
# Reproduces two recovery gaps of the Linux package repository scripts, each beside a control, in disposable containers.
#
#   repro-1-2.sh <tree> <out>
#
# <tree> is a read-only export of the commit under test; it is mounted read-only. <out> must be an existing empty directory;
# nothing is written anywhere else. The host needs only docker. One network and two containers are created under one unique
# name prefix and removed on exit.
#
#   C1  a published repository with a valid Release: refresh check exits 0.
#   R1  the same repository with its Release expired: refresh check exits 1, "The published Release has expired. ...".
#   C2  a publish stopped after checkpoint a, then the same staged repository published again: exits 0, replaces nothing.
#   R2  a publish stopped after checkpoint a, then the packages rebuilt and published: exits 1, "... other bytes at ...".
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

DEBIAN_IMAGE=debian:bookworm-20251229
MOTO_IMAGE=motoserver/moto:5.2.7
# The scripts of main b03dc272af70b7c3ecd11cd03e398236d4b665ac.
EXPECTED_SHA256="31afeecbed107e938b9c02ce66385a98bbd9aeb078342106451689bad7ac561c  build-linux-repository.sh
1d3ba2231a8ddf492a46bdcae0a1f31bae838e86cf2e782348d488a83ddcbf65  publish-linux-repository.sh
05917f6451e2ae9310ddb947bc23f72a1c16108883011a0f875f2609115c0091  refresh-linux-repository.sh"

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
[[ -d $1/desktop/scripts ]] || setup_failed "$1 has no desktop/scripts"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)
[[ $(cd "$tree/desktop/scripts" && sha256sum build-linux-repository.sh publish-linux-repository.sh refresh-linux-repository.sh) \
  == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold the scripts of b03dc272af'

prefix=repro9355-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() {
  docker rm -f "$prefix-lab" "$prefix-s3" > /dev/null 2>&1 || :
  docker network rm "$prefix-net" > /dev/null 2>&1 || :
}
trap cleanup EXIT
docker network create "$prefix-net" > /dev/null || setup_failed 'could not create the docker network'
docker run -d --name "$prefix-s3" --network "$prefix-net" "$MOTO_IMAGE" > /dev/null || setup_failed 'could not start the S3 stand-in'

# Passed as an argument, not on stdin, so no command inside can read the rest of the script.
read -r -d '' lab <<'LAB' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
trap 'chown -R "$HOST_UID:$HOST_GID" /out' EXIT
step() { printf '\n== setup: %s\n' "$*"; }

step 'tools'
apt-get update -qq
apt-get install -y -qq --no-install-recommends awscli gnupg gpgv rpm createrepo-c apt-utils dpkg-dev zstd xz-utils bzip2 ca-certificates > /dev/null

step 'the S3 stand-in'
export AWS_ACCESS_KEY_ID=lab AWS_SECRET_ACCESS_KEY=lab AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
mkdir -p ~/.aws
printf '[default]\ns3 =\n  addressing_style = path\n' > ~/.aws/config
export COTAL_LINUX_REPOSITORY_ENDPOINT=http://$S3_HOST:5000
s3() { aws --endpoint-url "$COTAL_LINUX_REPOSITORY_ENDPOINT" s3api "$@"; }
for try in $(seq 60); do s3 list-buckets > /dev/null 2>&1 && break; (( try < 60 )) || exit 1; sleep 1; done

step 'the signing key'
root=/lab
mkdir -m 755 $root
export GNUPGHOME=$root/gnupg
mkdir -m 700 "$GNUPGHOME"
gpg --batch --passphrase '' --quick-generate-key 'Cotal Repository Lab <lab@example.invalid>' rsa2048 sign 1d
export COTAL_LINUX_REPO_SIGNING_FINGERPRINT
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !n++ { print $10 }')
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > $root/pinned.asc
sign_as() { gpg --batch --local-user "${COTAL_LINUX_REPO_SIGNING_FINGERPRINT}!" "$@"; }

step 'the released packages, cotal 1.0.0'
mkdir -p $root/deb/DEBIAN $root/deb/usr/share/cotal-lab
echo 1.0.0 > $root/deb/usr/share/cotal-lab/version
printf 'Package: cotal\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: Lab <lab@example.invalid>\nDescription: lab package\n' \
  > $root/deb/DEBIAN/control
dpkg-deb --root-owner-group -b $root/deb $root/cotal_1.0.0_amd64.deb
cat > $root/cotal.spec <<'SPEC'
Name: cotal
Version: 1.0.0
Release: 1
Summary: lab package
License: MIT
%description
A package for the repository recovery lab.
%install
mkdir -p %{buildroot}/usr/share/cotal-lab
echo 1.0.0 > %{buildroot}/usr/share/cotal-lab/version
%files
/usr/share/cotal-lab/version
SPEC
rpmbuild --quiet --define "_topdir $root/rpmbuild" --define "debug_package %{nil}" -bb $root/cotal.spec
deb=$root/cotal_1.0.0_amd64.deb
rpm=$(find $root/rpmbuild/RPMS -name 'cotal-1.0.0-1.*.rpm')
[[ -f $rpm ]]

# case_run <name> <command...>: runs one case command, keeping its output and exit code; never fails the lab.
case_run() {
  local name=$1; shift
  printf '\n== case %s: %s\n' "$name" "$*"
  local code=0
  "$@" > "/out/$name.log" 2>&1 || code=$?
  cat "/out/$name.log"
  printf 'exit=%s\n' "$code"
  echo "$code" > "$root/$name.exit"
}
# The case's line holding the expected sentence, or its last line when none does.
sentence() { grep -F -m 1 -- "$2" "/out/$1.log" || grep -v '^$' "/out/$1.log" | tail -n 1 || :; }
# Every object in a bucket: key, ETag and LastModified, to show what a run wrote over.
objects() { s3 list-objects-v2 --bucket "$1" --query 'Contents[].[Key,ETag,LastModified]' --output text | sort; }

step 'C1 and R1: build and publish a repository to bucket refresh'
export COTAL_LINUX_REPOSITORY_BUCKET=refresh
s3 create-bucket --bucket refresh > /dev/null
bash /tree/desktop/scripts/build-linux-repository.sh $root/r1 "$deb" "$rpm"
bash /tree/desktop/scripts/publish-linux-repository.sh $root/r1 $root/pinned.asc
mkdir $root/w-c1 $root/w-r1
COTAL_LINUX_RELEASE_TAG=v1.0.0 case_run C1 bash /tree/desktop/scripts/refresh-linux-repository.sh check $root/w-c1 $root/pinned.asc "$deb" "$rpm"

step 'R1: the same Release, dated 16 days ago and valid until 2 days ago, re-signed with the pinned key'
mkdir $root/expired
awk -v date="$(date -u -R -d '-16 days')" -v until="$(date -u -R -d '-2 days')" \
  '/^Date: / { print "Date: " date; next } /^Valid-Until: / { print "Valid-Until: " until; next } { print }' \
  $root/r1/apt/dists/stable/Release > $root/expired/Release
diff $root/r1/apt/dists/stable/Release $root/expired/Release || :
sign_as --output $root/expired/InRelease --clearsign $root/expired/Release
sign_as --armor --output $root/expired/Release.gpg --detach-sign $root/expired/Release
for name in Release Release.gpg InRelease; do
  s3 put-object --bucket refresh --key "apt/dists/stable/$name" --body "$root/expired/$name" --cache-control no-cache > /dev/null
done
COTAL_LINUX_RELEASE_TAG=v1.0.0 case_run R1 bash /tree/desktop/scripts/refresh-linux-repository.sh check $root/w-r1 $root/pinned.asc "$deb" "$rpm"

step 'C2 and R2: one staged repository, published to buckets lab-c2 and lab-r2 and stopped after checkpoint a'
bash /tree/desktop/scripts/build-linux-repository.sh $root/p1 "$deb" "$rpm"
for bucket in lab-c2 lab-r2; do
  s3 create-bucket --bucket $bucket > /dev/null
  COTAL_LINUX_REPOSITORY_BUCKET=$bucket COTAL_LINUX_REPOSITORY_STOP_AFTER=a \
    bash /tree/desktop/scripts/publish-linux-repository.sh $root/p1 $root/pinned.asc | tee $root/stop-$bucket.txt
  [[ $(cat $root/stop-$bucket.txt) == 'Stopped after a.' ]]
done
objects lab-c2 | tee $root/c2-before.txt
[[ -s $root/c2-before.txt ]]
sleep 2

step 'C2: the same staged repository published again to lab-c2'
COTAL_LINUX_REPOSITORY_BUCKET=lab-c2 case_run C2 bash /tree/desktop/scripts/publish-linux-repository.sh $root/p1 $root/pinned.asc
objects lab-c2 > $root/c2-after.txt
# Replaced nothing: every object checkpoint a wrote is still there with its ETag and LastModified.
if comm -23 $root/c2-before.txt $root/c2-after.txt | grep -q .; then echo kept=no > $root/C2.kept; else echo kept=yes > $root/C2.kept; fi
echo "C2 objects written by checkpoint a, unchanged after the second publish: $(cat $root/C2.kept)"

step 'R2: the same packages built again, which re-signs the rpm, then published to lab-r2'
bash /tree/desktop/scripts/build-linux-repository.sh $root/p2 "$deb" "$rpm"
query='%{SHA256HEADER} %{PAYLOADDIGEST}'
for file in $root/p1/rpm/*/*.rpm $root/p2/rpm/*/*.rpm; do
  printf '%s sha256=%s header/payload=%s\n' "${file#$root/}" "$(sha256sum < "$file" | cut -c1-64)" \
    "$(rpm -qp --nosignature --queryformat "$query" "$file")"
done
COTAL_LINUX_REPOSITORY_BUCKET=lab-r2 case_run R2 bash /tree/desktop/scripts/publish-linux-repository.sh $root/p2 $root/pinned.asc

step 'results'
verdict() { # verdict <case> <expected exit> <expected sentence pattern> <yes> <no>
  local code got
  code=$(cat "$root/$1.exit") got=$(sentence "$1" "$3" | sed 's/^::error:://')
  printf '%s expected: exit=%s sentence~"%s" | observed: exit=%s sentence="%s"\n' "$1" "$2" "$3" "$code" "$got" >> /out/cases.txt
  if [[ $code == "$2" && $got == *"$3"* ]]; then echo "$4"; else echo "$5"; fi
}
c1=$(verdict C1 0 'The published repository is the released one; its APT metadata is valid for' pass fail)
r1=$(verdict R1 1 'The published Release has expired. Nothing was re-signed; an operator must check the repository.' yes no)
c2=$(verdict C2 0 'Published 2 packages and' pass fail)
[[ $(cat $root/C2.kept) == kept=yes ]] || c2=fail
echo "C2 objects written by checkpoint a, unchanged after the second publish: $(cat $root/C2.kept)" >> /out/cases.txt
arch=$(rpm -qp --queryformat '%{ARCH}' "$rpm")
r2=$(verdict R2 1 "The bucket already holds other bytes at rpm/$arch/${rpm##*/}. Nothing was replaced." yes no)
echo "reproduced R1=$r1 R2=$r2 controls C1=$c1 C2=$c2" > /out/tally.txt
LAB
status=0
docker run --name "$prefix-lab" --network "$prefix-net" \
  -v "$tree:/tree:ro" -v "$out:/out" \
  -e S3_HOST="$prefix-s3" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$DEBIAN_IMAGE" bash -c "$lab" > "$out/lab.log" 2>&1 < /dev/null || status=$?

(( status == 0 )) && [[ -f $out/tally.txt ]] || setup_failed "the lab stopped with exit $status; see $out/lab.log"
cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum lab.log C1.log R1.log C2.log R2.log cases.txt tally.txt)
