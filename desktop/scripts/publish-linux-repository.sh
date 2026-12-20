#!/usr/bin/env bash
# Publish a repository that build-linux-repository.sh wrote to an S3-compatible bucket, in an order that leaves clients on the
# last consistent repository at every interruption: (a) immutable packages, (b) checksum-named metadata, (c) a read back of
# every object (a) and (b) wrote, and only then (d) the activation metadata, signature last. Nothing is ever deleted, and
# an object already present with other bytes stops the run. Before anything is written, the repository already published
# must verify against the pinned public key, and its signed indexes must be older than the new ones, or be these same
# bytes when an interrupted run is resumed.
set -euo pipefail
export LC_ALL=C

usage() {
  printf 'Usage: %s <repository-directory> <pinned-public-key.asc>\n' "$0" >&2
  printf 'Set COTAL_LINUX_REPOSITORY_BUCKET and COTAL_LINUX_REPOSITORY_ENDPOINT, and the S3 credentials in the AWS_* variables.\n' >&2
  exit 2
}
fail() { printf '%s\n' "$*" >&2; exit 1; }

(( $# == 2 )) || usage
repo=$(realpath -- "$1")
bucket=${COTAL_LINUX_REPOSITORY_BUCKET:-}
endpoint=${COTAL_LINUX_REPOSITORY_ENDPOINT:-}
[[ -n $bucket && $endpoint == http*://* ]] || usage
[[ -d $repo/apt || -d $repo/rpm ]] || fail "Not a built repository: $repo"
# For the proof only: stop after the named step, as an interrupted run would.
stop_after=${COTAL_LINUX_REPOSITORY_STOP_AFTER:-}

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
gpg --batch --yes --dearmor --output "$work/pinned.gpg" "$2"

s3() { aws --endpoint-url "$endpoint" s3api "$@"; }

# Whether the bucket holds the key: 0 present, 1 absent; any other answer stops the run.
present() {
  if s3 head-object --bucket "$bucket" --key "$1" > /dev/null 2> "$work/head.err"; then return 0; fi
  grep -Eq '\(404\)|Not Found' "$work/head.err" && return 1
  cat "$work/head.err" >&2
  fail "Could not read $1 from the bucket."
}

fetch() { s3 get-object --bucket "$bucket" --key "$1" "$2" > /dev/null; }

digest() { sha256sum -- "$1" | cut -d' ' -f1; }

put() { # put <key> <cache-control>
  s3 put-object --bucket "$bucket" --key "$1" --body "$repo/$1" --cache-control "$2" > /dev/null
}

checkpoint() { [[ $stop_after != "$1" ]] || { printf 'Stopped after %s.\n' "$1"; exit 0; }; }

# Every file sorted into one of three closed sets; anything else is refused.
immutable=() named=() activation_apt=() activation_rpm=()
while IFS= read -r -d '' path; do
  key=${path#"$repo"/}
  case $key in
    apt/pool/*/*.deb | rpm/*/*.rpm) immutable+=("$key") ;;
    apt/dists/stable/main/binary-*/by-hash/SHA256/* | apt/dists/stable/main/binary-*/by-hash/SHA512/*) named+=("$key") ;;
    rpm/*/repodata/repomd.xml | rpm/*/repodata/repomd.xml.asc) activation_rpm+=("$key") ;;
    rpm/*/repodata/*) named+=("$key") ;;
    apt/dists/stable/main/binary-*/Packages | apt/dists/stable/main/binary-*/Packages.gz) activation_apt+=("$key") ;;
    apt/dists/stable/Release | apt/dists/stable/Release.gpg | apt/dists/stable/InRelease) ;;
    *) fail "Unexpected repository file: $key" ;;
  esac
done < <(find "$repo" -type f -print0 | sort -z)

release_date() { date -d "$(sed -n 's/^Date: //p' "$1" | head -n 1)" +%s; }

# The published APT repository verifies with the pinned key, every index it signs is present with its digest, and it is older
# than the one about to replace it.
check_published_apt() {
  local key=apt/dists/stable/InRelease sum size name
  present "$key" || return 0
  fetch "$key" "$work/InRelease"
  [[ $(digest "$work/InRelease") != "$(digest "$repo/$key")" ]] || return 0
  gpgv --keyring "$work/pinned.gpg" --output "$work/Release" "$work/InRelease" 2> /dev/null \
    || fail 'The published APT repository does not verify with the pinned key. Nothing was published.'
  (( $(release_date "$work/Release") < $(release_date "$repo/apt/dists/stable/Release") )) \
    || fail 'The published APT repository is not older than this one. Nothing was published.'
  while read -r sum size name; do
    [[ $name =~ ^main/binary-[a-z0-9]+/Packages(\.gz)?$ ]] || continue
    fetch "apt/dists/stable/${name%/*}/by-hash/SHA256/$sum" "$work/index"
    [[ $(digest "$work/index") == "$sum" ]] || fail "The published index $name does not match its signed digest. Nothing was published."
  done < <(awk '/^SHA256:/ { on = 1; next } /^[^ ]/ { on = 0 } on { print $1, $2, $3 }' "$work/Release")
}

revision() { sed -n 's:.*<revision>\([0-9]\{1,20\}\)</revision>.*:\1:p' "$1" | head -n 1; }

# Each published RPM repository's metadata verifies with the pinned key and has an older revision than the new one.
check_published_rpm() {
  local key old new
  for key in "${activation_rpm[@]}"; do
    [[ $key == */repomd.xml ]] || continue
    present "$key" || continue
    fetch "$key" "$work/repomd.xml"
    # A resumed run may have written this repomd.xml and stopped before its signature, which it writes again below.
    [[ $(digest "$work/repomd.xml") != "$(digest "$repo/$key")" ]] || continue
    present "$key.asc" || fail "The published $key has no signature. Nothing was published."
    fetch "$key.asc" "$work/repomd.xml.asc"
    gpgv --keyring "$work/pinned.gpg" "$work/repomd.xml.asc" "$work/repomd.xml" 2> /dev/null \
      || fail "The published $key does not verify with the pinned key. Nothing was published."
    old=$(revision "$work/repomd.xml") new=$(revision "$repo/$key")
    [[ -n $old && -n $new ]] && (( old < new )) || fail "The published $key is not older than this one. Nothing was published."
  done
}

check_published_apt
check_published_rpm

# (a) and (b): new objects only. One already present must hold the same bytes.
publish_new() {
  local key
  for key in "$@"; do
    if present "$key"; then
      fetch "$key" "$work/existing"
      [[ $(digest "$work/existing") == "$(digest "$repo/$key")" ]] || fail "The bucket already holds other bytes at $key. Nothing was replaced."
    else
      put "$key" 'public, max-age=31536000, immutable'
    fi
  done
}
publish_new "${immutable[@]}"
checkpoint a
publish_new "${named[@]}"
checkpoint b

# (c): read back every object (a) and (b) need, before anything points at them.
for key in "${immutable[@]}" "${named[@]}"; do
  fetch "$key" "$work/remote"
  [[ $(digest "$work/remote") == "$(digest "$repo/$key")" ]] || fail "The bucket returned other bytes for $key. Nothing was activated."
done
checkpoint c

# (d): the activation metadata, each signature after what it signs; InRelease, which APT reads first, last of APT.
activate() { local key; for key in "$@"; do put "$key" 'no-cache'; done; }
if [[ -d $repo/apt ]]; then
  activate "${activation_apt[@]}" apt/dists/stable/Release apt/dists/stable/Release.gpg
  checkpoint d-release
  activate apt/dists/stable/InRelease
  checkpoint d-inrelease
fi
for key in "${activation_rpm[@]}"; do
  [[ $key == */repomd.xml ]] || continue
  activate "$key"
  checkpoint d-repomd
  activate "$key.asc"
done
for key in "${activation_apt[@]}" "${activation_rpm[@]}"; do
  fetch "$key" "$work/remote"
  [[ $(digest "$work/remote") == "$(digest "$repo/$key")" ]] || fail "The bucket returned other bytes for $key after activation."
done
if [[ -d $repo/apt ]]; then
  for key in apt/dists/stable/Release apt/dists/stable/Release.gpg apt/dists/stable/InRelease; do
    fetch "$key" "$work/remote"
    [[ $(digest "$work/remote") == "$(digest "$repo/$key")" ]] || fail "The bucket returned other bytes for $key after activation."
  done
fi
printf 'Published %s packages and %s metadata files.\n' "${#immutable[@]}" "$(( ${#named[@]} + ${#activation_apt[@]} + ${#activation_rpm[@]} ))"
