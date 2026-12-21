#!/usr/bin/env bash
# The fix-head run for the second review round of the Linux repository recovery fixes, in disposable containers.
#
#   fixhead-r2.sh <tree> <out>
#
# <tree> is a read-only export of the fold head; it is mounted read-only. <out> must be an existing empty directory;
# nothing is written anywhere else. The host needs only docker. One network and five containers are created under one
# unique name prefix and removed on exit.
#
# fetch-published-rpms.sh against moto, each case in a new output directory:
#   N1  a bucket that does not exist: exit 1, the CLI's NoSuchBucket message, no package file and no partial file.
#   N2  an existing bucket without the key: exit 0, "The bucket holds no rpm/<arch>/<name>.", no package file.
#   N3  the key present: exit 0, "Fetched the published rpm/<arch>/<name>.", the file's bytes equal the uploaded ones.
# Then the whole check-linux-repository.sh at the fold head, as desktop.yml runs it: apt on debian:bookworm-20251229 and
# rpm on fedora:44 (RPM 6). The build's keep cells from fixhead-1-2-3.sh, with the two refusals of this round, run on
# ubuntu:noble-20261214 (RPM 4.18, the publish runner).
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

DEBIAN_IMAGE=debian:bookworm-20251229
FEDORA_IMAGE=fedora:44
UBUNTU_IMAGE=ubuntu:noble-20261214
MOTO_IMAGE=motoserver/moto:5.2.7

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
[[ -f $1/desktop/scripts/fetch-published-rpms.sh ]] || setup_failed "$1 has no desktop/scripts/fetch-published-rpms.sh"
grep -Fq '(NoSuchKey)' "$1/desktop/scripts/fetch-published-rpms.sh" || setup_failed "$1 is not the fold head"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=fixheadr2-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() {
  docker rm -f "$prefix-fetch" "$prefix-s3" "$prefix-apt" "$prefix-rpm" "$prefix-ubuntu" > /dev/null 2>&1 || :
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
s3 create-bucket --bucket lab-empty > /dev/null
s3 create-bucket --bucket lab-present > /dev/null
s3 put-object --bucket lab-present --key "$key" --body "$package" > /dev/null
uploaded=$(sha256sum < "$package" | cut -c1-64)
if s3 head-bucket --bucket lab-missing > /dev/null 2>&1; then echo 'lab-missing exists' >&2; exit 1; fi
echo "$name" > /out/name.txt
echo "$key" > /out/key.txt
echo "$uploaded" > /out/uploaded.txt

# case_run <name> <bucket>: the fetcher into a new directory, keeping its output, exit code and what it left.
case_run() {
  local code=0
  printf '\n== case %s: bucket %s\n' "$1" "$2"
  COTAL_LINUX_REPOSITORY_BUCKET=$2 bash "$fetcher" "$root/$1" "$package" > "/out/$1.log" 2>&1 || code=$?
  cat "/out/$1.log"
  printf 'exit=%s\n' "$code" | tee "/out/$1.exit"
  { ls -A "$root/$1" 2> /dev/null || :; } | tee "/out/$1.files"
  if [[ -f $root/$1/$name ]]; then sha256sum < "$root/$1/$name" | cut -c1-64 > "/out/$1.sha"; else : > "/out/$1.sha"; fi
}
case_run N1 lab-missing
case_run N2 lab-empty
case_run N3 lab-present
FETCH

status=0
docker run --name "$prefix-fetch" --network "$prefix-net" -v "$tree:/tree:ro" -v "$out:/out" \
  -e S3_HOST="$prefix-s3" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$DEBIAN_IMAGE" bash -c "$fetch" > "$out/fetch.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/N3.exit ]] || setup_failed "the fetch lab stopped with exit $status; see $out/fetch.log"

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
n1=$(verdict N1 1 '(NoSuchBucket)' '' '')
n2=$(verdict N2 0 "The bucket holds no $key." '' '')
n3=$(verdict N3 0 "Fetched the published $key." "$name" "$uploaded")
printf 'fetch N1=%s N2=%s N3=%s\n' "$n1" "$n2" "$n3" > "$out/tally.txt"

# The checks CI runs, as desktop.yml runs them. Their exit and PASS lines are the result; a failure here is a result, not a
# setup failure, once the container started.
apt_code=0 rpm_code=0 ubuntu_code=0
docker run --name "$prefix-apt" -v "$tree/desktop/scripts:/scripts:ro" "$DEBIAN_IMAGE" bash -ec '
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y apt-utils gnupg systemd
  bash /scripts/check-linux-repository.sh apt /scripts/build-linux-repository.sh
