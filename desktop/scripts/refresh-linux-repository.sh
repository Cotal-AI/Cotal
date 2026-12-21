#!/usr/bin/env bash
# Keep the published Linux repository's APT metadata valid without changing what it serves.
#
#   check <work-dir> <pinned-public-key.asc> <release.deb> <release.rpm>
#     Verifies the bucket against the last released packages, those of the GitHub Latest tag in COTAL_LINUX_RELEASE_TAG: the
#     signed index serves that version, the signed APT and RPM metadata verify with the pinned key,
#     list exactly these packages by digest, and the pool holds those bytes. Then prints refresh=true when less than the
#     margin of validity is left, refresh=false otherwise. Any mismatch, or metadata already expired, stops the run, except
#     that COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=true lets expired metadata through to every other check and then refresh=true.
#   extend <work-dir> <pinned-public-key.asc>
#     Re-signs the Release that check verified with a new Date and Valid-Until and nothing else changed, using the signing
#     subkey in GNUPGHOME, and writes Release, Release.gpg and InRelease last, each read back. RPM metadata has no expiry and
#     is not touched. Nothing is deleted.
set -euo pipefail
export LC_ALL=C

VALIDITY_SECONDS=$(( 14 * 86400 ))
# Refresh once less than 13 days remain, so every scheduled run more than a day after a refresh extends it. The schedule runs
# on Tuesday and Friday, 3 and 4 days apart: one missed run leaves a gap of at most 7 days (7 days still valid), two missed
# runs in a row at most 11 days (3 days still valid). A once-weekly run could not miss one: its gap would be the 14 days.
MARGIN_SECONDS=$(( 13 * 86400 ))

