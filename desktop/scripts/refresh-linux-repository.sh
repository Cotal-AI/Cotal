#!/usr/bin/env bash
# Keep the published Linux repository's APT metadata valid without changing what it serves.
#
#   check <work-dir> <pinned-public-key.asc> <release.deb> <release.rpm>
#     Verifies the published repository against the last released packages, those of the GitHub Latest tag in
#     COTAL_LINUX_RELEASE_TAG: the signed index serves that version, the signed APT and RPM metadata verify with the pinned
#     key and list exactly these packages by digest, and the address returns those bytes. Then prints refresh=true when less than
#     the margin of validity is left, refresh=false otherwise. Any mismatch, or metadata already expired, stops the run, except
#     that COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED=true lets expired metadata through to every other check and then refresh=true.
#   extend <work-dir> <pinned-public-key.asc>
#     Re-signs the Release that check verified with a new Date and Valid-Until and nothing else changed, using the signing
#     subkey in GNUPGHOME, and leaves the whole site to deploy in <work-dir>/site: the new Release, Release.gpg and InRelease,
#     and every other index file as check read it. RPM metadata has no expiry and is not touched.
#   confirm <work-dir> <pinned-public-key.asc>
#     After the deployment, reads every index file back through the published address.
set -euo pipefail
export LC_ALL=C

VALIDITY_SECONDS=$(( 14 * 86400 ))
# Refresh once less than 13 days remain, so every scheduled run more than a day after a refresh extends it. The schedule runs
# on Tuesday and Friday, 3 and 4 days apart: one missed run leaves a gap of at most 7 days (7 days still valid), two missed
# runs in a row at most 11 days (3 days still valid). A once-weekly run could not miss one: its gap would be the 14 days.
MARGIN_SECONDS=$(( 13 * 86400 ))

