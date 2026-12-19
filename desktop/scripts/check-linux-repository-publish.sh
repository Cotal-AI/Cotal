#!/usr/bin/env bash
# Run only inside a disposable Debian (apt) or Fedora (rpm) test container, as root, with no network credentials.
# Publishes repositories built by build-linux-repository.sh to a loopback stand-in for the R2 bucket, runs the
# publication plan in the workflow's order, and reads the result through APT or DNF over loopback HTTP:
#   check-linux-repository-publish.sh apt|rpm <build-linux-repository.sh>
set -euo pipefail
export LC_ALL=C
if ! systemd-detect-virt --container --quiet || (( EUID != 0 )); then
  printf '%s\n' 'Run this check as root inside a disposable Linux container.' >&2
  exit 2
fi
kind=$1
builder=$(realpath -e -- "$2")
here=$(dirname -- "$(realpath -- "$0")")
publish=$here/linux-repository-publish.sh
bucket=cotal-linux-packages
port=${LAB_PORT:-18431}
origin=http://127.0.0.1:$port
root=$(mktemp -d)
chmod 755 "$root"
passed=0
pass() { passed=$((passed + 1)); printf 'PASS %d: %s\n' "$passed" "$*"; }
die() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
expect_fail() { # description command...
  local description=$1; shift
  if "$@" > "$root/expected-failure.log" 2>&1; then die "$description succeeded"; fi
  sed 's/^/    /' "$root/expected-failure.log"
  pass "$description fails"
}

python3 "$here/linux-repository-lab-store.py" "$port" "$root/store" "$root/access.log" &
store_pid=$!
trap 'kill "$store_pid" 2>/dev/null; rm -rf -- "$root"' EXIT
for _ in $(seq 50); do curl -s -o /dev/null "$origin/" && break; sleep 0.1; done

make_key() {
  local home=$1 identity=$2
  mkdir -m 700 "$home"
  gpg --homedir "$home" --batch --passphrase '' --quick-generate-key "$identity" rsa2048 sign 1d > /dev/null 2>&1
  gpg --homedir "$home" --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" && !seen++ { print $10 }'
}
export GNUPGHOME=$root/signing
fingerprint=$(make_key "$GNUPGHOME" 'Cotal Repository Test <repo@example.invalid>')
export COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$fingerprint
gpg --batch --armor --export "$fingerprint" > "$root/cotal.asc"
gpg --batch --export-options export-minimal --export "$fingerprint" > "$root/cotal.gpg"
wrong=$(make_key "$root/wrong" 'Wrong Repository Test <wrong@example.invalid>')
gpg --homedir "$root/wrong" --batch --armor --export "$wrong" > "$root/wrong.asc"

# Runs a plan's wrangler lines against the stand-in, one phase after another, as the workflow's steps do.
run_plan() { # plan-dir
  local n line key file type cache
  for n in 1 2 3 4 5 6; do
    while IFS= read -r line; do
      [[ $line =~ ^r2\ object\ put\ $bucket/([^ ]+)\ --file=([^ ]+)\ --content-type=([^ ]+)\ --cache-control=([^ ]+)\ --remote$ ]] ||
        die "Unexpected wrangler line: $line"
      key=${BASH_REMATCH[1]} file=${BASH_REMATCH[2]} type=${BASH_REMATCH[3]} cache=${BASH_REMATCH[4]}
      curl -fsS -X PUT --data-binary "@$file" -H "Content-Type: $type" -H "Cache-Control: $cache" "$origin/$key" ||
        die "Upload failed: $key"
    done < "$1/phase-$n"
  done
}

