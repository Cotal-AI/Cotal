#!/usr/bin/env bash
# The item 7 fix-head run: repro-7b.sh's four cases and setup, against the fix head, where the refresh reads the rpm digests
# with rpm_digests from rpm-digests.sh. Only what is judged changed: the pins, F44-other's expectation and the tally word.
#
#   fixhead-7.sh <tree> <out>
#
# <tree> is a read-only export of lane/linux-refresh-rpm-digest e9a09b894b; it is mounted read-only. <out> must be an
# existing empty directory; nothing is written anywhere else. The host needs only docker. One network and four containers are created under one
# unique name prefix and removed on exit.
#
# A Debian container builds the released cotal 1.0.0 deb and rpm, and a second rpm with the same name, version and release
# but other contents. It publishes two repositories with main's scripts and the same pinned key: lab-good over the released
# rpm, lab-other over the other rpm. The build sources rpm-digests.sh too; the lab sets no kept-package input, so it never
# reaches it. Then refresh-linux-repository.sh check runs against both buckets on two RPM lines:
#   F44-good   fedora:44 (RPM 6), lab-good: exits 0.                                     control
#   F44-other  fedora:44 (RPM 6), lab-other: exits 1, "The published RPM package is not the released one."  the fix
#   U24-good   ubuntu:24.04 (RPM 4.18, the refresh runner), lab-good: exits 0.           control
#   U24-other  ubuntu:24.04, lab-other: exits 1, "The published RPM package is not the released one."  control
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

