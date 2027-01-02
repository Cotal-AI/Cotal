#!/usr/bin/env bash
# Publishes fixture releases with the scripts the workflows run, and upgrades to them with the system's own package manager:
#   check-linux-repository-site.sh apt|rpm
# Run only inside a disposable container. linux-repository-standin.py stands in for the static host and the release downloads, and
# a `gh` on PATH for GitHub's release commands. The deployment itself is a copy here. With apt, a release holds both packages and
# the refresh runs too; with rpm it holds the RPM package, which DNF installs.
set -euo pipefail
export LC_ALL=C
if ! systemd-detect-virt --container --quiet || (( EUID != 0 )); then
  printf '%s\n' 'Run this check as root inside a disposable Linux container.' >&2
  exit 2
fi
kind=$1
[[ $kind == apt || $kind == rpm ]] || exit 2
scripts=$(realpath -- "$(dirname -- "$0")")
root=$(mktemp -d)
chmod 755 "$root"
server=
trap '[[ -z $server ]] || kill "$server" 2> /dev/null || :; rm -rf -- "$root"' EXIT
checks=0
pass() { checks=$(( checks + 1 )); printf 'PASS: %s\n' "$*"; }
no() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# refused <the sentence the script gives> <command>...
refused() {
  local sentence=$1; shift
  if "$@" > "$root/refused.log" 2>&1; then no "this was not refused: $sentence"; fi
  grep -Fq -- "$sentence" "$root/refused.log" || { cat "$root/refused.log" >&2; no "the refusal gives another reason than: $sentence"; }
}

make_key() {
  mkdir -m 700 "$1"
  gpg --homedir "$1" --batch --quiet --passphrase '' --quick-generate-key "$2" rsa2048 sign 1d
  gpg --homedir "$1" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !seen++ { print $10 }'
}
export GNUPGHOME=$root/signing COTAL_LINUX_REPO_SIGNING_FINGERPRINT
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(make_key "$GNUPGHOME" 'Cotal Site Test <site@example.invalid>')
wrong=$(make_key "$root/wrong" 'Wrong Site Test <wrong@example.invalid>')
pinned=$root/pinned.asc
gpg --batch --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > "$pinned"

mkdir "$root/releases" "$root/bin" "$root/empty-site"
printf 'Not found\n' > "$root/empty-site/404.html"
deploy() { ln -sfn -- "$1" "$root/live"; }
deploy "$root/empty-site"
python3 "$scripts/linux-repository-standin.py" "$root/live" "$root/releases" "$root/port" "$root/requests.log" &
server=$!
for _ in $(seq 100); do [[ -s $root/port ]] && break; sleep 0.1; done
[[ -s $root/port ]] || no 'control: the stand-in did not start'
address=http://127.0.0.1:$(cat "$root/port")
export GITHUB_REPOSITORY=example/cotal COTAL_LINUX_REPOSITORY_URL=$address COTAL_LINUX_REPOSITORY_RELEASES_URL=$address/releases/download COTAL_LINUX_REPOSITORY_WAIT=1