# Every upload in a publication comes before its InRelease, and each repomd.xml directly before its signature.
check_order() { # first-line-of-access-log-for-this-publication
  local puts
  puts=$(tail -n +"$1" "$root/access.log" | awk '$1 == "PUT" { print $3 }')
  printf '%s\n' "$puts" | sed 's/^/    PUT /'
  [[ -n $puts ]] || die "Nothing was uploaded"
  if grep -qx 'apt/dists/stable/InRelease' <<< "$puts"; then
    [[ $(tail -n1 <<< "$puts") == apt/dists/stable/InRelease ]] || die "InRelease was not the last upload"
    awk '/^apt\/dists\/stable\/Release(\.gpg)?$/ { r++ } END { exit !(r == 2) }' <<< "$puts" ||
      die "Release and Release.gpg were not uploaded before InRelease"
  fi
  awk '
    /\/repodata\/repomd\.xml$/ { want = $0 ".asc"; next }
    want != "" { if ($0 != want) bad = 1; want = "" }
    END { exit (bad || want != "") }' <<< "$puts" || die "An RPM repomd.xml was not followed by its own signature"
}

publish_repo() { # staged-dir label
  local mark plan=$root/plan-$2
  mark=$(( $(wc -l < "$root/access.log" 2>/dev/null || echo 0) + 1 ))
  bash "$publish" plan "$1" "$origin" "$root/cotal.asc" "$fingerprint" "$bucket" "$plan"
  run_plan "$plan"
  check_order "$mark"
  VERIFY_ATTEMPTS=1 bash "$publish" verify "$origin" "$1" "$root/cotal.asc" "$fingerprint"
}

common_failures() { # staged-dir
  expect_fail 'Planning with no fingerprint' bash "$publish" plan "$1" "$origin" "$root/cotal.asc" '' "$bucket" "$root/p1"
  expect_fail 'Planning against a key with another fingerprint' \
    bash "$publish" plan "$1" "$origin" "$root/wrong.asc" "$fingerprint" "$bucket" "$root/p2"
  expect_fail 'Planning a repository signed by another key' \
    bash "$publish" plan "$root/bad" "$origin" "$root/cotal.asc" "$fingerprint" "$bucket" "$root/p3"
  expect_fail 'Planning with an origin that is not HTTPS or loopback' \
    bash "$publish" plan "$1" http://packages.cotal.ai "$root/cotal.asc" "$fingerprint" "$bucket" "$root/p4"
}

