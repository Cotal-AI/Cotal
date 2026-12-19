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
  bash "$builder" "$root/good" "$package"
  GNUPGHOME="$root/wrong" COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$wrong bash "$builder" "$root/bad" "$package"
  mkdir "$root/repos" "$root/rpmdb"
  rpmkeys --dbpath "$root/rpmdb" --import "$root/cotal.asc"
  rpmkeys --dbpath "$root/rpmdb" --checksig "$root/good/rpm/$arch/${package##*/}"
  if rpmkeys --dbpath "$root/rpmdb" --checksig "$root/bad/rpm/$arch/${package##*/}"; then exit 1; fi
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
  rpm --root "$installroot" -e cotal
}

rpm_source() {
  printf '[cotal-test]\nname=Cotal Test\nbaseurl=file://%s/%s/rpm/%s\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s/cotal.asc\nskip_if_unavailable=0\n' "$root" "$1" "$2" "$root" > "$root/repos/cotal.repo"
}

case $kind in apt) apt_check ;; rpm) rpm_check ;; *) exit 2 ;; esac
printf 'PASS: %s upgraded the fixture through its pinned repository and refused a separately signed repository.\n' "$kind"
