#!/usr/bin/env bash
# Run only inside a disposable Debian or Fedora test system.
set -euo pipefail
export LC_ALL=C
if ! systemd-detect-virt --container --quiet || (( EUID != 0 )); then
  printf '%s\n' 'Run this check as root inside a disposable Linux container.' >&2
  exit 2
fi
kind=$1
builder=$2
root=$(mktemp -d)
chmod 755 "$root"
trap 'rm -rf -- "$root"' EXIT

make_key() {
  local home=$1 identity=$2
  mkdir -m 700 "$home"
  gpg --homedir "$home" --batch --passphrase '' --quick-generate-key "$identity" rsa2048 sign 1d
  gpg --homedir "$home" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !seen++ { print $10 }'
}
export GNUPGHOME="$root/signing"
export COTAL_LINUX_REPO_SIGNING_FINGERPRINT
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(make_key "$GNUPGHOME" 'Cotal Repository Test <repo@example.invalid>')
gpg --batch --export-options export-minimal --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > "$root/cotal.gpg"
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > "$root/cotal.asc"
wrong=$(make_key "$root/wrong" 'Wrong Repository Test <wrong@example.invalid>')

apt_check() {
  local arch source="$root/cotal.sources" installroot="$root/installroot"
  arch=$(dpkg --print-architecture)
  mkdir -p "$root/pkg/DEBIAN" "$root/pkg/usr/share/cotal-repo-test" "$root/lists" "$root/apt-cache/archives/partial" "$installroot/var/lib/dpkg"
  chmod 755 "$root/pkg" "$root/lists"
  printf 'Package: cotal\nVersion: 1.0.0\nArchitecture: %s\nMaintainer: Cotal Test <repo@example.invalid>\nDescription: Disposable repository test package\n' "$arch" > "$root/pkg/DEBIAN/control"
  printf 'fixture\n' > "$root/pkg/usr/share/cotal-repo-test/version"
  dpkg-deb --build --root-owner-group "$root/pkg" "$root/cotal-old.deb"
  printf 'Package: cotal\nVersion: 1.0.1\nArchitecture: %s\nMaintainer: Cotal Test <repo@example.invalid>\nDescription: Disposable repository test package\n' "$arch" > "$root/pkg/DEBIAN/control"
  dpkg-deb --build --root-owner-group "$root/pkg" "$root/cotal-new.deb"
  bash "$builder" "$root/good" "$root/cotal-new.deb"
  named_subkey_signs
  local signed expiry released
  signed=$(gpg --batch --decrypt "$root/good/apt/dists/stable/InRelease")
  expiry=$(date -d "$(awk '/^Valid-Until: / {sub(/^Valid-Until: /, ""); print}' <<< "$signed")" +%s)
  released=$(date -d "$(awk '/^Date: / {sub(/^Date: /, ""); print}' <<< "$signed")" +%s)
  (( expiry - released >= 1209590 && expiry - released <= 1209600 ))
  printf '%s\n' 'PASS: signed APT metadata expires in 14 days'
  cp -a "$root/good" "$root/expired"
  local expired_release="$root/expired/apt/dists/stable/Release" started ended
  started=$(date -Ru -d '16 days ago')
  ended=$(date -Ru -d '2 days ago')
  awk -v started="$started" -v ended="$ended" '
    /^Date: / { print "Date: " started; next }
    /^Valid-Until: / { print "Valid-Until: " ended; next }
    { print }
  ' "$expired_release" > "$root/expired-release"
  gpg --batch --yes --local-user "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" --clearsign --output "${expired_release%/*}/InRelease" "$root/expired-release"
  GNUPGHOME="$root/wrong" COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$wrong bash "$builder" "$root/bad" "$root/cotal-new.deb"
  local -a apt_opts=(-o "Dir::Etc::sourcelist=$source" -o Dir::Etc::sourceparts=- -o "Dir::State::lists=$root/lists" -o "Dir::Cache=$root/apt-cache" -o "Dir::State::status=$installroot/var/lib/dpkg/status" -o "DPkg::Options::=--root=$installroot")
  dpkg --root="$installroot" -i "$root/cotal-old.deb"
  apt_source expired
  if apt-get "${apt_opts[@]}" -o APT::Update::Error-Mode=any update > "$root/expired.log" 2>&1; then exit 1; fi
  grep -Ei 'Release file .* is expired' "$root/expired.log"
  test "$(dpkg-query --admindir="$installroot/var/lib/dpkg" -W -f='${Version}' cotal)" = 1.0.0
  apt_source bad
  if apt-get "${apt_opts[@]}" -o APT::Update::Error-Mode=any update > "$root/bad.log" 2>&1; then exit 1; fi
  grep -E 'NO_PUBKEY|not signed' "$root/bad.log"
  test "$(dpkg-query --admindir="$installroot/var/lib/dpkg" -W -f='${Version}' cotal)" = 1.0.0
  apt_source good
  apt-get "${apt_opts[@]}" -o APT::Update::Error-Mode=any update
  apt-get "${apt_opts[@]}" -y --only-upgrade install cotal
  test "$(dpkg-query --admindir="$installroot/var/lib/dpkg" -W -f='${Version}' cotal)" = 1.0.1
  dpkg --root="$installroot" -r cotal
}