fail() { printf '::error::%s\n' "$*" >&2; exit 1; }
REFUSAL='Nothing was re-signed.'
RPM_DIGESTS_REFUSAL=$REFUSAL
source "$(dirname -- "${BASH_SOURCE[0]}")/rpm-digests.sh"
source "$(dirname -- "${BASH_SOURCE[0]}")/linux-repository-site.sh"
usage() {
  printf 'Usage: %s check <work-dir> <pinned-public-key.asc> <release.deb> <release.rpm>\n' "$0" >&2
  printf '       %s extend|confirm <work-dir> <pinned-public-key.asc>\n' "$0" >&2
  exit 2
}
(( $# >= 3 )) || usage
mode=$1 work=$2 pinned=$3
[[ -d $work ]] || usage
site=$work/site
dists=$site/apt/dists/stable
# Set to true only by an operator's dispatch; a scheduled run never sets it.
allow_expired=${COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED:-false}
[[ $allow_expired == true || $allow_expired == false ]] || fail 'COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED must be true or false.'
gpg --batch --yes --dearmor --output "$work/pinned.gpg" "$pinned"

seconds() { date -u -d "$1" +%s 2> /dev/null || fail "Unreadable time: $1"; }

# The dates of the signed APT Release: published no later than now, valid for 14 days from then, and not yet expired.
verify_release() {
  local now date until
  now=$(date -u +%s) date=$(seconds "$(field Date "$dists/Release")") until=$(seconds "$(field Valid-Until "$dists/Release")")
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

# The one Debian package the signed index lists is the released one, and the published address returns its bytes.
verify_apt() {
  local deb=$1 arch index stanza served
  arch=$(dpkg-deb -f "$deb" Architecture)
  [[ $(field Architectures "$dists/Release") == "$arch" ]] || fail "The published Release is not for $arch alone. $REFUSAL"
  index=$dists/main/binary-$arch/Packages
  [[ -f $index ]] || fail "The published Release lists no Packages for $arch. $REFUSAL"
  stanza=$(grep -c '^Package: ' "$index" || :)
  [[ $stanza == 1 && $(field Package "$index") == cotal ]] || fail "The published Packages does not list exactly the cotal package. $REFUSAL"
  served=$(field Version "$index")
  [[ $served == "${tag#v}" ]] || fail "The repository serves Cotal $served, but GitHub Latest is $tag. Publish $tag to the repository first. $REFUSAL"
  [[ $(field SHA256 "$index") == "$(digest "$deb")" ]] || fail "The published Packages lists another package than the release. $REFUSAL"
  need "apt/$(field Filename "$index")" "$work/pool.deb"
  [[ $(digest "$work/pool.deb") == "$(digest "$deb")" ]] || fail "The published Debian package is not the released one. $REFUSAL"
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

# The primary index lists one package with the digest of the file the published address returns, and that file is the released
# package signed by the pinned key: the same header and payload digests, since signing changes only the signature.
verify_rpm() {
  local rpm=$1 arch primary href sum
  arch=$(rpm -qp --queryformat '%{ARCH}' "$rpm")
  mirror_rpm "$arch" "$site"
  [[ -f $site/rpm/$arch/repodata/repomd.xml ]] || fail "The published repository has no RPM index for $arch. $REFUSAL"
  primary=$(repomd_entries "$site/rpm/$arch/repodata/repomd.xml" | awk '$1 == "primary" { print $2 }')
  [[ $primary == repodata/*primary.xml.* ]] || fail "The published repomd.xml names no primary index. $REFUSAL"
  read -r href sum <<< "$(package_of "$site/rpm/$arch/$primary")" || :
  [[ $href == "packages/$tag/"*.signed.rpm && $sum =~ ^[0-9a-f]{64}$ ]] || fail "The published primary index does not list exactly the cotal package of $tag. $REFUSAL"
  need "rpm/$arch/$href" "$work/pool.rpm"
  [[ $(digest "$work/pool.rpm") == "$sum" ]] || fail "The published RPM package does not match its listed digest. $REFUSAL"
  mkdir -p "$work/rpmdb"
  rpmkeys --dbpath "$work/rpmdb" --import "$pinned"
  rpmkeys --dbpath "$work/rpmdb" --define '_pkgverify_level signature' --checksig "$work/pool.rpm" > /dev/null \
    || fail "The published RPM package is not signed by the pinned key. $REFUSAL"
  local published released
  published=$(rpm_digests "$work/pool.rpm")
  released=$(rpm_digests "$rpm")
  [[ $published == "$released" ]] || fail "The published RPM package is not the released one. $REFUSAL"
}

check() {
  (( $# == 2 )) || usage
  tag=${COTAL_LINUX_RELEASE_TAG:-}
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Set COTAL_LINUX_RELEASE_TAG to the GitHub Latest tag.'
  [[ $(dpkg-deb -f "$1" Version) == "${tag#v}" ]] || fail "The downloaded Debian package is not $tag."
  [[ ! -e $site ]] || fail "The work directory already holds a site. $REFUSAL"
  mirror_apt "$site"
  [[ -f $dists/InRelease ]] || fail "The published address serves no APT repository. $REFUSAL"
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
  local out=$work/new fingerprint=${COTAL_LINUX_REPO_SIGNING_FINGERPRINT:-} name
  [[ -f $dists/Release && $fingerprint =~ ^[[:xdigit:]]{40}$ ]] || fail 'Run check first, and set the signing fingerprint.'
  need apt/dists/stable/InRelease "$work/InRelease.now"
  cmp -s "$dists/InRelease" "$work/InRelease.now" || fail "The published InRelease changed since it was checked. $REFUSAL"
  mkdir -p "$out"
  awk -v date="$(date -u -R)" -v until="$(date -u -R -d '+14 days')" '
    /^Date: / { print "Date: " date; next } /^Valid-Until: / { print "Valid-Until: " until; next } { print }' "$dists/Release" > "$out/Release"
  [[ $(grep -v '^\(Date\|Valid-Until\): ' "$out/Release") == "$(grep -v '^\(Date\|Valid-Until\): ' "$dists/Release")" ]] \
    || fail 'The new Release would change more than its dates.'
  gpg --batch --local-user "${fingerprint}!" --output "$out/InRelease" --clearsign "$out/Release"
  gpg --batch --local-user "${fingerprint}!" --armor --output "$out/Release.gpg" --detach-sign "$out/Release"
  gpgv --keyring "$work/pinned.gpg" "$out/InRelease" 2> /dev/null || fail 'The new InRelease does not verify with the pinned key.'
  gpgv --keyring "$work/pinned.gpg" "$out/Release.gpg" "$out/Release" 2> /dev/null || fail 'The new Release.gpg does not verify with the pinned key.'
  for name in Release Release.gpg InRelease; do mv -- "$out/$name" "$dists/$name"; done
  finish_site "$site"
  printf 'The site to deploy is in %s.\n' "$site"
}

confirm() {
  (( $# == 0 )) || usage
  [[ -f $site/_redirects ]] || fail 'Run extend first.'
  confirm_site "$site"
  printf 'Refreshed the APT metadata; it is valid until %s.\n' "$(field Valid-Until "$dists/Release")"
}

case $mode in
  check) shift 3; check "$@" ;;
  extend) shift 3; extend "$@" ;;
  confirm) REFUSAL='The deployed site is not the one prepared.'; shift 3; confirm "$@" ;;
  *) usage ;;
esac