' > "$out/check-apt.log" 2>&1 < /dev/null || apt_code=$?
docker run --name "$prefix-rpm" -v "$tree/desktop/scripts:/scripts:ro" "$FEDORA_IMAGE" bash -ec '
  dnf install -y rpm-build rpm-sign createrepo_c gnupg2 systemd
  bash /scripts/check-linux-repository.sh rpm /scripts/build-linux-repository.sh
' > "$out/check-rpm.log" 2>&1 < /dev/null || rpm_code=$?

# check-linux-repository.sh rpm needs DNF and a Fedora release, so on Ubuntu the build's cells run alone, with the
# packages the sign step installs: fixhead-1-2-3.sh's five, then this round's two refusals.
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
kept_build() { COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$1 COTAL_LINUX_REPOSITORY_PINNED_KEY=${3:-$root/cotal.asc} bash "$builder" "$2" "$package"; }
payload=PAYLOADDIGEST
rpm --querytags | grep -qx PAYLOADSHA256 && payload=PAYLOADSHA256
pair_of() { rpm -qp --nosignature --queryformat "%{SHA256HEADER} %{$payload}" "$1"; }
pair=$(pair_of "$package")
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
two=$root/two.asc
{ cat "$root/cotal.asc"; GNUPGHOME=$root/wrong gpg --batch --armor --export "$wrong"; } > "$two"
[[ $(gpg --batch --with-colons --show-keys "$two" | awk -F: '$1 == "pub"' | wc -l) == 2 ]] || die 'control: the two-key pin does not hold two keys'
mkdir "$root/two-rpmdb" "$root/two-empty"
rpmkeys --dbpath "$root/two-rpmdb" --import "$two"
rpmkeys --dbpath "$root/two-rpmdb" --define '_pkgverify_level signature' --checksig "$root/other-signer/$name" > /dev/null \
  || die 'control: an rpmdb holding the two-key pin refuses the second signer'
[[ $(pair_of "$root/other-signer/$name") == "$pair" ]] || die 'control: the second signer signed other contents'
for dir in other-signer two-empty; do
  if kept_build "$root/$dir" "$root/b-two-$dir" "$two" > "$root/two-$dir.log" 2>&1; then die "a two-key pin built from $dir"; fi
  grep -Fx 'The pinned key file must hold exactly one public key.' "$root/two-$dir.log" > /dev/null || { cat "$root/two-$dir.log"; die "wrong refusal for a two-key pin with $dir"; }
  [[ ! -e $root/b-two-$dir ]] || die 'a refused build left output'
done
pass 'a pinned key file with a second key is refused before any package, which that key would otherwise let in'
mkdir "$root/published-empty"
kept_build "$root/published-empty" "$root/b-published-empty" > /dev/null || die 'control: an empty published directory does not build'
printf 'not a directory\n' > "$root/published-file"
for path in "$root/published-missing" "$root/published-file"; do
  if kept_build "$path" "$path-build" > "$path.log" 2>&1; then die "a published path that is not a directory built: $path"; fi
  grep -Fx "The published packages directory is not a readable directory: $path" "$path.log" > /dev/null || { cat "$path.log"; die "wrong refusal for $path"; }
  [[ ! -e $path-build ]] || die 'a refused build left output'
done
pass 'a published path that is missing or a file is refused, and an empty directory builds'
CELLS
docker run --name "$prefix-ubuntu" -v "$tree/desktop/scripts:/scripts:ro" "$UBUNTU_IMAGE" bash -c "$kept_cells" \
  > "$out/kept-ubuntu.log" 2>&1 < /dev/null || ubuntu_code=$?

{
  printf 'check apt: exit=%s PASS lines=%s\n' "$apt_code" "$(grep -c '^PASS' "$out/check-apt.log" || :)"
  printf 'check rpm: exit=%s PASS lines=%s\n' "$rpm_code" "$(grep -c '^PASS' "$out/check-rpm.log" || :)"
  printf 'kept cells ubuntu: exit=%s PASS lines=%s %s\n' "$ubuntu_code" "$(grep -c '^PASS' "$out/kept-ubuntu.log" || :)" \
    "$(grep -m 1 '^RPM version' "$out/kept-ubuntu.log" || echo 'RPM version unread')"
} >> "$out/tally.txt"

cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum fetch.log N1.log N2.log N3.log check-apt.log check-rpm.log kept-ubuntu.log cases.txt tally.txt)