# gpg picks the newest signing-capable subkey of a key unless the fingerprint ends in "!". With a second signing subkey added
# after the named one, the repository metadata must still be signed by the named subkey, and its detached signature verified.
named_subkey_signs() {
  local home=$root/two-subkeys primary named
  mkdir -m 700 "$home"
  gpg --homedir "$home" --batch --passphrase '' --quick-generate-key 'Cotal Subkey Test <sub@example.invalid>' ed25519 cert 1d
  primary=$(gpg --homedir "$home" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')
  gpg --homedir "$home" --batch --passphrase '' --quick-add-key "$primary" ed25519 sign 1d
  named=$(gpg --homedir "$home" --batch --with-colons --list-secret-keys | awk -F: '$1 == "ssb" { s = 1; next } s && $1 == "fpr" { print $10; exit }')
  sleep 1
  gpg --homedir "$home" --batch --passphrase '' --quick-add-key "$primary" ed25519 sign 1d
  GNUPGHOME=$home COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$named bash "$builder" "$root/named" "$root/cotal-new.deb"
  local dists=$root/named/apt/dists/stable signer
  signer_of() { GNUPGHOME=$home gpg --batch --status-fd 1 --verify "$@" 2> /dev/null | awk '$2 == "VALIDSIG" { print $3 }'; }
  for signer in "$(signer_of "$dists/InRelease")" "$(signer_of "$dists/Release.gpg" "$dists/Release")"; do
    [[ $signer == "$named" ]] || { printf 'FAIL: the metadata is signed by %s, not the named subkey %s\n' "${signer:-nothing}" "$named" >&2; exit 1; }
  done
  printf '%s\n' 'PASS: the repository metadata is signed by the named subkey when another signing subkey exists'
}

apt_source() {
  printf 'Types: deb\nURIs: file:%s/%s/apt\nSuites: stable\nComponents: main\nSigned-By: %s/cotal.gpg\n' "$root" "$1" "$root" > "$root/cotal.sources"
}

rpm_check() {
  local arch
  arch=$(rpm --eval '%{_arch}')
  cat > "$root/cotal.spec" <<'SPEC'
Name: cotal
Version: %{fixture_version}
Release: 1
Summary: Disposable repository test package
License: MIT
%description
A package for testing the repository signing step.
%install
mkdir -p %{buildroot}/usr/share/cotal-repo-test
echo fixture > %{buildroot}/usr/share/cotal-repo-test/version
%files
/usr/share/cotal-repo-test/version
SPEC
  local version
  for version in 1.0.0 1.0.1; do
    rpmbuild --define "_topdir $root/rpmbuild" --define "fixture_version $version" -bb "$root/cotal.spec"
  done
  local package="$root/rpmbuild/RPMS/$arch/cotal-1.0.1-1.$arch.rpm"
  # Where the build puts the signed package, under <repository>/rpm/<arch>.
  local signed="packages/v1.0.1/cotal-1.0.1-1.$arch.signed.rpm"
  bash "$builder" "$root/good" "$package"
  GNUPGHOME="$root/wrong" COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$wrong bash "$builder" "$root/bad" "$package"
  mkdir "$root/repos" "$root/rpmdb"
  rpmkeys --dbpath "$root/rpmdb" --import "$root/cotal.asc"
  rpmkeys --dbpath "$root/rpmdb" --define '_pkgverify_level signature' --checksig "$root/good/rpm/$arch/$signed"
  if rpmkeys --dbpath "$root/rpmdb" --define '_pkgverify_level signature' --checksig "$root/bad/rpm/$arch/$signed"; then exit 1; fi
  unsigned_rpm_refused "$package"
  local installroot="$root/installroot"
  mkdir -p "$installroot"
  rpm --root "$installroot" -i "$root/rpmbuild/RPMS/$arch/cotal-1.0.0-1.$arch.rpm"
  local -a dnf_opts=(--installroot "$installroot" --use-host-config --releasever "$(rpm -E '%fedora')" --setopt="reposdir=$root/repos")
  rpm_source bad "$arch"
  if dnf -y "${dnf_opts[@]}" --setopt="system_cachedir=$root/bad-cache" upgrade cotal > "$root/bad.log" 2>&1; then exit 1; fi
  grep -Fi 'repomd.xml GPG signature verification error' "$root/bad.log"
  test "$(rpm --root "$installroot" -q --queryformat '%{VERSION}' cotal)" = 1.0.0
  rpm_source good "$arch"
  dnf -y "${dnf_opts[@]}" --setopt="system_cachedir=$root/good-cache" upgrade cotal
  test "$(rpm --root "$installroot" -q --queryformat '%{VERSION}' cotal)" = 1.0.1
  mismatched_pair_refused "$package" "$arch" "${dnf_opts[@]}"
  rpm --root "$installroot" -e cotal
  published_rpm_kept "$package" "$arch" "${dnf_opts[@]}"
  shared_rpm_digests "$package" "$arch"
}

# rpm_digests from rpm-digests.sh reads this rpm's header digest and payload digest, each checked against rpm's own answer
# for that tag. Another package of the same name differs, the same package signed by another key matches, and a file that
# is not a package is refused with the caller's sentence. build and refresh both source rpm-digests.sh and read no digests
# of their own. check-linux-repository-site.sh runs the refresh's refusal of an unequal pair.
shared_rpm_digests() {
  local package=$1 arch=$2 name=${1##*/} scripts=${builder%/*} other ours theirs signed_elsewhere line header payload tag answer
  digests() { ( fail() { printf '%s\n' "$*" >&2; exit 1; }; RPM_DIGESTS_REFUSAL='Nothing was checked.'; source "$scripts/rpm-digests.sh"; rpm_digests "$1" ); }
  sed -e 's/^echo fixture /echo other /' "$root/cotal.spec" > "$root/other.spec"
  rpmbuild --define "_topdir $root/other-rpmbuild" --define 'fixture_version 1.0.1' -bb "$root/other.spec"
  other=$root/other-rpmbuild/RPMS/$arch/$name
  [[ -f $other ]] || { printf 'FAIL: control: no other package named %s\n' "$name" >&2; exit 1; }
  ours=$(digests "$package")
  theirs=$(digests "$other")
  signed_elsewhere=$(digests "$root/bad/rpm/$arch/$signed")
  [[ $ours =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ ]] || { printf 'FAIL: control: rpm_digests read no pair: "%s"\n' "$ours" >&2; exit 1; }
  # rpm's own answers, one tag at a time. The payload's is the first of the two names that answers with a digest on this rpm,
  # decided by rpm's answer rather than by the tag list rpm_digests reads.
  header=$(rpm -qp --nosignature --queryformat '%{SHA256HEADER}' "$package" 2> /dev/null) || header=
  payload=
  for tag in PAYLOADSHA256 PAYLOADDIGEST; do
    answer=$(rpm -qp --nosignature --queryformat "%{$tag}" "$package" 2> /dev/null) || answer=
    if [[ $answer =~ ^[0-9a-f]{64}$ ]]; then payload=$answer; break; fi
  done
  [[ $header =~ ^[0-9a-f]{64}$ && -n $payload ]] \
    || { printf 'FAIL: control: rpm answered no header digest or no payload digest: "%s" "%s"\n' "$header" "$payload" >&2; exit 1; }
  [[ $header != "$payload" ]] || { printf '%s\n' 'FAIL: control: the header and payload digests are equal' >&2; exit 1; }
  [[ ${ours% *} == "$header" ]] || { printf 'FAIL: rpm_digests read "%s" as the header digest, rpm says "%s"\n' "${ours% *}" "$header" >&2; exit 1; }
  [[ ${ours#* } == "$payload" ]] || { printf 'FAIL: rpm_digests read "%s" as the payload digest, rpm says "%s"\n' "${ours#* }" "$payload" >&2; exit 1; }
  [[ $ours != "$theirs" ]] || { printf '%s\n' 'FAIL: another package of the same name has the same digests' >&2; exit 1; }
  [[ $ours == "$signed_elsewhere" ]] || { printf '%s\n' 'FAIL: signing with another key changed the digests' >&2; exit 1; }
  printf 'not a package\n' > "$root/not-a-package.rpm"
  if digests "$root/not-a-package.rpm" > "$root/not-a-package.log" 2>&1; then
    printf '%s\n' 'FAIL: rpm_digests read digests from a file that is not a package' >&2; exit 1
  fi
  grep -Fx 'Cannot read the digests of not-a-package.rpm. Nothing was checked.' "$root/not-a-package.log"
  for line in "$scripts/build-linux-repository.sh" "$scripts/refresh-linux-repository.sh"; do
    grep -Fqx 'source "$(dirname -- "${BASH_SOURCE[0]}")/rpm-digests.sh"' "$line" \
      || { printf 'FAIL: %s does not source rpm-digests.sh\n' "${line##*/}" >&2; exit 1; }
    if grep -n 'SHA256HEADER\|PAYLOAD' "$line"; then printf 'FAIL: %s reads digests itself\n' "${line##*/}" >&2; exit 1; fi
  done
  printf '%s\n' "PASS: rpm_digests reads this rpm's header and payload digests, and build and refresh both source it and read none of their own"
}

# A rebuild keeps the package an interrupted publication left on the release when it is the same package signed by the
# pinned key, and lists those bytes in its metadata; any other published package stops the build.
published_rpm_kept() {
  local package=$1 arch=$2 name=${signed##*/} first=$root/good/rpm/$2/$signed kept
  shift 2
  mkdir "$root/none" "$root/published" "$root/other" "$root/unsigned"
  kept_build() { COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$1 COTAL_LINUX_REPOSITORY_PINNED_KEY=$root/cotal.asc bash "$builder" "$2" "$package"; }
  # RPM 6 answers an unknown tag with empty output, so two empty answers would compare equal. Each pair must hold two digests.
  digest_pair() {
    local payload=PAYLOADDIGEST answer
    rpm --querytags | grep -qx PAYLOADSHA256 && payload=PAYLOADSHA256
    answer=$(rpm -qp --nosignature --queryformat "%{SHA256HEADER} %{$payload}" "$1")
    [[ $answer =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ ]] \
      || { printf 'FAIL: control: no header and payload digests for %s: "%s"\n' "${1##*/}" "$answer" >&2; exit 1; }
    printf '%s\n' "$answer"
  }
  digest_pair "$package" > /dev/null
  sleep 1
  kept_build "$root/none" "$root/fresh" > /dev/null
  cmp -s "$first" "$root/fresh/rpm/$arch/$signed" \
    && { printf '%s\n' 'FAIL: control: a rebuild with no published package reproduced the first build byte for byte' >&2; exit 1; }
  cp "$first" "$root/published/$name"
  kept_build "$root/published" "$root/kept" | grep -Fx "Kept the published $name."
  kept=$root/kept/rpm/$arch/$signed
  cmp "$first" "$kept"
  # DNF checks each package against the digest the signed metadata lists, so this install fails unless it lists these bytes.
  rpm --root "$installroot" -i "$root/rpmbuild/RPMS/$arch/cotal-1.0.0-1.$arch.rpm"
  rpm_source kept "$arch"
  dnf -y "$@" --setopt="system_cachedir=$root/kept-cache" upgrade cotal
  test "$(rpm --root "$installroot" -q --queryformat '%{VERSION}' cotal)" = 1.0.1
  rpm --root "$installroot" -e cotal
  printf '%s\n' 'PASS: a rebuild keeps the published package signed by the pinned key, and DNF installs it from the new metadata'
  cp "$root/rpmbuild/RPMS/$arch/cotal-1.0.0-1.$arch.rpm" "$root/other/$name"
  rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${COTAL_LINUX_REPO_SIGNING_FINGERPRINT}!" --resign "$root/other/$name" > /dev/null
  rpmkeys --dbpath "$root/rpmdb" --define '_pkgverify_level signature' --checksig "$root/other/$name" > /dev/null \
    || { printf '%s\n' 'FAIL: control: the other package is not signed by the pinned key' >&2; exit 1; }
  if kept_build "$root/other" "$root/other-build" > "$root/other.log" 2>&1; then
    printf '%s\n' 'FAIL: a rebuild kept a published package with other contents' >&2; exit 1
  fi
  grep -Fx "The published $name is another package than this one. Nothing was built." "$root/other.log"
  [[ ! -e $root/other-build ]]
  cp "$root/bad/rpm/$arch/$signed" "$root/unsigned/$name"
  local signed_elsewhere fresh
  signed_elsewhere=$(digest_pair "$root/unsigned/$name")
  fresh=$(digest_pair "$package")
  [[ $signed_elsewhere == "$fresh" ]] \
    || { printf '%s\n' 'FAIL: control: the package signed by another key has other contents' >&2; exit 1; }
  if kept_build "$root/unsigned" "$root/unsigned-build" > "$root/unsigned.log" 2>&1; then
    printf '%s\n' 'FAIL: a rebuild kept a published package signed by another key' >&2; exit 1
  fi
  grep -Fx "The published $name is not signed by the pinned key. Nothing was built." "$root/unsigned.log"
  [[ ! -e $root/unsigned-build ]]
  printf '%s\n' 'PASS: a rebuild refuses a published package with other contents or another signer, and builds nothing'
  two_key_pin_refused "$package" "$arch" "$name"
  published_path_refused "$package"
}

# rpmkeys trusts every key in the pinned file, so a second key there would let its signer's package be kept. The build
# refuses such a file before it reads any package.
two_key_pin_refused() {
  local package=$1 arch=$2 name=$3 two=$root/two-pinned.asc
  { cat "$root/cotal.asc"; GNUPGHOME="$root/wrong" gpg --batch --armor --export "$wrong"; } > "$two"
  [[ $(gpg --batch --with-colons --show-keys "$two" | awk -F: '$1 == "pub"' | wc -l) == 2 ]] \
    || { printf '%s\n' 'FAIL: control: the two-key pin does not hold two public keys' >&2; exit 1; }
  mkdir "$root/two-rpmdb" "$root/two-candidate" "$root/two-empty"
  rpmkeys --dbpath "$root/two-rpmdb" --import "$two"
  cp "$root/bad/rpm/$arch/$signed" "$root/two-candidate/$name"
  rpmkeys --dbpath "$root/two-rpmdb" --define '_pkgverify_level signature' --checksig "$root/two-candidate/$name" > /dev/null \
    || { printf '%s\n' 'FAIL: control: an rpmdb holding the two-key pin refuses the second signer' >&2; exit 1; }
  local candidate fresh
  candidate=$(digest_pair "$root/two-candidate/$name")
  fresh=$(digest_pair "$package")
  [[ $candidate == "$fresh" ]] || { printf '%s\n' 'FAIL: control: the second signer signed other contents' >&2; exit 1; }
  local dir
  for dir in two-candidate two-empty; do
    if COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$root/$dir COTAL_LINUX_REPOSITORY_PINNED_KEY=$two \
      bash "$builder" "$root/$dir-build" "$package" > "$root/$dir.log" 2>&1; then
      printf 'FAIL: a two-key pin built a repository from %s\n' "$dir" >&2; exit 1
    fi
    grep -Fx 'The pinned key file must hold exactly one public key.' "$root/$dir.log"
    [[ ! -e $root/$dir-build ]] || { printf 'FAIL: a refused build left %s-build\n' "$dir" >&2; exit 1; }
  done
  printf '%s\n' 'PASS: a pinned key file with a second key is refused before any package, which that key would otherwise let in'
}

# Reconciling with the release needs the fetched packages; a path that is not a directory is refused, not read as empty.
# Unreadable directories are refused too, but have no case here: these checks run as root, which reads a mode-000 directory.
published_path_refused() {
  local package=$1 path
  mkdir "$root/published-empty"
  COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$root/published-empty COTAL_LINUX_REPOSITORY_PINNED_KEY=$root/cotal.asc \
    bash "$builder" "$root/published-empty-build" "$package" > /dev/null \
    || { printf '%s\n' 'FAIL: control: an empty published directory does not build' >&2; exit 1; }
  printf 'not a directory\n' > "$root/published-file"
  for path in "$root/published-missing" "$root/published-file"; do
    if COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$path COTAL_LINUX_REPOSITORY_PINNED_KEY=$root/cotal.asc \
      bash "$builder" "$path-build" "$package" > "$path.log" 2>&1; then
      printf 'FAIL: a published path that is not a directory built: %s\n' "$path" >&2; exit 1
    fi
    grep -Fx "The published packages directory is not a readable directory: $path" "$path.log"
    [[ ! -e $path-build ]] || { printf 'FAIL: a refused build left %s-build\n' "$path" >&2; exit 1; }
  done
  printf '%s\n' 'PASS: a published path that is missing or a file is refused, and an empty directory builds'
}

# A deployment replaces every file in one step, but a reader makes two requests: its repomd.xml can be from one deployment and
# the signature from the other. DNF must refuse that pair, and read the repository again once the two belong together.
mismatched_pair_refused() {
  local package=$1 arch=$2 window=$root/window/rpm/$2/repodata
  shift 2
  sleep 1
  bash "$builder" "$root/next" "$package"
  cp -a "$root/next" "$root/window"
  cmp -s "$root/good/rpm/$arch/repodata/repomd.xml" "$window/repomd.xml" \
    && { printf '%s\n' 'FAIL: control: the next build has the same repomd.xml, so there is no mismatched pair' >&2; exit 1; }
  rpm_source next "$arch"
  dnf -y "$@" --setopt="system_cachedir=$root/next-cache" makecache --repo cotal-test < /dev/null > /dev/null 2>&1 \
    || { printf '%s\n' 'FAIL: control: DNF refused the next repository with its own signature' >&2; exit 1; }
  cp "$root/good/rpm/$arch/repodata/repomd.xml.asc" "$window/repomd.xml.asc"
  rpm_source window "$arch"
  if dnf -y "$@" --setopt="system_cachedir=$root/window-cache" makecache --repo cotal-test > "$root/window.log" 2>&1; then
    printf '%s\n' 'FAIL: DNF accepted a repomd.xml beside the previous signature' >&2; exit 1
  fi
  grep -Fi 'repomd.xml GPG signature verification error' "$root/window.log"
  cp "$root/next/rpm/$arch/repodata/repomd.xml.asc" "$window/repomd.xml.asc"
  dnf -y "$@" --setopt="system_cachedir=$root/window-cache" makecache --repo cotal-test
  printf '%s\n' 'PASS: DNF refuses a repomd.xml beside the previous signature, and reads it once its own signature lands'
}

# rpmkeys --checksig checks only digests unless asked for the signature level, so an unsigned package passes it. Every check
# here and in the refresh that decides whether a package is signed asks for that level, and an unsigned package is refused.
unsigned_rpm_refused() {
  local unsigned=$1 script line
  rpmkeys --dbpath "$root/rpmdb" --checksig "$unsigned" > /dev/null 2>&1 \
    || { printf '%s\n' 'FAIL: control: the digest-level check should pass an unsigned RPM' >&2; exit 1; }
  if rpmkeys --dbpath "$root/rpmdb" --define '_pkgverify_level signature' --checksig "$unsigned" > /dev/null 2>&1; then
    printf '%s\n' 'FAIL: an unsigned RPM passed the signature-level check' >&2; exit 1
  fi
  for script in "$0" "${builder%/*}/refresh-linux-repository.sh"; do
    while IFS= read -r line; do
      [[ $line == *"--define '_pkgverify_level signature'"* ]] \
        || { printf 'FAIL: %s checks a signature at the digest level: %s\n' "${script##*/}" "${line#"${line%%[![:space:]]*}"}" >&2; exit 1; }
    done < <(grep -E '^[[:space:]]*(if )?rpmkeys .*--checksig "\$(root/(good|bad)/rpm|work/pool\.rpm)' "$script")
  done
  printf '%s\n' 'PASS: an unsigned RPM is refused, and every signature check asks for the signature level'
}

rpm_source() {
  printf '[cotal-test]\nname=Cotal Test\nbaseurl=file://%s/%s/rpm/%s\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s/cotal.asc\nskip_if_unavailable=0\n' "$root" "$1" "$2" "$root" > "$root/repos/cotal.repo"
}

# The pinned key and the signing subkey are read whole: a second key block or a second secret primary is refused, never
# skipped because only the first record was read.
key_pinning_check() {
  local scripts=${builder%/*} home=$root/pinning primary sub
  mkdir -m 700 "$home" "$home/import"
  gpg --homedir "$home" --batch --passphrase '' --quick-generate-key 'Cotal Pinning Test <pin@example.invalid>' ed25519 cert 1d
  primary=$(gpg --homedir "$home" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')
  gpg --homedir "$home" --batch --passphrase '' --quick-add-key "$primary" ed25519 sign 1d
  sub=$(gpg --homedir "$home" --batch --with-colons --list-secret-keys | awk -F: '$1 == "ssb" { s = 1; next } s && $1 == "fpr" { print $10; exit }')
  gpg --homedir "$home" --batch --armor --export "$primary" > "$root/pin.asc"
  gpg --homedir "$home" --batch --armor --export-secret-subkeys "$sub!" > "$root/sub.asc"
  { cat "$root/pin.asc"; cat "$root/cotal.asc"; } > "$root/two-keys.asc"
  { cat "$root/sub.asc"; GNUPGHOME="$root/wrong" gpg --batch --armor --export-secret-keys "$wrong"; } > "$root/two-secrets.asc"

  subkey_check() { local dir; dir=$(mktemp -d -p "$root"); chmod 700 "$dir"; GNUPGHOME=$dir bash "$scripts/check-linux-signing-subkey.sh" "$1" "$sub" < "$2"; }
  subkey_check "$root/pin.asc" "$root/sub.asc" > /dev/null || { printf '%s\n' 'FAIL: control: the signing subkey of the pinned key is refused' >&2; exit 1; }
  if subkey_check "$root/two-keys.asc" "$root/sub.asc" > /dev/null 2>&1; then printf '%s\n' 'FAIL: a pinned file holding two keys passed the subkey check' >&2; exit 1; fi
  if subkey_check "$root/pin.asc" "$root/two-secrets.asc" > /dev/null 2>&1; then printf '%s\n' 'FAIL: an import holding a second secret primary passed the subkey check' >&2; exit 1; fi
  printf '%s\n' 'PASS: the subkey check refuses a two-key pinned file and a second secret primary'
  package_key_check "$sub"
}

# The key the package carries, checked as the package job's gate checks it (check-linux-package-key.sh): exactly one public
# key, no secret material, holding the signing subkey.
package_key_check() {
  local sub=$1 check=${builder%/*}/check-linux-package-key.sh
  [[ -f $check ]] || { printf '%s\n' 'FAIL: the package job has no package key check' >&2; exit 1; }
  bash "$check" "$root/pin.asc" "$sub" > /dev/null || { printf '%s\n' 'FAIL: control: one key holding the signing subkey is refused' >&2; exit 1; }
  if bash "$check" "$root/two-keys.asc" "$sub" > /dev/null 2>&1; then printf '%s\n' 'FAIL: the package key accepts two key blocks' >&2; exit 1; fi
  if bash "$check" "$root/sub.asc" "$sub" > /dev/null 2>&1; then printf '%s\n' 'FAIL: the package key accepts secret key material' >&2; exit 1; fi
  if bash "$check" "$root/cotal.asc" "$sub" > /dev/null 2>&1; then printf '%s\n' 'FAIL: the package key accepts a key without the signing subkey' >&2; exit 1; fi
  printf '%s\n' 'PASS: the package key is exactly one public key holding the signing subkey'
}

# The key a person makes for the real repository (create-linux-repository-key.sh), made here with a throwaway passphrase. The
# script checks its own files with the release's checks. This holds the rest: what it prints and leaves behind, what it refuses,
# that the encrypted backup opens only with the passphrase, and that this system's package manager accepts what the subkey signs.
created_key_check() {
  local script=${builder%/*}/create-linux-repository-key.sh out=$root/created log=$root/created.log home=$root/created-home
  local passphrase='  only for  this disposable check  ' before sums sub primary answer line
  no() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
  left() { find /dev/shm "${TMPDIR:-/tmp}" -mindepth 1 -maxdepth 1 | sort; }
  create() { printf '%s\n' "$1" | bash "$script" "${@:2}"; }
  private_files() { [[ $(cd "$1" && stat -c '%a %n' . *) == $'700 .\n600 primary-backup.asc\n600 public-key.asc\n600 signing-subkey.asc' ]]; }

  before=$(left)
  create "$passphrase" "$out" > "$log" 2>&1 || { cat "$log" >&2; no 'the key was not made'; }
  [[ $(left) == "$before" ]] || no 'making the key left a temporary folder behind'
  private_files "$out" || no 'the folder does not hold exactly the three private files'
  if grep -Fq "${passphrase// /}" <<< "$(tr -d ' ' < "$log")" || grep -q 'PRIVATE KEY' "$log"; then no 'the script printed a secret'; fi
  sub=$(awk '/^Signing fingerprint: / { print $3 }' "$log")
  primary=$(gpg --batch --with-colons --show-keys "$out/public-key.asc" | awk -F: '$1 == "fpr" && !seen++ { print $10 }')
  [[ $sub =~ ^[0-9A-F]{40}$ && $primary =~ ^[0-9A-F]{40}$ && $sub != "$primary" ]] || no 'the printed fingerprint does not name a subkey'
  [[ -z $(gpg --batch --with-colons --show-keys "$out/public-key.asc" | awk -F: '($1 == "pub" || $1 == "sub") && $7 != ""') ]] || no 'the key expires'
  printf '%s\n' 'PASS: the repository key is three private files, no secret is printed and nothing is left behind'

  sums=$(cd "$out" && sha256sum *)
  # Each line: the passphrase, then a part of the reason the script gives.
  while IFS='|' read -r line answer; do
    if create "$line" "$root/refused" > "$root/refused.log" 2>&1; then no "a passphrase was accepted that should give: $answer"; fi
    grep -Fq "$answer" "$root/refused.log" || no "a refused passphrase does not give: $answer"
    [[ ! -e $root/refused ]] || no 'a refused passphrase left a folder'
  done <<< $'fifteen letters|at least 16 characters\n|at least 16 characters\nééééééééé|Use only unaccented letters\nlong enough but naïve|Use only unaccented letters\nlong enough with a\ttab|Use only unaccented letters'
  if create "$passphrase" "$out" > "$root/again.log" 2>&1; then no 'a second run replaced an existing key'; fi
  grep -Fq 'already exists. Nothing was made.' "$root/again.log" || no 'the refused second run gives another reason'
  [[ $(cd "$out" && sha256sum *) == "$sums" ]] || no 'the refused second run changed the key'
  printf '%s\n' 'PASS: an existing folder and a short, accented or tabbed passphrase are refused, and the existing key is unchanged'

  mkdir -m 700 "$home" "$home/open" "$home/wrong"
  open_backup() { gpg --homedir "$home/$1" --batch --pinentry-mode loopback --passphrase-fd 3 --decrypt "$2" 3< <(printf '%s\n' "$3") < /dev/null; }
  # Another passphrase, and this one without its outer spaces or its double space: the spaces typed are part of it.
  while IFS= read -r line; do
    if open_backup wrong "$out/primary-backup.asc" "$line" > "$root/wrong-backup" 2> /dev/null; then no 'the backup opens with another passphrase'; fi
    [[ ! -s $root/wrong-backup ]] || no 'the backup gave text to another passphrase'
  done <<< $'not the passphrase of this key\nonly for  this disposable check\n  only for this disposable check  '
  open_backup open "$out/primary-backup.asc" "$passphrase" 2> /dev/null | gpg --homedir "$home/open" --batch --import
  answer=$(gpg --homedir "$home/open" --batch --with-colons --list-secret-keys | awk -F: '$1 == "sec" { stub = $15; next } $1 == "fpr" && !seen++ { print $10, stub }')
  [[ $answer == "$primary "* && $answer != *'#' ]] || no 'the backup does not hold the primary secret key'
  printf '%s\n' 'PASS: the backup opens only with the exact passphrase and holds the primary key'

  if [[ $kind == apt ]]; then typed_passphrase_check; fi
  signed_repository "$home/first" "$out/public-key.asc" "$sub" "$out/signing-subkey.asc" "$root/first-repo"
  accepts "$root/first-repo" "$out/public-key.asc" || no 'the made public key does not verify a repository signed with the made subkey'
  printf 'PASS: a repository signed with the made subkey verifies with the made public key (%s)\n' "$kind"
  changed_key_check
}

# On a terminal the passphrase is typed twice and not shown. script(1) gives the key script a terminal here.
typed_passphrase_check() {
  typed() { printf '%s\n%s\n' "$1" "$2" | script -qec "bash $script $3" /dev/null > "$3.log" 2>&1; }
  if typed "$passphrase" "$passphrase " "$root/typed-differently"; then no 'two different passphrases were accepted'; fi
  grep -Fq 'The two passphrases differ. Nothing was made.' "$root/typed-differently.log" || no 'two different passphrases give another reason'
  [[ ! -e $root/typed-differently ]] || no 'two different passphrases left a folder'
  typed "$passphrase" "$passphrase" "$root/typed" || no 'a passphrase typed twice was refused'
  open_backup open "$root/typed/primary-backup.asc" "$passphrase" > /dev/null 2>&1 || no 'the backup does not open with the passphrase as typed'
  printf '%s\n' 'PASS: on a terminal the passphrase is typed twice, a difference is refused, and its spaces are kept'
}

# signed_repository <home> <public key> <subkey fingerprint> <subkey file> <output>: what a release does with these files.
signed_repository() {
  local package=$root/cotal-new.deb
  if [[ $kind == rpm ]]; then package=$(printf '%s\n' "$root"/rpmbuild/RPMS/*/cotal-1.0.1-1.*.rpm); fi
  mkdir -m 700 "$1"
  GNUPGHOME=$1 bash "${builder%/*}/check-linux-signing-subkey.sh" "$2" "$3" < "$4"
  bash "${builder%/*}/check-linux-package-key.sh" "$2" "$3"
  GNUPGHOME=$1 COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$3 bash "$builder" "$5" "$package"
}

# accepts <repository> <public key>...: does a computer that got these public keys, in this order, accept the repository?
accepts() {
  local repository=$1 reader; shift
  reader=$(mktemp -d -p "$root"); chmod 700 "$reader"; mkdir "$reader/rpmdb"
  gpg --homedir "$reader" --batch --quiet --import "$@"
  if [[ $kind == apt ]]; then
    gpg --homedir "$reader" --batch --verify "$repository/apt/dists/stable/InRelease" \
      && gpg --homedir "$reader" --batch --verify "$repository/apt/dists/stable/Release.gpg" "$repository/apt/dists/stable/Release"
  else
    local key
    for key in "$@"; do rpmkeys --dbpath "$reader/rpmdb" --import "$key"; done
    rpmkeys --dbpath "$reader/rpmdb" --define '_pkgverify_level signature' --checksig "$repository"/rpm/*/packages/v1.0.1/cotal-1.0.1-1.*.signed.rpm \
      && gpg --homedir "$reader" --batch --verify "$repository"/rpm/*/repodata/repomd.xml.asc "$repository"/rpm/*/repodata/repomd.xml
  fi
}

# Changing the signing subkey, as desktop/README.md describes it. The new public key goes out in a release the old subkey signs.
# A computer that installed that release accepts the new subkey after it, and one that skipped it does not.
changed_key_check() {
  local next=$root/changed second
  if create 'not the passphrase of this key' "$next" "$out/primary-backup.asc" > "$root/changed.log" 2>&1; then no 'a new subkey was made without the backup passphrase'; fi
  grep -Fq 'The passphrase does not open that backup. Nothing was made.' "$root/changed.log" || no 'the refused backup gives another reason'
  create "$passphrase" "$next" "$out/primary-backup.asc" > "$root/changed.log" 2>&1 || { cat "$root/changed.log" >&2; no 'the new subkey was not made'; }
  private_files "$next" || no 'the changed key is not exactly three private files'
  second=$(awk '/^Signing fingerprint: / { print $3 }' "$root/changed.log")
  [[ $second =~ ^[0-9A-F]{40}$ && $second != "$sub" ]] || no 'the changed key names no new subkey'
  [[ $(gpg --batch --with-colons --show-keys "$next/public-key.asc" | awk -F: '$1 == "fpr" { print $10 }') == "$primary"$'\n'"$sub"$'\n'"$second" ]] \
    || no 'the changed public key does not hold the same primary, the old subkey and the new one'
  signed_repository "$home/carry" "$next/public-key.asc" "$sub" "$out/signing-subkey.asc" "$root/carry-repo"
  signed_repository "$home/second" "$next/public-key.asc" "$second" "$next/signing-subkey.asc" "$root/second-repo"
  accepts "$root/carry-repo" "$out/public-key.asc" || no 'an installed computer refuses the release that carries the changed public key'
  accepts "$root/second-repo" "$out/public-key.asc" "$next/public-key.asc" || no 'a computer that got the changed public key refuses the new subkey'
  if accepts "$root/second-repo" "$out/public-key.asc"; then no 'control: a computer with only the old public key accepts the new subkey'; fi
  printf 'PASS: a changed key reaches computers through a release the old subkey signs, and only those computers follow (%s)\n' "$kind"
}

case $kind in apt) apt_check ;; rpm) rpm_check ;; *) exit 2 ;; esac
key_pinning_check
created_key_check
printf 'PASS: %s upgraded the fixture through its pinned repository and refused a separately signed repository.\n' "$kind"