# The three release commands the scripts use. An upload refuses a name the release already holds, as gh does without --clobber.
export STANDIN_RELEASES=$root/releases
cat > "$root/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  "api repos/$GITHUB_REPOSITORY/releases/tags/"*)
    [[ $3 == --jq && -d $STANDIN_RELEASES/${2##*/} ]]
    for file in "$STANDIN_RELEASES/${2##*/}"/*; do jq -n --arg name "${file##*/}" --arg digest "sha256:$(sha256sum "$file" | cut -d' ' -f1)" '{$name, $digest}'; done \
      | jq -s '{assets: .}' | jq -r "$4" ;;
  'release upload')
    [[ $5 == --repo && $6 == "$GITHUB_REPOSITORY" && ! -e $STANDIN_RELEASES/$3/${4##*/} ]] || { echo 'asset under the same name already exists' >&2; exit 1; }
    cp -- "$4" "$STANDIN_RELEASES/$3/" ;;
  'release download')
    [[ $4 == --repo && $6 == --pattern && $8 == --dir ]]
    cp -- "$STANDIN_RELEASES/$3/$7" "$9/" ;;
  *) echo "unexpected: gh $1 $2" >&2; exit 1 ;;
esac
GH
chmod 755 "$root/bin/gh"
export PATH=$root/bin:$PATH

# fixture <version> <text> <directory>: the packages of one release, with <text> as their only content.
fixture() {
  local version=$1 text=$2 out=$3 arch pkg
  mkdir -p "$out"
  cat > "$root/cotal.spec" <<'SPEC'
Name: cotal
Version: %{fixture_version}
Release: 1
Summary: Disposable repository test package
License: MIT
%description
A package for testing the published repository.
%install
mkdir -p %{buildroot}/usr/share/cotal-repo-test
echo %{fixture_text} > %{buildroot}/usr/share/cotal-repo-test/version
%files
/usr/share/cotal-repo-test/version
SPEC
  rm -rf -- "$root/rpmbuild"
  rpmbuild --quiet --define "_topdir $root/rpmbuild" --define "fixture_version $version" --define "fixture_text $text" -bb "$root/cotal.spec" > "$root/rpmbuild.log" 2>&1 \
    || { cat "$root/rpmbuild.log" >&2; no "control: rpmbuild did not build $version"; }
  cp "$root"/rpmbuild/RPMS/*/cotal-*.rpm "$out/"
  [[ $kind == apt ]] || return 0
  arch=$(dpkg --print-architecture) pkg=$root/pkg
  rm -rf -- "$pkg"
  mkdir -p "$pkg/DEBIAN" "$pkg/usr/share/cotal-repo-test"
  chmod 755 "$pkg"
  printf 'Package: cotal\nVersion: %s\nArchitecture: %s\nMaintainer: Cotal Test <site@example.invalid>\nDescription: Disposable repository test package\n' "$version" "$arch" > "$pkg/DEBIAN/control"
  printf '%s\n' "$text" > "$pkg/usr/share/cotal-repo-test/version"
  dpkg-deb --build --root-owner-group "$pkg" "$out/cotal_${version}_$arch.deb" > /dev/null
}

# The steps of the publication job up to the deployment, for the release v<version>, in the run directory $root/<run>.
unsigned() { find "$root/packages/$1" -name '*.rpm'; }
prepare() {
  local version=$1 run=$root/$2 tag=v$1 rpm
  local -a packages
  rpm=$(unsigned "$version")
  packages=("$rpm")
  [[ $kind == rpm ]] || packages+=("$root/packages/$version"/*.deb)
  mkdir "$run"
  bash "$scripts/fetch-published-rpms.sh" "$run/published" "$tag" "$rpm" > "$run/fetch.log" || return 1
  COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS=$run/published COTAL_LINUX_REPOSITORY_PINNED_KEY=$pinned \
    bash "$scripts/build-linux-repository.sh" "$run/repository" "${packages[@]}" > "$run/build.log" 2>&1 || { cat "$run/build.log" >&2; return 1; }
  bash "$scripts/publish-linux-repository.sh" prepare "$run/repository" "$pinned" "$tag" "$run/site"
}
confirm() { bash "$scripts/publish-linux-repository.sh" confirm "$root/$1/repository" "$root/$1/site"; }
release() { # release <version>: build its packages and put them on the release, as the release job does.
  fixture "$1" "release $1" "$root/packages/$1"
  mkdir "$root/releases/v$1"
  cp "$root/packages/$1"/* "$root/releases/v$1/"
}

arch=$(rpm --eval '%{_arch}')
installroot=$root/installroot
if [[ $kind == apt ]]; then
  mkdir -p "$root/lists/partial" "$root/apt-cache/archives/partial" "$installroot/var/lib/dpkg"
  printf 'Types: deb\nURIs: %s/apt\nSuites: stable\nComponents: main\nSigned-By: %s\n' "$address" "$pinned" > "$root/cotal.sources"
  apt=(apt-get -o "Dir::Etc::sourcelist=$root/cotal.sources" -o Dir::Etc::sourceparts=- -o "Dir::State::lists=$root/lists" -o "Dir::Cache=$root/apt-cache"
    -o "Dir::State::status=$installroot/var/lib/dpkg/status" -o "DPkg::Options::=--root=$installroot" -o APT::Sandbox::User=root -o APT::Update::Error-Mode=any)
  install_first() { dpkg --root="$installroot" -i "$root/first"/*.deb > /dev/null; }
  installed() { dpkg-query --admindir="$installroot/var/lib/dpkg" -W -f='${Version}' cotal; }
  upgrade() { "${apt[@]}" update && "${apt[@]}" -y --only-upgrade install cotal; }
  served="apt/pool/$(dpkg --print-architecture)"
else
  mkdir -p "$installroot" "$root/repos"
  # metadata_expire=0 and not --refresh: before 5.4.8.0 DNF's --refresh expires nothing under a cache directory given on the command line.
  printf '[cotal-test]\nname=Cotal Test\nbaseurl=%s/rpm/%s\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s\nskip_if_unavailable=0\nmetadata_expire=0\n' "$address" "$arch" "$pinned" > "$root/repos/cotal.repo"
  install_first() { rpm --root "$installroot" -i "$root/first"/*.rpm; }
  installed() { rpm --root "$installroot" -q --queryformat '%{VERSION}' cotal; }
  upgrade() { dnf -y --installroot "$installroot" --use-host-config --releasever "$(rpm -E '%fedora')" --setopt="reposdir=$root/repos" --setopt="system_cachedir=$root/dnf-cache" upgrade cotal; }
  served="rpm/$arch/packages"
fi
fixture 1.0.0 first "$root/first"
install_first
[[ $(installed) == 1.0.0 ]] || no 'control: the first version is not installed'

# What the address serves, as the workflow asks before it signs anything.
parts=("rpm/$arch")
[[ $kind == rpm ]] || parts=(apt "${parts[@]}")
serves() { bash "$scripts/publish-linux-repository.sh" served "$pinned" "${parts[@]}"; }

# The first publication, on a site that holds nothing yet.
[[ $(serves) == '' ]] || no 'an address with no repository names a version'
COTAL_LINUX_REPOSITORY_REFRESH=true refused 'serves no repository, but one has been published there' serves
release 1.0.1
unsigned_sum=$(sha256sum "$(unsigned 1.0.1)" | cut -d' ' -f1)
prepare 1.0.1 first-run
signed_rpm=cotal-1.0.1-1.$arch.signed.rpm
[[ -f $root/releases/v1.0.1/$signed_rpm ]] || no 'the release did not get the signed RPM package'
[[ $(sha256sum "$root/releases/v1.0.1/cotal-1.0.1-1.$arch.rpm" | cut -d' ' -f1) == "$unsigned_sum" ]] || no "the release's own RPM package changed"
refused 'The published address does not serve the deployed' confirm first-run
pass 'the signed RPM package joins the release, its own package is unchanged, and an undeployed site is not confirmed'
deploy "$root/first-run/site"
confirm first-run
: > "$root/requests.log"
upgrade
[[ $(installed) == 1.0.1 ]] || no "$kind did not install 1.0.1"
grep -q "^302 /$served/v1.0.1/" "$root/requests.log" || no "control: the package request was not redirected"
grep -q '^200 /releases/download/v1.0.1/' "$root/requests.log" || no 'control: the package did not come from the release'
pass "$kind upgrades through the published address, and the package comes from the release"

# A run stopped after the upload starts again: it keeps the signed package the release holds.
kept_sum=$(sha256sum "$root/releases/v1.0.1/$signed_rpm" | cut -d' ' -f1)
sleep 1
prepare 1.0.1 again
grep -Fxq "Kept the published $signed_rpm." "$root/again/build.log" || no 'the second run did not keep the signed package'
[[ $(sha256sum "$root/releases/v1.0.1/$signed_rpm" | cut -d' ' -f1) == "$kept_sum" ]] || no 'the second run replaced the signed package'
deploy "$root/again/site"
confirm again
pass 'a second run keeps the signed package the release already holds'

# The next release. Its site still answers for the index files the previous signatures name.
by_checksum() { (cd "$1" && find . -type f \( -path '*/by-hash/*' -o -path './rpm/*/repodata/*-*' \) | sort); }
before=$(by_checksum "$root/again/repository")
[[ -n $before ]] || no 'control: the published repository names no file by checksum'
release 1.0.2
sleep 1
prepare 1.0.2 next
while IFS= read -r file; do cmp -s "$root/again/repository/$file" "$root/next/site/$file" || no "the next site dropped $file"; done <<< "$before"
[[ $(by_checksum "$root/next/repository") != "$before" ]] || no 'control: the next release names the same files by checksum'
deploy "$root/next/site"
confirm next
upgrade
[[ $(installed) == 1.0.2 ]] || no "$kind did not install 1.0.2"
pass "$kind follows the next release, and the previous index files stay for a computer that is still reading them"

# broken <name>: a copy of the published site in $root/<name>, deployed, for the caller to damage. The published one is put back after.
broken() { cp -a "$root/next/site" "$root/$1"; deploy "$root/$1"; }
[[ $(COTAL_LINUX_REPOSITORY_REFRESH=true serves) == 1.0.2 ]] || no 'the address does not name the version it serves'
broken no-repomd
rm "$root/no-repomd/rpm/$arch/repodata/repomd.xml"
refused "has rpm/$arch/repodata/repomd.xml.asc but not the signed index it belongs to" serves
if [[ $kind == apt ]]; then
  broken no-inrelease
  rm "$root/no-inrelease/apt/dists/stable/InRelease"
  refused 'has apt/dists/stable/Release but not the signed index it belongs to' serves
  broken no-apt
  rm -r "$root/no-apt/apt"
  refused "holds rpm/$arch, and this needs apt rpm/$arch" serves
  broken no-rpm
  rm -r "$root/no-rpm/rpm"
  refused "holds apt, and this needs apt rpm/$arch" serves
  broken two-versions
  cp -a "$root/again/site/apt/." "$root/two-versions/apt/"
  refused 'lists both Cotal 1.0.1 and Cotal 1.0.2' serves
  # Signed by the pinned key, and naming no package index.
  broken no-index
  dists=$root/no-index/apt/dists/stable
  sed -i '/^ [0-9a-f]* .* main\/binary-/d' "$dists/Release"
  gpg --batch --yes --local-user "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" --clearsign --output "$dists/InRelease" "$dists/Release"
  refused 'The published apt index does not list one Cotal version' serves
else
  # This release has no APT part, and deploying it would take away the one that is there.
  broken with-apt
  mkdir -p "$root/with-apt/apt/dists/stable"
  printf 'Origin: Cotal\n' > "$root/with-apt/apt/dists/stable/Release"
  refused 'has apt/dists/stable/Release but not the signed index it belongs to' serves
fi
deploy "$root/next/site"
pass 'the version served comes from the signed indexes, and a repository that is incomplete, contradicts itself or is gone is refused'

# What a publication refuses, each with nothing added to the release and no site written.
files() { (cd "$root/releases" && find . -type f -exec sha256sum {} + | sort -k 2); }
release 1.0.3
held=$(files)
publish_again() { bash "$scripts/publish-linux-repository.sh" prepare "$root/$1/repository" "$pinned" "$2" "$root/refused-site"; }
refused 'repository is not older than this one. Nothing was published.' publish_again again v1.0.1
refused 'is not a package of v1.0.3. Nothing was published.' publish_again next v1.0.3
GNUPGHOME=$root/wrong COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$wrong bash "$scripts/build-linux-repository.sh" "$root/wrong-repository" "$root/packages/1.0.1"/* > /dev/null 2>&1
mkdir "$root/wrong-site"
cp -a "$root/wrong-repository/." "$root/wrong-site/"
cp "$root/next/site/_redirects" "$root/next/site/404.html" "$root/wrong-site/"
deploy "$root/wrong-site"
refused 'does not verify with the pinned key. Nothing was published.' prepare 1.0.3 over-wrong
deploy "$root/next/site"
# An old release signed again now is newer by its date, so its version is what refuses it.
refused 'The published repository already serves Cotal 1.0.2, which is newer than v1.0.1. Nothing was published.' prepare 1.0.1 over-newer
[[ $(files) == "$held" && ! -e $root/refused-site && ! -e $root/over-wrong/site && ! -e $root/over-newer/site ]] || no 'a refused publication left something behind'
printf 'other bytes\n' > "$root/releases/v1.0.3/cotal-1.0.3-1.$arch.signed.rpm"
refused 'is not signed by the pinned key. Nothing was built.' prepare 1.0.3 over-other
rm "$root/releases/v1.0.3/cotal-1.0.3-1.$arch.signed.rpm"
pass 'a publication refuses a newer repository, the packages of another release, one signed by another key, and a foreign signed package'

# The refresh needs both packages, so it runs where the release has them.
refresh_check() {
  # redate <run> <days> <name>: the site of <run> as if it had been published that many days ago, in $root/<name>.
  redate() {
    local dists=$root/$3/apt/dists/stable
    cp -a "$root/$1/site" "$root/$3"
    awk -v date="$(date -u -R -d "$2 days ago")" -v until="$(date -u -R -d "$(( 14 - $2 )) days")" '
      /^Date: / { print "Date: " date; next } /^Valid-Until: / { print "Valid-Until: " until; next } { print }' "$root/$1/site/apt/dists/stable/Release" > "$dists/Release"
    gpg --batch --yes --local-user "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" --clearsign --output "$dists/InRelease" "$dists/Release"
    gpg --batch --yes --armor --local-user "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" --detach-sign --output "$dists/Release.gpg" "$dists/Release"
  }
  refresh() { # refresh <mode> <work> [<packages of>]
    local -a packages=()
    if [[ $1 == check ]]; then mkdir "$root/$2"; packages=("$root/packages/$3"/*.deb "$root/packages/$3"/*.rpm); fi
    COTAL_LINUX_RELEASE_TAG=v1.0.2 bash "$scripts/refresh-linux-repository.sh" "$1" "$root/$2" "$pinned" "${packages[@]}"
  }
  [[ $(refresh check fresh 1.0.2 | tail -n 1) == refresh=false ]] || no 'a repository published now asks for a refresh'
  redate next 3 aged
  deploy "$root/aged"
  [[ $(refresh check due 1.0.2 | tail -n 1) == refresh=true ]] || no 'a repository published three days ago asks for no refresh'
  refresh extend due
  refused 'The published address does not serve the deployed' refresh confirm due
  deploy "$root/due/site"
  refresh confirm due
  local changed
  changed=$(cd "$root/due/site" && find . -type f | sort | while IFS= read -r file; do cmp -s "$file" "$root/aged/$file" || printf '%s ' "$file"; done)
  [[ $changed == './apt/dists/stable/InRelease ./apt/dists/stable/Release ./apt/dists/stable/Release.gpg ' ]] || no "the refresh changed: $changed"
  [[ $(diff "$root/aged/apt/dists/stable/Release" "$root/due/site/apt/dists/stable/Release" | sed -n 's/^> \([^:]*\):.*/\1/p' | sort | tr '\n' ' ') == 'Date Valid-Until ' ]] \
    || no 'the refresh changed more than the dates'
  "${apt[@]}" update
  [[ $(refresh check renewed 1.0.2 | tail -n 1) == refresh=false ]] || no 'a refreshed repository asks for a refresh again'
  pass 'a refresh changes only the dates and their signatures, and APT reads the refreshed repository'

  redate next 16 expired
  deploy "$root/expired"
  refused 'The published Release has expired. Nothing was re-signed' refresh check expired-work 1.0.2
  [[ $(COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=true refresh check allowed 1.0.2 | tail -n 1) == refresh=true ]] || no 'an allowed expired repository asks for no refresh'
  pass 'an expired repository is refused until an operator allows it'

  deploy "$root/next/site"
  fixture 1.0.2 'other contents' "$root/packages/other-deb"
  cp "$root/packages/1.0.2"/*.rpm "$root/packages/other-deb/"
  refused 'The published Packages lists another package than the release. Nothing was re-signed.' refresh check other-deb-work other-deb
  fixture 1.0.2 'other contents' "$root/packages/other-rpm"
  cp "$root/packages/1.0.2"/*.deb "$root/packages/other-rpm/"
  refused 'The published RPM package is not the released one. Nothing was re-signed.' refresh check other-rpm-work other-rpm
  refused 'The repository serves Cotal 1.0.1, not the released v1.0.2.' serves_previous
  deploy "$root/next/site"
  pass 'a refresh refuses a repository that serves another package than the release, or another version'
}
serves_previous() { deploy "$root/again/site"; refresh check previous-work 1.0.2; }
if [[ $kind == apt ]]; then refresh_check; expected=9; else expected=6; fi
(( checks == expected )) || no "$checks of $expected checks ran"
printf 'PASS: %s checks of the published repository with %s\n' "$checks" "$kind"
