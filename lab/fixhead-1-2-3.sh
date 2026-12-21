#!/usr/bin/env bash
# The fix-head run for the Linux repository's recovery fixes, in disposable containers.
#
#   fixhead-1-2-3.sh <tree> <out>
#
# <tree> is a read-only export of the fix head; it is mounted read-only. <out> must be an existing empty directory; nothing
# is written anywhere else. The host needs only docker. One network and five containers are created under one unique name
# prefix and removed on exit.
#
# Item 1, the refresh check against a published repository:
#   C1  a valid Release, no input: exits 0, "...valid for".
#   R1  the Release expired, no input: exits 1, the expired sentence, as on main.
#   F1  the Release expired, COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=true: exits 0 with refresh=true, then extend exits 0 and
#       a check with no input passes on the re-signed Release.
#   G1  the Release expired and the input set, but the bucket serves another .deb: exits 1, not re-signed.
#   G1b the input set to another value: exits 1.
# Item 2, a publication stopped after checkpoint a, with the job's fetch step before every rebuild:
#   C2  the same staged repository published again: exits 0, replaces nothing.
#   F2  the packages rebuilt and published: exits 0, and the .rpm in the bucket keeps the bytes checkpoint a wrote.
#   G2  a published .rpm with other contents: the build exits 1, "Nothing was built.", and builds nothing.
#   G2b a published .rpm signed by another key: the build exits 1, "Nothing was built.", and builds nothing.
#   C2b an empty bucket: the fetch finds nothing and the build is unchanged in kind (no "Kept" line).
# Items 2 and 3, the repository checks CI runs: check-linux-repository.sh apt in debian:12 and rpm in fedora:44 (RPM 6), each
# with its PASS lines counted. Item 2's keep cells run once more on ubuntu:24.04, the publish runner's RPM 4.18.
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