DEBIAN_IMAGE=debian:bookworm-20251229
FEDORA_IMAGE=fedora:44
UBUNTU_IMAGE=ubuntu:noble-20261214
MOTO_IMAGE=motoserver/moto:5.2.7
AWSCLI_PIP=awscli==1.46.3
# The scripts of the fix head e9a09b894bf0bdb72c178d3ab88a36ad3206f588.
EXPECTED_SHA256="eb433d63d05d0583741c23d153ade3ac5206f463e328674f54702a2b359e598c  build-linux-repository.sh
1d3ba2231a8ddf492a46bdcae0a1f31bae838e86cf2e782348d488a83ddcbf65  publish-linux-repository.sh
f9aaff57f69901736d0e4b309da5ad4c8f3308b7bbc804843fc138981325c630  refresh-linux-repository.sh
7d7c5a55114060cd95f7d2840cd1f03402471ce56690bd7eec6a1a7382eaf05c  rpm-digests.sh"

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
[[ -d $1/desktop/scripts ]] || setup_failed "$1 has no desktop/scripts"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)
[[ $(cd "$tree/desktop/scripts" && sha256sum build-linux-repository.sh publish-linux-repository.sh refresh-linux-repository.sh rpm-digests.sh 2> /dev/null) \
  == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold the scripts of e9a09b894b'

prefix=fixhead7-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() {
  docker rm -f "$prefix-prep" "$prefix-s3" "$prefix-f44" "$prefix-u24" > /dev/null 2>&1 || :
  docker network rm "$prefix-net" > /dev/null 2>&1 || :
}
trap cleanup EXIT
docker network create "$prefix-net" > /dev/null || setup_failed 'could not create the docker network'
docker run -d --name "$prefix-s3" --network "$prefix-net" "$MOTO_IMAGE" > /dev/null || setup_failed 'could not start the S3 stand-in'
mkdir "$out/fixture"

# Shared by every container: the S3 stand-in, path style. Passed as an argument, not on stdin.
read -r -d '' s3_env <<'S3' || :
export AWS_ACCESS_KEY_ID=lab AWS_SECRET_ACCESS_KEY=lab AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
mkdir -p ~/.aws
printf '[default]\ns3 =\n  addressing_style = path\n' > ~/.aws/config
export COTAL_LINUX_REPOSITORY_ENDPOINT=http://$S3_HOST:5000
s3() { aws --endpoint-url "$COTAL_LINUX_REPOSITORY_ENDPOINT" s3api "$@"; }
for try in $(seq 60); do s3 list-buckets > /dev/null 2>&1 && break; (( try < 60 )) || exit 1; sleep 1; done
S3

read -r -d '' prep <<'PREP' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
trap 'chown -R "$HOST_UID:$HOST_GID" /out || :' EXIT
step() { printf '\n== setup: %s\n' "$*"; }
scripts=/tree/desktop/scripts

step 'tools'
apt-get update -qq
apt-get install -y -qq --no-install-recommends awscli gnupg gpgv rpm createrepo-c apt-utils dpkg-dev zstd xz-utils bzip2 ca-certificates > /dev/null
rpm --version

step 'the S3 stand-in'
eval "$S3_ENV"

step 'the pinned key'
root=/lab
mkdir -m 755 $root
export GNUPGHOME=$root/gnupg COTAL_LINUX_REPO_SIGNING_FINGERPRINT
mkdir -m 700 "$GNUPGHOME"
gpg --batch --passphrase '' --quick-generate-key 'Cotal Repository Lab <lab@example.invalid>' rsa2048 sign 1d
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !n++ { print $10 }')
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > /out/fixture/pinned.asc

step 'the released deb and rpm, cotal 1.0.0, and another rpm with the same name, version and release'
mkdir -p $root/deb/DEBIAN $root/deb/usr/share/cotal-lab
echo 1.0.0 > $root/deb/usr/share/cotal-lab/version
printf 'Package: cotal\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: Lab <lab@example.invalid>\nDescription: lab package\n' \
  > $root/deb/DEBIAN/control
dpkg-deb --root-owner-group -b $root/deb /out/fixture/cotal_1.0.0_amd64.deb
for content in released other; do
  cat > $root/$content.spec <<SPEC
Name: cotal
Version: 1.0.0
Release: 1
Summary: lab package
License: MIT
%description
A package for the refresh check lab.
%install
mkdir -p %{buildroot}/usr/share/cotal-lab
echo $content > %{buildroot}/usr/share/cotal-lab/version
%files
/usr/share/cotal-lab/version
SPEC
  rpmbuild --quiet --define "_topdir $root/$content" --define "debug_package %{nil}" -bb $root/$content.spec
done
released=$(find $root/released/RPMS -name 'cotal-1.0.0-1.*.rpm') other=$(find $root/other/RPMS -name 'cotal-1.0.0-1.*.rpm')
[[ ${released##*/} == "${other##*/}" ]]
mkdir /out/fixture/released
cp "$released" /out/fixture/released/

step 'control: the two rpms are different packages under RPM 4.18'
query='%{SHA256HEADER} %{PAYLOADDIGEST}'
a=$(rpm -qp --nosignature --queryformat "$query" "$released") b=$(rpm -qp --nosignature --queryformat "$query" "$other")
printf 'released %s\nother    %s\n' "$a" "$b"
[[ $a =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ && $b =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ && $a != "$b" ]]

step 'lab-good: the released packages, published with the pinned key'
s3 create-bucket --bucket lab-good > /dev/null
bash $scripts/build-linux-repository.sh $root/good /out/fixture/cotal_1.0.0_amd64.deb "$released"
COTAL_LINUX_REPOSITORY_BUCKET=lab-good bash $scripts/publish-linux-repository.sh $root/good /out/fixture/pinned.asc

step 'lab-other: the released deb and the other rpm, published with the pinned key'
s3 create-bucket --bucket lab-other > /dev/null
bash $scripts/build-linux-repository.sh $root/other-repo /out/fixture/cotal_1.0.0_amd64.deb "$other"
COTAL_LINUX_REPOSITORY_BUCKET=lab-other bash $scripts/publish-linux-repository.sh $root/other-repo /out/fixture/pinned.asc
s3 list-objects-v2 --bucket lab-other --query 'Contents[].Key' --output text | tr '\t' '\n' | grep -Fx "rpm/$(rpm -qp --queryformat '%{ARCH}' "$other")/${other##*/}"
touch /out/fixture/ready
PREP

# One check container: tools, the RPM line it has, then refresh check against both buckets.
read -r -d '' check <<'CHECK' || :
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
trap 'chown -R "$HOST_UID:$HOST_GID" /out || :' EXIT
printf '\n== setup: tools\n'
case $LINE in
  F44) dnf install -y -q awscli2 gnupg2 rpm dpkg gzip zstd xz bzip2 coreutils gawk sed > /dev/null ;;
  U24)
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends gnupg gpgv rpm dpkg zstd xz-utils bzip2 python3-venv ca-certificates > /dev/null
    python3 -m venv /opt/aws
    /opt/aws/bin/pip install -q "$AWSCLI_PIP"
    ln -s /opt/aws/bin/aws /usr/local/bin/aws ;;
esac
rpm --version | tee /out/$LINE-rpm-version.txt
aws --version
printf 'payload tags: %s\n' "$(rpm --querytags | grep -E '^PAYLOAD(DIGEST|SHA256)$' | tr '\n' ' ')"
printf '\n== setup: the S3 stand-in\n'
eval "$S3_ENV"
s3 head-object --bucket lab-good --key apt/dists/stable/InRelease > /dev/null
s3 head-object --bucket lab-other --key apt/dists/stable/InRelease > /dev/null
rpm=$(find /fixture/released -name '*.rpm')
for bucket in good other; do
  name=$LINE-$bucket code=0
  mkdir /work-$bucket
  printf "\n== case %s\n" "$name"
  COTAL_LINUX_RELEASE_TAG=v1.0.0 COTAL_LINUX_REPOSITORY_BUCKET=lab-$bucket \
    bash /tree/desktop/scripts/refresh-linux-repository.sh check /work-$bucket /fixture/pinned.asc /fixture/cotal_1.0.0_amd64.deb "$rpm" \
    > /out/$name.log 2>&1 || code=$?
  cat /out/$name.log
  printf 'exit=%s\n' "$code" | tee /out/$name.exit
done
CHECK

run() { # run <name> <image> <log> [docker options...] -- <script>
  local name=$1 image=$2 log=$3; shift 3
  local -a opts=()
  while [[ $1 != -- ]]; do opts+=("$1"); shift; done
  docker run --name "$prefix-$name" --network "$prefix-net" -v "$tree:/tree:ro" -v "$out:/out" \
    -e S3_HOST="$prefix-s3" -e S3_ENV="$s3_env" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" "${opts[@]}" \
    "$image" bash -c "$2" > "$out/$log" 2>&1 < /dev/null
}

run prep "$DEBIAN_IMAGE" prep.log -- "$prep" && [[ -f $out/fixture/ready ]] || setup_failed "the build and publish stopped; see $out/prep.log"
for line in F44 U24; do
  image=$FEDORA_IMAGE
  [[ $line == U24 ]] && image=$UBUNTU_IMAGE
  run "${line,,}" "$image" "check-$line.log" -v "$out/fixture:/fixture:ro" -e LINE="$line" -e AWSCLI_PIP="$AWSCLI_PIP" -- "$check" \
    && [[ -f $out/$line-other.exit ]] || setup_failed "the $line check container stopped; see $out/check-$line.log"
done

observed() { # observed <case> <sentence>: "exit=<n> sentence=<the line holding it, or the last line>"
  local line
  line=$(grep -F -m 1 -- "$2" "$out/$1.log" || grep -v '^$' "$out/$1.log" | tail -n 1 || :)
  printf '%s sentence="%s"' "$(cat "$out/$1.exit")" "${line#::error::}"
}
verdict() { # verdict <case> <expected exit> <expected sentence> <yes> <no>
  local seen
  seen=$(observed "$1" "$3")
  printf '%s expected: exit=%s sentence~"%s" | observed: %s\n' "$1" "$2" "$3" "$seen" >> "$out/cases.txt"
  [[ $seen == "exit=$2 sentence=\""*"$3"* ]] && echo "$4" || echo "$5"
}
valid='The published repository is the released one; its APT metadata is valid for'
f44_good=$(verdict F44-good 0 "$valid" pass fail)
f44_other=$(verdict F44-other 1 'The published RPM package is not the released one. Nothing was re-signed.' yes no)
u24_good=$(verdict U24-good 0 "$valid" pass fail)
u24_other=$(verdict U24-other 1 'The published RPM package is not the released one. Nothing was re-signed.' pass fail)
printf 'rpm F44: %s\nrpm U24: %s\n' "$(head -n 1 "$out/F44-rpm-version.txt")" "$(head -n 1 "$out/U24-rpm-version.txt")" >> "$out/cases.txt"
echo "fixed R7=$f44_other controls F44-good=$f44_good U24-good=$u24_good U24-other=$u24_other" > "$out/tally.txt"
cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum prep.log check-F44.log check-U24.log F44-good.log F44-other.log U24-good.log U24-other.log cases.txt tally.txt)