apt_check() {
  local arch v installroot=$root/installroot
  arch=$(dpkg --print-architecture)
  mkdir -p "$root/pkg/DEBIAN" "$root/pkg/usr/share/cotal-repo-test" "$root/lists" "$root/apt-cache/archives/partial" "$installroot/var/lib/dpkg"
  for v in 1.0.0 1.0.1 1.0.2; do
    printf 'Package: cotal\nVersion: %s\nArchitecture: %s\nMaintainer: Cotal Test <repo@example.invalid>\nDescription: Disposable repository test package\n' "$v" "$arch" > "$root/pkg/DEBIAN/control"
    printf '%s\n' "$v" > "$root/pkg/usr/share/cotal-repo-test/version"
    dpkg-deb --build --root-owner-group "$root/pkg" "$root/cotal-$v.deb" > /dev/null
  done
  printf 'Types: deb\nURIs: %s/apt\nSuites: stable\nComponents: main\nSigned-By: %s/cotal.gpg\n' "$origin" "$root" > "$root/cotal.sources"
  local -a apt_opts=(-o "Dir::Etc::sourcelist=$root/cotal.sources" -o Dir::Etc::sourceparts=- -o "Dir::State::lists=$root/lists"
    -o "Dir::Cache=$root/apt-cache" -o "Dir::State::status=$installroot/var/lib/dpkg/status" -o "DPkg::Options::=--root=$installroot"
    -o APT::Update::Error-Mode=any)
  installed() { dpkg-query --admindir="$installroot/var/lib/dpkg" -W -f='${Version}' cotal; }
  dpkg --root="$installroot" -i "$root/cotal-1.0.0.deb" > /dev/null

  bash "$builder" "$root/r1" "$root/cotal-1.0.1.deb" > /dev/null
  GNUPGHOME=$root/wrong COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$wrong bash "$builder" "$root/bad" "$root/cotal-1.0.1.deb" > /dev/null
  common_failures "$root/r1"
  publish_repo "$root/r1" r1
  pass 'Release 1 published: packages and indexes first, InRelease last, and the origin serves the signed files'
  curl -fsSI "$origin/apt/dists/stable/InRelease" | grep -i '^cache-control: public,max-age=60' > /dev/null
  curl -fsSI "$origin/apt/pool/$arch/cotal-1.0.1.deb" | grep -i '^cache-control: public,max-age=31536000,immutable' > /dev/null
  pass 'Cache rules: InRelease revalidates within a minute; packages are immutable'
  apt-get "${apt_opts[@]}" update
  apt-get "${apt_opts[@]}" -y --only-upgrade install cotal
  [[ $(installed) == 1.0.1 ]] || die "APT did not upgrade to 1.0.1 over loopback HTTP"
  pass 'APT upgraded 1.0.0 to 1.0.1 from the published repository over loopback HTTP'

  bash "$publish" plan "$root/r1" "$origin" "$root/cotal.asc" "$fingerprint" "$bucket" "$root/plan-r1-again"
  [[ ! -s $root/plan-r1-again/phase-1 && ! -s $root/plan-r1-again/phase-2 ]] || die "An unchanged package or hashed index was uploaded again"
  pass 'Publishing the same release again uploads no package or hashed index again'
  mkdir -p "$root/clash"
  cp -a "$root/r1/." "$root/clash/"
  cp "$root/cotal-1.0.2.deb" "$root/clash/apt/pool/$arch/cotal-1.0.1.deb"
  expect_fail 'Replacing a published package with different bytes' \
    bash "$publish" plan "$root/clash" "$origin" "$root/cotal.asc" "$fingerprint" "$bucket" "$root/p5"

  local old_index
  old_index=$(find "$root/r1/apt/dists/stable/main" -path '*/by-hash/SHA256/*' -print -quit)
  bash "$builder" "$root/r2" "$root/cotal-1.0.2.deb" > /dev/null
  publish_repo "$root/r2" r2
  curl -fsS -o /dev/null "$origin/apt/pool/$arch/cotal-1.0.1.deb"
  curl -fsS -o /dev/null "$origin/${old_index#"$root/r1/"}"
  pass 'Release 2 published; the package and hashed index that release 1 named are still served'
  apt-get "${apt_opts[@]}" update
  apt-get "${apt_opts[@]}" -y --only-upgrade install cotal
  [[ $(installed) == 1.0.2 ]] || die "APT did not upgrade to 1.0.2"
  pass 'APT upgraded to 1.0.2 after the second publication'

  # A missed refresh: the same signed metadata, 16 days older.
  local text
  text=$(gpg --batch --decrypt "$root/r2/apt/dists/stable/InRelease" 2>/dev/null)
  mkdir -p "$root/stale"
  awk -v d="$(date -Ru -d '16 days ago')" -v v="$(date -Ru -d '2 days ago')" '
    /^Date: / { print "Date: " d; next } /^Valid-Until: / { print "Valid-Until: " v; next } { print }' <<< "$text" > "$root/stale/Release"
  gpg --batch --yes --local-user "$fingerprint" --clearsign --output "$root/stale/InRelease" "$root/stale/Release"
  gpg --batch --yes --local-user "$fingerprint" --armor --detach-sign --output "$root/stale/Release.gpg" "$root/stale/Release"
  for f in Release Release.gpg InRelease; do
    curl -fsS -X PUT --data-binary "@$root/stale/$f" -H 'Cache-Control: public,max-age=60' "$origin/apt/dists/stable/$f"
  done
  dpkg --root="$installroot" -i "$root/cotal-1.0.1.deb" > /dev/null 2>&1 || true
  if apt-get "${apt_opts[@]}" update > "$root/expired.log" 2>&1; then die "APT accepted expired metadata"; fi
  grep -Ei 'Release file .* is expired' "$root/expired.log"
  expect_fail 'Checking what the origin serves while the metadata is expired' \
    env VERIFY_ATTEMPTS=1 bash "$publish" verify "$origin" "$root/stale" "$root/cotal.asc" "$fingerprint"
  pass 'APT refuses the expired metadata'

  expect_fail 'Refreshing without the secret key' env GNUPGHOME="$root/wrong" \
    bash "$publish" refresh "$origin" "$root/cotal.asc" "$fingerprint" "$bucket" "$root/p6"
  expect_fail 'Refreshing when the published InRelease is signed by another key' bash -c '
    gpg --homedir "$1/wrong" --batch --yes --local-user "$2" --clearsign --output "$1/forged" "$1/stale/Release"
    curl -fsS -X PUT --data-binary "@$1/forged" "$3/apt/dists/stable/InRelease"
    bash "$4" refresh "$3" "$1/cotal.asc" "$5" "$6" "$1/p7"' _ "$root" "$wrong" "$origin" "$publish" "$fingerprint" "$bucket"
  curl -fsS -X PUT --data-binary "@$root/stale/InRelease" -H 'Cache-Control: public,max-age=60' "$origin/apt/dists/stable/InRelease"

  local mark released expires
  mark=$(( $(wc -l < "$root/access.log") + 1 ))
  bash "$publish" refresh "$origin" "$root/cotal.asc" "$fingerprint" "$bucket" "$root/refresh"
  run_plan "$root/refresh"
  check_order "$mark"
  [[ $(tail -n +"$mark" "$root/access.log" | awk '$1 == "PUT" { print $3 }' | sort | tr '\n' ' ') ==
    'apt/dists/stable/InRelease apt/dists/stable/Release apt/dists/stable/Release.gpg ' ]] ||
    die "The refresh uploaded something other than Release, Release.gpg and InRelease"
  VERIFY_ATTEMPTS=1 bash "$publish" verify "$origin" "$root/refresh" "$root/cotal.asc" "$fingerprint"
  text=$(gpg --batch --decrypt "$root/refresh/apt/dists/stable/InRelease" 2>/dev/null)
  released=$(date -d "$(awk '/^Date: / { sub(/^Date: /, ""); print }' <<< "$text")" +%s)
  expires=$(date -d "$(awk '/^Valid-Until: / { sub(/^Valid-Until: /, ""); print }' <<< "$text")" +%s)
  (( expires - released == 1209600 )) || die "The refreshed Valid-Until is not 14 days after its Date"
  pass 'The refresh re-signed only Release, Release.gpg and InRelease, valid for 14 days'
  apt-get "${apt_opts[@]}" update
  apt-get "${apt_opts[@]}" -y --only-upgrade install cotal
  [[ $(installed) == 1.0.2 ]] || die "APT did not recover after the refresh"
  pass 'APT reads the repository again after the refresh, and upgrades 1.0.1 to 1.0.2'
}