DEBIAN_IMAGE=debian:bookworm-20251229
FEDORA_IMAGE=fedora:44
MOTO_IMAGE=motoserver/moto:5.2.7

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
[[ -f $1/desktop/scripts/fetch-published-rpms.sh ]] || setup_failed "$1 is not a fix-head tree"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=fixhead9355-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() {
  docker rm -f "$prefix-lab" "$prefix-s3" "$prefix-apt" "$prefix-rpm" "$prefix-ubuntu" > /dev/null 2>&1 || :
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
scripts=/tree/desktop/scripts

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

step 'the signing key and another key'
root=/lab
mkdir -m 755 $root
make_key() {
  mkdir -m 700 "$1"
  gpg --homedir "$1" --batch --passphrase '' --quick-generate-key "$2" rsa2048 sign 1d
  gpg --homedir "$1" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !n++ { print $10 }'
}
export GNUPGHOME=$root/gnupg COTAL_LINUX_REPO_SIGNING_FINGERPRINT
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(make_key "$GNUPGHOME" 'Cotal Repository Lab <lab@example.invalid>')
other_key=$(make_key $root/other-gnupg 'Other Lab Key <other@example.invalid>')
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > $root/pinned.asc
sign_as() { gpg --batch --local-user "${COTAL_LINUX_REPO_SIGNING_FINGERPRINT}!" "$@"; }

step 'the released packages, cotal 1.0.0, and another rpm of the same name'
fixture_deb() { # <dir> <description>
  mkdir -p "$1/DEBIAN" "$1/usr/share/cotal-lab"
  echo 1.0.0 > "$1/usr/share/cotal-lab/version"
  printf 'Package: cotal\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: Lab <lab@example.invalid>\nDescription: %s\n' "$2" > "$1/DEBIAN/control"
  dpkg-deb --root-owner-group -b "$1" "$1.deb"
}
fixture_deb $root/deb 'lab package'
fixture_deb $root/deb-other 'another lab package'
fixture_rpm() { # <topdir> <file content>
  cat > "$1.spec" <<SPEC
Name: cotal
Version: 1.0.0
Release: 1
Summary: lab package
License: MIT
%description
A package for the repository recovery lab.
%install
mkdir -p %{buildroot}/usr/share/cotal-lab
echo $2 > %{buildroot}/usr/share/cotal-lab/version
%files
/usr/share/cotal-lab/version
SPEC
  rpmbuild --quiet --define "_topdir $1" --define "debug_package %{nil}" -bb "$1.spec"
}
fixture_rpm $root/rpmbuild 1.0.0
fixture_rpm $root/rpmbuild-other other
deb=$root/deb.deb
rpm=$(find $root/rpmbuild/RPMS -name 'cotal-1.0.0-1.*.rpm')
other_rpm=$(find $root/rpmbuild-other/RPMS -name 'cotal-1.0.0-1.*.rpm')
[[ -f $rpm && -f $other_rpm ]]
arch=$(rpm -qp --queryformat '%{ARCH}' "$rpm") name=${rpm##*/}
key=rpm/$arch/$name

# case_run <name> <command...>: runs one case command, keeping its output and exit code; never fails the lab.
case_run() {
  local case=$1; shift
  printf '\n== case %s: %s\n' "$case" "$*"
  local code=0
  "$@" > "/out/$case.log" 2>&1 || code=$?
  cat "/out/$case.log"
  printf 'exit=%s\n' "$code"
  echo "$code" > "$root/$case.exit"
}
# The job's fetch step, then its build, as repository-publish runs them. set -e is off under case_run, hence the return.
job_build() { # <bucket> <output> <rpm>
  local fetched=$root/fetched-${2##*/}
  COTAL_LINUX_REPOSITORY_BUCKET=$1 bash $scripts/fetch-published-rpms.sh "$fetched" "$3" || return
  COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$fetched COTAL_LINUX_REPOSITORY_PINNED_KEY=$root/pinned.asc \
    bash $scripts/build-linux-repository.sh "$2" "$deb" "$3"
}
objects() { s3 list-objects-v2 --bucket "$1" --query 'Contents[].[Key,ETag,LastModified]' --output text | sort; }
object_sha() { s3 get-object --bucket "$1" --key "$2" $root/object > /dev/null; sha256sum < $root/object | cut -c1-64; }
expire() { # <bucket> <from-release>
  mkdir -p $root/expired-$1
  awk -v date="$(date -u -R -d '-16 days')" -v until="$(date -u -R -d '-2 days')" \
    '/^Date: / { print "Date: " date; next } /^Valid-Until: / { print "Valid-Until: " until; next } { print }' "$2" > $root/expired-$1/Release
  sign_as --output $root/expired-$1/InRelease --clearsign $root/expired-$1/Release
  sign_as --armor --output $root/expired-$1/Release.gpg --detach-sign $root/expired-$1/Release
  local n
  for n in Release Release.gpg InRelease; do
    s3 put-object --bucket "$1" --key "apt/dists/stable/$n" --body "$root/expired-$1/$n" --cache-control no-cache > /dev/null
  done
}
check() { # <case> <work> [env...]: the refresh check against the released packages
  mkdir -p "$2"
  case_run "$1" env COTAL_LINUX_RELEASE_TAG=v1.0.0 "${@:3}" bash $scripts/refresh-linux-repository.sh check "$2" $root/pinned.asc "$deb" "$rpm"
}

step 'item 1: build and publish a repository to bucket lab-refresh'
export COTAL_LINUX_REPOSITORY_BUCKET=lab-refresh
s3 create-bucket --bucket lab-refresh > /dev/null
bash $scripts/build-linux-repository.sh $root/r1 "$deb" "$rpm"
bash $scripts/publish-linux-repository.sh $root/r1 $root/pinned.asc
check C1 $root/w-c1
expire lab-refresh $root/r1/apt/dists/stable/Release
check R1 $root/w-r1
check G1b $root/w-g1b COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=yes
check F1 $root/w-f1 COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=true
case_run F1-extend bash $scripts/refresh-linux-repository.sh extend $root/w-f1 $root/pinned.asc
check F1-after $root/w-f1-after

step 'item 1 guard: the same expired Release over a bucket serving another .deb, bucket lab-refresh-g1'
export COTAL_LINUX_REPOSITORY_BUCKET=lab-refresh-g1
s3 create-bucket --bucket lab-refresh-g1 > /dev/null
bash $scripts/build-linux-repository.sh $root/g1 $root/deb-other.deb "$rpm"
bash $scripts/publish-linux-repository.sh $root/g1 $root/pinned.asc
expire lab-refresh-g1 $root/g1/apt/dists/stable/Release
s3 get-object --bucket lab-refresh-g1 --key apt/dists/stable/InRelease $root/g1-inrelease-before > /dev/null
check G1 $root/w-g1 COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=true
s3 get-object --bucket lab-refresh-g1 --key apt/dists/stable/InRelease $root/g1-inrelease-after > /dev/null
if cmp -s $root/g1-inrelease-before $root/g1-inrelease-after; then echo resigned=no > $root/G1.state; else echo resigned=yes > $root/G1.state; fi

step 'item 2: one staged build through the job steps, published to lab-c2 and lab-f2 and stopped after checkpoint a'
for bucket in lab-c2 lab-f2 lab-g2 lab-g2b lab-empty; do s3 create-bucket --bucket $bucket > /dev/null; done
job_build lab-c2 $root/p1 "$rpm"
for bucket in lab-c2 lab-f2; do
  COTAL_LINUX_REPOSITORY_BUCKET=$bucket COTAL_LINUX_REPOSITORY_STOP_AFTER=a \
    bash $scripts/publish-linux-repository.sh $root/p1 $root/pinned.asc | tee $root/stop-$bucket.txt
  [[ $(cat $root/stop-$bucket.txt) == 'Stopped after a.' ]]
done
objects lab-c2 > $root/c2-before.txt
[[ -s $root/c2-before.txt ]]
f2_before=$(object_sha lab-f2 "$key")
sleep 2

step 'C2: the same staged repository published again to lab-c2'
COTAL_LINUX_REPOSITORY_BUCKET=lab-c2 case_run C2 bash $scripts/publish-linux-repository.sh $root/p1 $root/pinned.asc
objects lab-c2 > $root/c2-after.txt
if comm -23 $root/c2-before.txt $root/c2-after.txt | grep -q .; then echo kept=no > $root/C2.state; else echo kept=yes > $root/C2.state; fi

step 'F2: the job fetches, rebuilds and publishes to lab-f2'
case_run F2-build job_build lab-f2 $root/p2 "$rpm"
COTAL_LINUX_REPOSITORY_BUCKET=lab-f2 case_run F2 bash $scripts/publish-linux-repository.sh $root/p2 $root/pinned.asc
f2_after=$(object_sha lab-f2 "$key")
echo "rpm in lab-f2: before=$f2_before after=$f2_after staged=$(sha256sum < $root/p2/$key | cut -c1-64)" | tee $root/F2.state

step 'G2: lab-g2 holds a same-named rpm with other contents, signed by the pinned key'
cp "$other_rpm" $root/other-signed.rpm
rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${COTAL_LINUX_REPO_SIGNING_FINGERPRINT}!" --resign $root/other-signed.rpm
s3 put-object --bucket lab-g2 --key "$key" --body $root/other-signed.rpm > /dev/null
case_run G2 job_build lab-g2 $root/p-g2 "$rpm"
[[ -e $root/p-g2 ]] && echo built=yes > $root/G2.state || echo built=no > $root/G2.state

step 'G2b: lab-g2b holds the same rpm signed by another key'
cp "$rpm" $root/other-key.rpm
GNUPGHOME=$root/other-gnupg rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${other_key}!" --resign $root/other-key.rpm
s3 put-object --bucket lab-g2b --key "$key" --body $root/other-key.rpm > /dev/null
case_run G2b job_build lab-g2b $root/p-g2b "$rpm"
[[ -e $root/p-g2b ]] && echo built=yes > $root/G2b.state || echo built=no > $root/G2b.state

step 'C2b: an empty bucket'
case_run C2b job_build lab-empty $root/p-c2b "$rpm"

step 'results'
sentence() { grep -F -m 1 -- "$2" "/out/$1.log" || grep -v '^$' "/out/$1.log" | tail -n 1 || :; }
verdict() { # verdict <case> <expected exit> <expected sentence> [extra condition text] [extra ok]
  local code got ok=yes
  code=$(cat "$root/$1.exit") got=$(sentence "$1" "$3" | sed 's/^::error:://')
  [[ $code == "$2" && $got == *"$3"* ]] || ok=no
  [[ ${5:-yes} == yes ]] || ok=no
  printf '%s expected: exit=%s sentence~"%s"%s | observed: exit=%s sentence="%s" -> %s\n' \
    "$1" "$2" "$3" "${4:+ and $4}" "$code" "$got" "$ok" >> /out/cases.txt
  echo $ok
}
no_line() { grep -Fq -- "$2" "/out/$1.log" && echo no || echo yes; }
expired='The published Release has expired. Nothing was re-signed; an operator must check the repository.'
c1=$(verdict C1 0 'its APT metadata is valid for')
r1=$(verdict R1 1 "$expired")
g1b=$(verdict G1b 1 'COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED must be true or false.')
f1=$(verdict F1 0 'refresh=true' 'the line "an operator allowed this run"' "$(grep -Fq 'an operator allowed this run' /out/F1.log && echo yes || echo no)")
f1x=$(verdict F1-extend 0 'Refreshed the APT metadata; it is valid until')
f1a=$(verdict F1-after 0 'its APT metadata is valid for')
g1=$(verdict G1 1 'The published Packages lists another package than the release. Nothing was re-signed.' "InRelease unchanged ($(cat $root/G1.state))" "$([[ $(cat $root/G1.state) == resigned=no ]] && echo yes || echo no)")
c2=$(verdict C2 0 'Published 2 packages and' "objects unchanged ($(cat $root/C2.state))" "$([[ $(cat $root/C2.state) == kept=yes ]] && echo yes || echo no)")
f2b=$(verdict F2-build 0 "Kept the published $name.")
f2=$(verdict F2 0 'Published 2 packages and' "the bucket's rpm unchanged and staged ($(cat $root/F2.state))" \
  "$([[ -n $f2_before && $f2_before == "$f2_after" && $(sha256sum < $root/p2/$key | cut -c1-64) == "$f2_before" ]] && echo yes || echo no)")
g2=$(verdict G2 1 "The published $name is another package than this one. Nothing was built." "no output ($(cat $root/G2.state))" "$([[ $(cat $root/G2.state) == built=no ]] && echo yes || echo no)")
g2b=$(verdict G2b 1 "The published $name is not signed by the pinned key. Nothing was built." "no output ($(cat $root/G2b.state))" "$([[ $(cat $root/G2b.state) == built=no ]] && echo yes || echo no)")
c2b=$(verdict C2b 0 "The bucket holds no $key." 'no "Kept" line' "$(no_line C2b 'Kept the published')")
printf 'item1 C1=%s R1=%s F1=%s F1-extend=%s F1-after=%s G1=%s G1b=%s\nitem2 C2=%s F2-build=%s F2=%s G2=%s G2b=%s C2b=%s\n' \
  "$c1" "$r1" "$f1" "$f1x" "$f1a" "$g1" "$g1b" "$c2" "$f2b" "$f2" "$g2" "$g2b" "$c2b" > /out/tally.txt
LAB

status=0
docker run --name "$prefix-lab" --network "$prefix-net" \
  -v "$tree:/tree:ro" -v "$out:/out" \
  -e S3_HOST="$prefix-s3" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$DEBIAN_IMAGE" bash -c "$lab" > "$out/lab.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/tally.txt ]] || setup_failed "the lab stopped with exit $status; see $out/lab.log"

# The checks CI runs, as desktop.yml runs them. Their exit and PASS lines are the result; a failure here is a result, not a
# setup failure, once the container started.
apt_code=0 rpm_code=0
docker run --name "$prefix-apt" -v "$tree/desktop/scripts:/scripts:ro" "$DEBIAN_IMAGE" bash -ec '
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y apt-utils gnupg systemd
  bash /scripts/check-linux-repository.sh apt /scripts/build-linux-repository.sh
' > "$out/check-apt.log" 2>&1 < /dev/null || apt_code=$?
docker run --name "$prefix-rpm" -v "$tree/desktop/scripts:/scripts:ro" "$FEDORA_IMAGE" bash -ec '
  dnf install -y rpm-build rpm-sign createrepo_c gnupg2 systemd
  bash /scripts/check-linux-repository.sh rpm /scripts/build-linux-repository.sh
' > "$out/check-rpm.log" 2>&1 < /dev/null || rpm_code=$?
# The publish runner is ubuntu-24.04 with RPM 4.18, and fedora:44 has RPM 6. check-linux-repository.sh rpm needs DNF and a
# Fedora release, so on Ubuntu the build's keep cells run alone, with the packages the sign step installs.
read -r -d '' kept_cells <<'CELLS' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends gnupg rpm createrepo-c apt-utils zstd xz-utils bzip2 > /dev/null
rpm --version
root=$(mktemp -d)
chmod 755 "$root"
builder=/scripts/build-linux-repository.sh
make_key() {
  mkdir -m 700 "$1"
  gpg --homedir "$1" --batch --passphrase '' --quick-generate-key "$2" rsa2048 sign 1d 2> /dev/null
  gpg --homedir "$1" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !n++ { print $10 }'
}
export GNUPGHOME=$root/signing COTAL_LINUX_REPO_SIGNING_FINGERPRINT
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(make_key "$GNUPGHOME" 'Cotal Repository Test <repo@example.invalid>')
wrong=$(make_key "$root/wrong" 'Wrong Repository Test <wrong@example.invalid>')
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > "$root/cotal.asc"
for content in fixture other; do
  cat > "$root/$content.spec" <<SPEC
Name: cotal
Version: 1.0.1
Release: 1
Summary: Disposable repository test package
License: MIT
%description
A package for testing the repository signing step.
%install
mkdir -p %{buildroot}/usr/share/cotal-repo-test
echo $content > %{buildroot}/usr/share/cotal-repo-test/version
%files
/usr/share/cotal-repo-test/version
SPEC
  rpmbuild --quiet --define "_topdir $root/$content" --define "debug_package %{nil}" -bb "$root/$content.spec"
done
package=$(find "$root/fixture/RPMS" -name 'cotal-1.0.1-1.*.rpm') other=$(find "$root/other/RPMS" -name 'cotal-1.0.1-1.*.rpm')
name=${package##*/} arch=$(rpm -qp --queryformat '%{ARCH}' "$package")
pass() { printf 'PASS: %s\n' "$*"; }
die() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
kept_build() { COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$1 COTAL_LINUX_REPOSITORY_PINNED_KEY=$root/cotal.asc bash "$builder" "$2" "$package"; }
payload=PAYLOADDIGEST
rpm --querytags | grep -qx PAYLOADSHA256 && payload=PAYLOADSHA256
pair=$(rpm -qp --nosignature --queryformat "%{SHA256HEADER} %{$payload}" "$package")
[[ $pair =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ ]] || die "control: no digest pair under $payload: \"$pair\""
pass "control: the package's digests read as two sha256 under SHA256HEADER and $payload"
bash "$builder" "$root/first" "$package" > /dev/null
mkdir "$root/none" "$root/published" "$root/other-contents" "$root/other-signer"
sleep 1
kept_build "$root/none" "$root/fresh" > "$root/none.log"
cmp -s "$root/first/rpm/$arch/$name" "$root/fresh/rpm/$arch/$name" && die 'control: a rebuild reproduced the first build byte for byte'
grep -q Kept "$root/none.log" && die 'control: a rebuild with no published package kept one'
pass 'control: with no published package the rebuild signs anew and keeps nothing'
cp "$root/first/rpm/$arch/$name" "$root/published/$name"
kept_build "$root/published" "$root/kept" | grep -Fx "Kept the published $name." > /dev/null || die 'the published package was not kept'
cmp -s "$root/first/rpm/$arch/$name" "$root/kept/rpm/$arch/$name" || die 'the stage does not hold the published bytes'
primary=$(find "$root/kept/rpm/$arch/repodata" -name '*primary.xml*' -print -quit)
case $primary in *.zst) unpack='zstd -dcq' ;; *.xz) unpack=xzcat ;; *.bz2) unpack=bzcat ;; *) unpack='zcat -f' ;; esac
grep -F "$(sha256sum < "$root/kept/rpm/$arch/$name" | cut -c1-64)" <($unpack "$primary") > /dev/null \
  || die 'the metadata does not list the kept bytes'
