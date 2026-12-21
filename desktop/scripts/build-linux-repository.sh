#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 022

usage() {
  printf 'Usage: %s <new-output-directory> <package.deb|package.rpm>...\n' "$0" >&2
  printf 'Set COTAL_LINUX_REPO_SIGNING_FINGERPRINT to the full OpenPGP fingerprint in GNUPGHOME.\n' >&2
  exit 2
}

fail() { printf '%s\n' "$*" >&2; exit 1; }

(( $# >= 2 )) || usage
output=$1
shift
fingerprint=${COTAL_LINUX_REPO_SIGNING_FINGERPRINT:-}
[[ $fingerprint =~ ^[[:xdigit:]]{40}$ ]] || usage
[[ ! -e $output && ! -L $output ]] || fail "Repository output already exists: $output"

inputs=()
for input in "$@"; do
  [[ -f $input ]] || fail "Package not found: $input"
  inputs+=("$(realpath -- "$input")")
done

stage=$(mktemp -d -- "$(dirname -- "$output")/.cotal-repository.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
chmod 755 "$stage"

add_deb() {
  local file=$1 name arch
  name=$(dpkg-deb -f "$file" Package)
  arch=$(dpkg-deb -f "$file" Architecture)
  [[ $name == cotal ]] || fail "Unexpected Debian package: $name"
  case $arch in amd64|arm64) ;; *) fail "Unsupported Debian package architecture: $arch" ;; esac
  add_package "$file" "apt/pool/$arch"
}

add_rpm() {
  local file=$1 name arch dest
  name=$(rpm -qp --queryformat '%{NAME}' "$file")
  arch=$(rpm -qp --queryformat '%{ARCH}' "$file")
  [[ $name == cotal ]] || fail "Unexpected RPM package: $name"
  case $arch in x86_64|aarch64) ;; *) fail "Unsupported RPM package architecture: $arch" ;; esac
  add_package "$file" "rpm/$arch"
  dest="$stage/rpm/$arch/${file##*/}"
  rpmsign --define "__gpg $(command -v gpg)" --define "_gpg_name ${fingerprint}!" --resign "$dest"
}

add_package() {
  local file=$1 dir="$stage/$2" dest
  dest="$dir/${file##*/}"
  mkdir -p -- "$dir"
  [[ ! -e $dest ]] || fail "Duplicate repository package: ${file##*/}"
  install -m 644 -- "$file" "$dest"
}

build_apt() (
  cd "$stage/apt"
  local arch dir index hash sum alg release=dists/stable/Release
  local -a arches=()
  for dir in pool/*; do
    arch=${dir##*/}
    arches+=("$arch")
    index="dists/stable/main/binary-$arch"
    mkdir -p "$index"
    apt-ftparchive packages "$dir" > "$index/Packages"
    gzip -n -c "$index/Packages" > "$index/Packages.gz"
    for alg in SHA256 SHA512; do
      mkdir -p "$index/by-hash/$alg"
      for hash in Packages Packages.gz; do
        sum=$("${alg,,}sum" "$index/$hash")
        ln "$index/$hash" "$index/by-hash/$alg/${sum%% *}"
      done
    done
  done
  printf 'Valid-Until: %s\n' "$(date -u -d '+14 days' -R)" > Release
  apt-ftparchive -o APT::FTPArchive::Release::Origin=Cotal -o APT::FTPArchive::Release::Label=Cotal \
    -o APT::FTPArchive::Release::Suite=stable -o APT::FTPArchive::Release::Codename=stable \
    -o "APT::FTPArchive::Release::Architectures=${arches[*]}" -o APT::FTPArchive::Release::Components=main \
    -o APT::FTPArchive::Release::Acquire-By-Hash=yes release dists/stable >> Release
  mv -- Release "$release"
  gpg --batch --local-user "${fingerprint}!" --output "${release%/*}/InRelease" --clearsign "$release"
  sign_detached "$release" "$release.gpg"
)

sign_detached() {
  gpg --batch --local-user "${fingerprint}!" --armor --output "$2" --detach-sign "$1"
}

for file in "${inputs[@]}"; do
  case $file in
    *.deb) add_deb "$file" ;;
    *.rpm) add_rpm "$file" ;;
    *) fail "Not a Debian or RPM package: $file" ;;
  esac
done
if [[ -d $stage/apt ]]; then build_apt; fi
if [[ -d $stage/rpm ]]; then
  for dir in "$stage/rpm/"*; do
    createrepo_c "$dir"
    sign_detached "$dir/repodata/repomd.xml" "$dir/repodata/repomd.xml.asc"
  done
fi
mv -Tn -- "$stage" "$output"
[[ ! -e $stage ]] || fail "Repository output already exists: $output"
trap - EXIT