rpm_check() {
  local arch v installroot=$root/installroot
  arch=$(rpm --eval '%{_arch}')
  cat > "$root/cotal.spec" <<'SPEC'
Name: cotal
Version: %{fixture_version}
Release: 1
Summary: Disposable repository test package
License: MIT
%description
A package for testing repository publication.
%install
mkdir -p %{buildroot}/usr/share/cotal-repo-test
echo %{fixture_version} > %{buildroot}/usr/share/cotal-repo-test/version
%files
/usr/share/cotal-repo-test/version
SPEC
  for v in 1.0.0 1.0.1 1.0.2; do
    rpmbuild --quiet --define "_topdir $root/rpmbuild" --define "fixture_version $v" -bb "$root/cotal.spec"
  done
  local rpms=$root/rpmbuild/RPMS/$arch
  bash "$builder" "$root/r1" "$rpms/cotal-1.0.1-1.$arch.rpm" > /dev/null
  GNUPGHOME=$root/wrong COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$wrong bash "$builder" "$root/bad" "$rpms/cotal-1.0.1-1.$arch.rpm" > /dev/null
  common_failures "$root/r1"
  publish_repo "$root/r1" r1
  pass 'Release 1 published: packages and hashed metadata first, then repomd.xml directly followed by its signature'
  curl -fsSI "$origin/rpm/$arch/repodata/repomd.xml" | grep -i '^cache-control: no-store' > /dev/null
  curl -fsSI "$origin/rpm/$arch/repodata/repomd.xml.asc" | grep -i '^cache-control: no-store' > /dev/null
  pass 'Cache rules: repomd.xml and its signature are never cached'
  mkdir -p "$root/repos" "$installroot"
  printf '[cotal-test]\nname=Cotal Test\nbaseurl=%s/rpm/%s\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s/cotal.asc\nskip_if_unavailable=0\n' \
    "$origin" "$arch" "$root" > "$root/repos/cotal.repo"
  rpm --root "$installroot" -i "$rpms/cotal-1.0.0-1.$arch.rpm"
  local -a dnf_opts=(--installroot "$installroot" --use-host-config --releasever "$(rpm -E '%fedora')" --setopt="reposdir=$root/repos")
  dnf -y "${dnf_opts[@]}" --setopt="system_cachedir=$root/cache1" upgrade cotal
  [[ $(rpm --root "$installroot" -q --queryformat '%{VERSION}' cotal) == 1.0.1 ]] || die "DNF did not upgrade to 1.0.1"
  pass 'DNF upgraded 1.0.0 to 1.0.1 from the published repository over loopback HTTP'

  local old_meta
  old_meta=$(find "$root/r1/rpm/$arch/repodata" -name '*-primary.xml*' -print -quit)
  bash "$builder" "$root/r2" "$rpms/cotal-1.0.2-1.$arch.rpm" > /dev/null
  publish_repo "$root/r2" r2
  curl -fsS -o /dev/null "$origin/rpm/$arch/cotal-1.0.1-1.$arch.rpm"
  curl -fsS -o /dev/null "$origin/${old_meta#"$root/r1/"}"
  pass 'Release 2 published; the package and metadata that release 1 named are still served'
  dnf -y "${dnf_opts[@]}" --setopt="system_cachedir=$root/cache2" upgrade cotal
  [[ $(rpm --root "$installroot" -q --queryformat '%{VERSION}' cotal) == 1.0.2 ]] || die "DNF did not upgrade to 1.0.2"
  pass 'DNF upgraded to 1.0.2 after the second publication'

  # The window that upload order cannot close: release 2's repomd.xml with release 1's signature.
  curl -fsS -X PUT --data-binary "@$root/r1/rpm/$arch/repodata/repomd.xml.asc" -H 'Cache-Control: no-store' \
    "$origin/rpm/$arch/repodata/repomd.xml.asc"
  if dnf -y "${dnf_opts[@]}" --setopt="system_cachedir=$root/cache3" makecache > "$root/window.log" 2>&1; then
    die "DNF accepted a repomd.xml with another release's signature"
  fi
  grep -Fi 'repomd.xml GPG signature verification error' "$root/window.log"
  curl -fsS -X PUT --data-binary "@$root/r2/rpm/$arch/repodata/repomd.xml.asc" -H 'Cache-Control: no-store' \
    "$origin/rpm/$arch/repodata/repomd.xml.asc"
  dnf -y "${dnf_opts[@]}" --setopt="system_cachedir=$root/cache4" makecache
  pass 'A mismatched repomd.xml pair is refused, not trusted, and the next read after the signature lands succeeds'
}

case $kind in apt) apt_check ;; rpm) rpm_check ;; *) exit 2 ;; esac
printf 'PASS: %s publication checks, %d passed\n' "$kind" "$passed"
