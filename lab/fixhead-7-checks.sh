#!/usr/bin/env bash
# Runs check-linux-repository.sh's apt and rpm checks at the item 7 fix head the way desktop.yml's "Verify Linux package
# repository signatures" step runs them, with the same images and the same read-only mount of desktop/scripts at /scripts,
# so the new shared_rpm_digests cell runs before hosted CI reaches it. Then the build's keep cells on ubuntu:noble-20261214
# (RPM 4.18, the publish runner), as fixhead-r2.sh ran them.
#
#   fixhead-7-checks.sh <tree> <out>
#
# <tree> is a read-only export of lane/linux-refresh-rpm-digest 6cbca74fc9; desktop/scripts is mounted read-only. <out>
# must be an existing empty directory; nothing is written anywhere else. The host needs only docker. Three containers are
# created under one unique name prefix and removed on exit. Each installs its packages over docker's default network, as
# desktop.yml's do; no lab network is created.
#
# A failed check is a result, not a setup failure, once its container started. Its exit and PASS lines are reported.
set -euo pipefail

DEBIAN_IMAGE=debian:bookworm-20251229
FEDORA_IMAGE=fedora:44
UBUNTU_IMAGE=ubuntu:noble-20261214
# The scripts of the fold head 6cbca74fc9506cfd3b12f2f7db98bc7efc8f95de.
EXPECTED_SHA256="eb433d63d05d0583741c23d153ade3ac5206f463e328674f54702a2b359e598c  build-linux-repository.sh
c85f9473278441c06963c87f682a0aa751a1a742751ab6e0c5d99f6c7b9c7938  check-linux-repository.sh
f9aaff57f69901736d0e4b309da5ad4c8f3308b7bbc804843fc138981325c630  refresh-linux-repository.sh
7d7c5a55114060cd95f7d2840cd1f03402471ce56690bd7eec6a1a7382eaf05c  rpm-digests.sh"

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
[[ -d $1/desktop/scripts ]] || setup_failed "$1 has no desktop/scripts"
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)
[[ $(cd "$tree/desktop/scripts" && sha256sum build-linux-repository.sh check-linux-repository.sh refresh-linux-repository.sh rpm-digests.sh 2> /dev/null) \
  == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold the scripts of 6cbca74fc9'

prefix=fixhead7checks-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() { docker rm -f "$prefix-apt" "$prefix-rpm" "$prefix-ubuntu" > /dev/null 2>&1 || :; }
trap cleanup EXIT

# The checks CI runs, as desktop.yml runs them.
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

shared=$(grep -Fxc "PASS: rpm_digests reads this rpm's header and payload digests, and build and refresh both source it and read none of their own" "$out/check-rpm.log" || :)
{
  printf 'check apt: exit=%s PASS lines=%s\n' "$apt_code" "$(grep -c '^PASS' "$out/check-apt.log" || :)"
  printf 'check rpm: exit=%s PASS lines=%s shared_rpm_digests=%s\n' "$rpm_code" "$(grep -c '^PASS' "$out/check-rpm.log" || :)" "$shared"
  printf 'kept cells ubuntu: exit=%s PASS lines=%s %s\n' "$ubuntu_code" "$(grep -c '^PASS' "$out/kept-ubuntu.log" || :)" \
    "$(grep -m 1 '^RPM version' "$out/kept-ubuntu.log" || echo 'RPM version unread')"
} > "$out/tally.txt"
grep -n '^PASS\|^FAIL' "$out/check-rpm.log" > "$out/rpm-pass-lines.txt" || :
cat "$out/tally.txt" "$out/rpm-pass-lines.txt"
(cd "$out" && sha256sum check-apt.log check-rpm.log kept-ubuntu.log rpm-pass-lines.txt tally.txt)
