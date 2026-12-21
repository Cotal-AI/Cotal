#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 022

usage() {
  printf 'Usage: %s <new-output-directory> <package.deb|package.rpm>...\n' "$0" >&2
  printf 'Set COTAL_LINUX_REPO_SIGNING_FINGERPRINT to the full OpenPGP fingerprint in GNUPGHOME.\n' >&2
  printf 'To keep RPM packages a bucket already holds, set COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS to their directory and\n' >&2
  printf 'COTAL_LINUX_REPOSITORY_PINNED_KEY to the pinned public key, both or neither.\n' >&2
  exit 2
}

fail() { printf '%s\n' "$*" >&2; exit 1; }

(( $# >= 2 )) || usage
output=$1
shift
fingerprint=${COTAL_LINUX_REPO_SIGNING_FINGERPRINT:-}
[[ $fingerprint =~ ^[[:xdigit:]]{40}$ ]] || usage
[[ ! -e $output && ! -L $output ]] || fail "Repository output already exists: $output"
published=${COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS:-}
pinned=${COTAL_LINUX_REPOSITORY_PINNED_KEY:-}
[[ -z $published && -z $pinned ]] || [[ -n $published && -f $pinned ]] || usage
if [[ -n $published ]]; then
  # rpmkeys imports every key in the file, so a second key there would count as pinned when a package is kept.
  [[ $(gpg --batch --with-colons --show-keys "$pinned" | awk -F: '$1 == "pub"' | wc -l) == 1 ]] \
    || fail 'The pinned key file must hold exactly one public key.'
  [[ -d $published && -r $published && -x $published ]] \
    || fail "The published packages directory is not a readable directory: $published"
fi

inputs=()
for input in "$@"; do
  [[ -f $input ]] || fail "Package not found: $input"
  inputs+=("$(realpath -- "$input")")
done

stage=$(mktemp -d -- "$(dirname -- "$output")/.cotal-repository.XXXXXXXX")
keys=$(mktemp -d)
trap 'rm -rf -- "$stage" "$keys"' EXIT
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
  keep_published "$dest"
}

# Signing stamps a new signature time, so a rebuilt package differs from the one an interrupted publication already put in
# the bucket, which never replaces an object. The published package is kept when it is the same package signed by the
# pinned key, and it enters the stage before the metadata is generated, so the metadata lists its bytes.
keep_published() {
  local fresh=$1 kept name=${1##*/} kept_digests fresh_digests
  [[ -n $published ]] || return 0
  kept=$published/$name
  [[ -f $kept ]] || return 0
  if [[ ! -d $keys/rpmdb ]]; then
    mkdir "$keys/rpmdb"
    rpmkeys --dbpath "$keys/rpmdb" --import "$pinned"
  fi
  rpmkeys --dbpath "$keys/rpmdb" --define '_pkgverify_level signature' --checksig "$kept" > /dev/null \
    || fail "The published $name is not signed by the pinned key. Nothing was built."
  kept_digests=$(digests_of "$kept")
  fresh_digests=$(digests_of "$fresh")
  [[ $kept_digests == "$fresh_digests" ]] || fail "The published $name is another package than this one. Nothing was built."
  install -m 644 -- "$kept" "$fresh"
  printf 'Kept the published %s.\n' "$name"
}

# "<header sha256> <payload sha256>", which signing does not change. RPM 6 names the payload digest PAYLOADSHA256 and has no
# PAYLOADDIGEST, and it answers a query for an unknown tag with empty output and success, so the tag is chosen from the ones
# this rpm lists and the answer must hold two digests.
digests_of() {
  local tags payload answer
  tags=$(rpm --querytags)
  if grep -qx PAYLOADSHA256 <<< "$tags"; then payload=PAYLOADSHA256
  elif grep -qx PAYLOADDIGEST <<< "$tags"; then payload=PAYLOADDIGEST
  else fail "Cannot read the digests of ${1##*/}. Nothing was built."
  fi
  answer=$(rpm -qp --nosignature --queryformat "%{SHA256HEADER} %{$payload}" "$1") || answer=
  [[ $answer =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ ]] || fail "Cannot read the digests of ${1##*/}. Nothing was built."
  printf '%s\n' "$answer"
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
rm -rf -- "$keys"
trap - EXIT