pass 'a rebuild keeps the published package, and its metadata lists those bytes'
cp "$other" "$root/other-contents/$name"
rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${COTAL_LINUX_REPO_SIGNING_FINGERPRINT}!" --resign "$root/other-contents/$name" > /dev/null
if kept_build "$root/other-contents" "$root/b-other" > "$root/other.log" 2>&1; then die 'a rebuild kept a published package with other contents'; fi
grep -Fx "The published $name is another package than this one. Nothing was built." "$root/other.log" > /dev/null || { cat "$root/other.log"; die 'wrong refusal for other contents'; }
[[ ! -e $root/b-other ]] || die 'a refused build left output'
pass 'a rebuild refuses a published package with other contents signed by the pinned key'
cp "$package" "$root/other-signer/$name"
GNUPGHOME=$root/wrong rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${wrong}!" --resign "$root/other-signer/$name" > /dev/null
if kept_build "$root/other-signer" "$root/b-signer" > "$root/signer.log" 2>&1; then die 'a rebuild kept a published package signed by another key'; fi
grep -Fx "The published $name is not signed by the pinned key. Nothing was built." "$root/signer.log" > /dev/null || { cat "$root/signer.log"; die 'wrong refusal for another signer'; }
[[ ! -e $root/b-signer ]] || die 'a refused build left output'
pass 'a rebuild refuses the same package signed by another key'
CELLS
UBUNTU_IMAGE=ubuntu:noble-20261214
ubuntu_code=0
docker run --name "$prefix-ubuntu" -v "$tree/desktop/scripts:/scripts:ro" "$UBUNTU_IMAGE" bash -c "$kept_cells" \
  > "$out/kept-ubuntu.log" 2>&1 < /dev/null || ubuntu_code=$?
docker rm -f "$prefix-ubuntu" > /dev/null 2>&1 || :

{
  printf 'check apt: exit=%s PASS lines=%s\n' "$apt_code" "$(grep -c '^PASS' "$out/check-apt.log" || :)"
  printf 'check rpm: exit=%s PASS lines=%s\n' "$rpm_code" "$(grep -c '^PASS' "$out/check-rpm.log" || :)"
  printf 'kept cells ubuntu: exit=%s PASS lines=%s %s\n' "$ubuntu_code" "$(grep -c '^PASS' "$out/kept-ubuntu.log" || :)" \
    "$(grep -m 1 '^RPM version' "$out/kept-ubuntu.log" || echo 'RPM version unread')"
} >> "$out/tally.txt"

cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum lab.log check-apt.log check-rpm.log kept-ubuntu.log cases.txt tally.txt)