fail() { printf '::error::%s\n' "$*" >&2; exit 1; }
RPM_DIGESTS_REFUSAL='Nothing was re-signed.'
source "$(dirname -- "${BASH_SOURCE[0]}")/rpm-digests.sh"
usage() {
  printf 'Usage: %s check <work-dir> <pinned-public-key.asc> <release.deb> <release.rpm>\n' "$0" >&2
  printf '       %s extend <work-dir> <pinned-public-key.asc>\n' "$0" >&2
  exit 2
}
(( $# >= 3 )) || usage
mode=$1 work=$2 pinned=$3
bucket=${COTAL_LINUX_REPOSITORY_BUCKET:-}
endpoint=${COTAL_LINUX_REPOSITORY_ENDPOINT:-}
[[ -n $bucket && $endpoint == http*://* && -d $work ]] || usage
# Set to true only by an operator's dispatch; a scheduled run never sets it.
allow_expired=${COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED:-false}
[[ $allow_expired == true || $allow_expired == false ]] || fail 'COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED must be true or false.'
gpg --batch --yes --dearmor --output "$work/pinned.gpg" "$pinned"

s3() { aws --endpoint-url "$endpoint" s3api "$@"; }
fetch() { s3 get-object --bucket "$bucket" --key "$1" "$2" > /dev/null || fail "Could not read $1 from the bucket."; }
digest() { sha256sum -- "$1" | cut -d' ' -f1; }
field() { sed -n "s/^$1: //p" "$2" | head -n 1; }
seconds() { date -u -d "$1" +%s 2> /dev/null || fail "Unreadable time: $1"; }

# The signed APT Release, verified with the pinned key, and its dates: published no later than now, valid for 14 days from
# then, and not yet expired.
verify_release() {
  fetch apt/dists/stable/InRelease "$work/InRelease"
  gpgv --keyring "$work/pinned.gpg" --output "$work/Release" "$work/InRelease" 2> /dev/null \
    || fail 'The published InRelease does not verify with the pinned key. Nothing was re-signed.'
  local now date until
  now=$(date -u +%s) date=$(seconds "$(field Date "$work/Release")") until=$(seconds "$(field Valid-Until "$work/Release")")
  (( date <= now + 300 )) || fail 'The published Release is dated in the future. Nothing was re-signed.'
  (( until - date >= VALIDITY_SECONDS - 60 && until - date <= VALIDITY_SECONDS + 60 )) \
    || fail 'The published Release is not valid for 14 days from its date. Nothing was re-signed.'
  if (( until <= now )); then
    [[ $allow_expired == true ]] \
      || fail 'The published Release has expired. Nothing was re-signed; an operator must check the repository.'
    echo 'The published Release has expired; an operator allowed this run to re-sign it once every other check passes.'
  fi
  printf '%s\n' "$(( until - now ))" > "$work/remaining"
}

# The one Debian package the signed index lists is the released one, and the pool holds its bytes.
verify_apt() {
  local deb=$1 arch sum size name stanza listed served
  arch=$(dpkg-deb -f "$deb" Architecture)
  [[ $(field Architectures "$work/Release") == "$arch" ]] || fail "The published Release is not for $arch alone. Nothing was re-signed."
  listed=0
  while read -r sum size name; do
    [[ $name == "main/binary-$arch/Packages" ]] || continue
    fetch "apt/dists/stable/main/binary-$arch/by-hash/SHA256/$sum" "$work/Packages"
    [[ $(digest "$work/Packages") == "$sum" ]] || fail 'The published Packages does not match its signed digest. Nothing was re-signed.'
    listed=1
  done < <(awk '/^SHA256:/ { on = 1; next } /^[^ ]/ { on = 0 } on { print $1, $2, $3 }' "$work/Release")
  (( listed == 1 )) || fail "The published Release lists no Packages for $arch. Nothing was re-signed."
  stanza=$(grep -c '^Package: ' "$work/Packages" || :)
  [[ $stanza == 1 && $(field Package "$work/Packages") == cotal ]] || fail 'The published Packages does not list exactly the cotal package. Nothing was re-signed.'
  served=$(field Version "$work/Packages")
  [[ $served == "${tag#v}" ]] || fail "The repository serves Cotal $served, but GitHub Latest is $tag. Publish $tag to the repository first. Nothing was re-signed."
  [[ $(field SHA256 "$work/Packages") == "$(digest "$deb")" ]] || fail 'The published Packages lists another package than the release. Nothing was re-signed.'
  fetch "apt/$(field Filename "$work/Packages")" "$work/pool.deb"
  [[ $(digest "$work/pool.deb") == "$(digest "$deb")" ]] || fail 'The published Debian package is not the released one. Nothing was re-signed.'
}

# One <data type="primary"> entry of repomd.xml: "<location> <sha256>".
primary_of() {
  local entry
  entry=$(tr '\n' ' ' < "$1" | sed 's/<data /\n<data /g' | grep '^<data type="primary"' || :)
  [[ $(grep -c . <<< "$entry") == 1 ]] || return 1
  printf '%s %s\n' "$(sed -n 's:.*<location href="\([^"]*\)".*:\1:p' <<< "$entry")" \
    "$(sed -n 's:.*<checksum type="sha256">\([0-9a-f]\{64\}\)</checksum>.*:\1:p' <<< "$entry")"
}

# The one package a primary index lists: "<location> <sha256>", only when it is exactly one package named cotal.
package_of() {
  local text
  case $1 in
    *.gz) text=$(zcat -- "$1") ;; *.zst) text=$(zstd -dcq -- "$1") ;; *.xz) text=$(xzcat -- "$1") ;; *.bz2) text=$(bzcat -- "$1") ;;
    *) return 1 ;;
  esac
  text=$(tr '\n' ' ' <<< "$text")
  [[ $(grep -o '<package type="rpm">' <<< "$text" | wc -l) == 1 && $text == *'<name>cotal</name>'* ]] || return 1
  printf '%s %s\n' "$(sed -n 's:.*<location href="\([^"]*\)".*:\1:p' <<< "$text")" \
    "$(sed -n 's:.*<checksum type="sha256" pkgid="YES">\([0-9a-f]\{64\}\)</checksum>.*:\1:p' <<< "$text")"
}

# The RPM metadata verifies, its primary index lists one package with the digest of the pool's file, and that file is the
# released package signed by the pinned key: the same header and payload digests, since signing changes only the signature.
verify_rpm() {
  local rpm=$1 arch base primary sum href
  arch=$(rpm -qp --queryformat '%{ARCH}' "$rpm")
  base=rpm/$arch/repodata
  fetch "$base/repomd.xml" "$work/repomd.xml"
  fetch "$base/repomd.xml.asc" "$work/repomd.xml.asc"
  gpgv --keyring "$work/pinned.gpg" "$work/repomd.xml.asc" "$work/repomd.xml" 2> /dev/null \
    || fail 'The published repomd.xml does not verify with the pinned key. Nothing was re-signed.'
  read -r primary sum <<< "$(primary_of "$work/repomd.xml")" || :
  [[ $primary == repodata/*primary.xml.* && $sum =~ ^[0-9a-f]{64}$ ]] || fail 'The published repomd.xml names no primary index. Nothing was re-signed.'
  local index=$work/${primary##*/}
  fetch "rpm/$arch/$primary" "$index"
  [[ $(digest "$index") == "$sum" ]] || fail 'The published primary index does not match its signed digest. Nothing was re-signed.'
  read -r href sum <<< "$(package_of "$index")" || :
  [[ $href == *.rpm && $href != */* && $sum =~ ^[0-9a-f]{64}$ ]] || fail 'The published primary index does not list exactly the cotal package. Nothing was re-signed.'
  fetch "rpm/$arch/$href" "$work/pool.rpm"
  [[ $(digest "$work/pool.rpm") == "$sum" ]] || fail 'The published RPM package does not match its listed digest. Nothing was re-signed.'
  mkdir -p "$work/rpmdb"
  rpmkeys --dbpath "$work/rpmdb" --import "$pinned"
  rpmkeys --dbpath "$work/rpmdb" --define '_pkgverify_level signature' --checksig "$work/pool.rpm" > /dev/null \
    || fail 'The published RPM package is not signed by the pinned key. Nothing was re-signed.'
  local published released
  published=$(rpm_digests "$work/pool.rpm")
  released=$(rpm_digests "$rpm")
  [[ $published == "$released" ]] || fail 'The published RPM package is not the released one. Nothing was re-signed.'
}

check() {
  (( $# == 2 )) || usage
  tag=${COTAL_LINUX_RELEASE_TAG:-}
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Set COTAL_LINUX_RELEASE_TAG to the GitHub Latest tag.'
  [[ $(dpkg-deb -f "$1" Version) == "${tag#v}" ]] || fail "The downloaded Debian package is not $tag."
  verify_release
  verify_apt "$1"
  verify_rpm "$2"
  local remaining; remaining=$(cat "$work/remaining")
  if (( remaining > 0 )); then
    printf 'The published repository is the released one; its APT metadata is valid for %s more hours.\n' "$(( remaining / 3600 ))"
  else
    printf 'The published repository is the released one; its APT metadata expired %s hours ago.\n' "$(( -remaining / 3600 ))"
  fi
  if (( remaining < MARGIN_SECONDS )); then echo 'refresh=true'; else echo 'refresh=false'; fi
}

# The Release check verified, with only Date and Valid-Until replaced.
extend() {
  (( $# == 0 )) || usage
  local verified=$work/Release key=apt/dists/stable/InRelease fingerprint=${COTAL_LINUX_REPO_SIGNING_FINGERPRINT:-}
  [[ -f $verified && $fingerprint =~ ^[[:xdigit:]]{40}$ ]] || fail 'Run check first, and set the signing fingerprint.'
  fetch "$key" "$work/InRelease.now"
  cmp -s "$work/InRelease" "$work/InRelease.now" || fail 'The published InRelease changed since it was checked. Nothing was re-signed.'
  local out=$work/new
  mkdir -p "$out"
  awk -v date="$(date -u -R)" -v until="$(date -u -R -d '+14 days')" '
    /^Date: / { print "Date: " date; next } /^Valid-Until: / { print "Valid-Until: " until; next } { print }' "$verified" > "$out/Release"
  [[ $(grep -v '^\(Date\|Valid-Until\): ' "$out/Release") == "$(grep -v '^\(Date\|Valid-Until\): ' "$verified")" ]] \
    || fail 'The new Release would change more than its dates.'
  gpg --batch --local-user "${fingerprint}!" --output "$out/InRelease" --clearsign "$out/Release"
  gpg --batch --local-user "${fingerprint}!" --armor --output "$out/Release.gpg" --detach-sign "$out/Release"
  gpgv --keyring "$work/pinned.gpg" "$out/InRelease" 2> /dev/null || fail 'The new InRelease does not verify with the pinned key.'
  gpgv --keyring "$work/pinned.gpg" "$out/Release.gpg" "$out/Release" 2> /dev/null || fail 'The new Release.gpg does not verify with the pinned key.'
  local name
  for name in Release Release.gpg InRelease; do
    s3 put-object --bucket "$bucket" --key "apt/dists/stable/$name" --body "$out/$name" --cache-control no-cache > /dev/null
    [[ $name != Release.gpg ]] || [[ ${COTAL_LINUX_REPOSITORY_STOP_AFTER:-} != release ]] || { echo 'Stopped after release.'; exit 0; }
  done
  for name in Release Release.gpg InRelease; do
    fetch "apt/dists/stable/$name" "$work/remote"
    [[ $(digest "$work/remote") == "$(digest "$out/$name")" ]] || fail "The bucket returned other bytes for $name after the refresh."
  done
  printf 'Refreshed the APT metadata; it is valid until %s.\n' "$(field Valid-Until "$out/Release")"
}

case $mode in
  check) shift 3; check "$@" ;;
  extend) shift 3; extend "$@" ;;
  *) usage ;;
esac
