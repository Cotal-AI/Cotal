#!/usr/bin/env bash
# Prepares publication of the signed Linux package repository to object storage. It uploads nothing: it checks the
# signed files, then writes upload commands in the order a client must see them, which the release workflow runs.
#   plan <staged-dir> <origin> <public-key.asc> <fingerprint> <bucket> <out-dir>
#   refresh <origin> <public-key.asc> <fingerprint> <bucket> <out-dir>    (signs with the secret key in GNUPGHOME)
#   verify <origin> <expected-dir> <public-key.asc> <fingerprint>
# Each command is a wrangler argument line, one object per line, in out-dir/phase-1 to phase-6:
#   1 packages, 2 hash-named indexes, 3 path-named APT indexes, 4 RPM repomd.xml then its signature,
#   5 APT Release and Release.gpg, 6 APT InRelease.
# Nothing is ever deleted, so every package and index an earlier InRelease or repomd.xml names stays available.
set -euo pipefail
export LC_ALL=C
umask 022

IMMUTABLE='public,max-age=31536000,immutable'
REVALIDATE='public,max-age=60'
NO_STORE='no-store'

fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Checks the origin and the pinned public key, and makes a keyring that holds only that key.
setup() { # origin public-key fingerprint
  [[ ${1:-} =~ ^https://[a-z0-9.-]+$ || ${1:-} =~ ^http://127\.0\.0\.1:[0-9]+$ ]] ||
    fail "Use an HTTPS origin with no path, or loopback HTTP for a lab: ${1:-<empty>}"
  origin=$1
  [[ ${3:-} =~ ^[[:xdigit:]]{40}$ ]] || fail "Missing or malformed signing key fingerprint: ${3:-<empty>}"
  fingerprint=${3^^}
  [[ -s ${2:-} ]] || fail "Missing public key file: ${2:-<empty>}"
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  pinhome=$work/gnupg
  mkdir -m 700 "$pinhome"
  GNUPGHOME=$pinhome gpg --batch --with-colons --show-keys "$2" | awk -F: -v f="$fingerprint" '
    $1 == "pub" { primary++ } $1 == "fpr" && toupper($10) == f { found = 1 } END { exit !(primary == 1 && found) }' ||
    fail "The public key is not one key with fingerprint $fingerprint"
  keyring=$work/keyring.gpg
  GNUPGHOME=$pinhome gpg --batch --yes --dearmor --output "$keyring" "$2"
}

check_bucket() { [[ ${1:-} =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || fail "Malformed bucket name: ${1:-<empty>}"; }

# Prints the text of a clearsigned file, or checks a detached signature. Fails unless the pinned key made it.
signed_by_pin() { # file [data]
  local status=$work/status
  local -a gpg_pin=(gpg --batch --no-default-keyring --keyring "$keyring" --trust-model always --status-file "$status")
  if (( $# == 2 )); then
    GNUPGHOME=$pinhome "${gpg_pin[@]}" --verify "$1" "$2" 2>/dev/null || fail "Signature check failed: $1"
  else
    GNUPGHOME=$pinhome "${gpg_pin[@]}" --output - --decrypt "$1" 2>/dev/null || fail "Signature check failed: $1"
  fi
  awk -v f="$fingerprint" '
    $2 == "VALIDSIG" && (toupper($3) == f || toupper($NF) == f) { ok = 1 }
    $2 ~ /^(BADSIG|ERRSIG|EXPKEYSIG|REVKEYSIG|EXPSIG)$/ { bad = 1 }
    END { exit !(ok && !bad) }' "$status" || fail "Not signed by the pinned key: $1"
}

# The SHA256 entries of an APT Release: "hash size path" per line.
release_files() { awk '/^SHA256:/ { on = 1; next } /^[^ ]/ { on = 0 } on && NF == 3 { print $1, $2, $3 }' <<< "$1"; }

valid_until() {
  local value
  value=$(awk '/^Valid-Until: / { sub(/^Valid-Until: /, ""); print; exit }' <<< "$1")
  [[ -n $value ]] || fail "The Release has no Valid-Until"
  date -u -d "$value" +%s
}

fetch() { # key dest [fresh]: fresh asks past any cache, for files that change in place
  local url=$origin/$1
  [[ -z ${3:-} ]] || url="$url?fresh=$(date +%s%N)"
  curl -fsS --max-time 300 -o "$2" "$url" || fail "Could not fetch $origin/$1"
}

check_apt() { # staged apt dir
  local dists=$1/dists/stable text hash size path packages filename count=0
  [[ -f $dists/InRelease && -f $dists/Release && -f $dists/Release.gpg ]] ||
    fail "The APT repository is missing InRelease, Release or Release.gpg"
  text=$(signed_by_pin "$dists/InRelease")
  signed_by_pin "$dists/Release.gpg" "$dists/Release"
  [[ $text == "$(cat -- "$dists/Release")" ]] || fail "InRelease and Release differ"
  (( $(valid_until "$text") > $(date -u +%s) + 86400 )) || fail "The staged APT metadata expires within a day"
  while read -r hash size path; do
    [[ -f $dists/$path ]] || fail "The Release names a missing file: $path"
    [[ $(sha256sum < "$dists/$path") == "$hash  -" && $(stat -c %s -- "$dists/$path") == "$size" ]] ||
      fail "The Release does not match $path"
    count=$((count + 1))
  done < <(release_files "$text")
  (( count > 0 )) || fail "The Release lists no files"
  for packages in "$dists"/main/binary-*/Packages; do
    [[ -f $packages ]] || fail "The APT repository has no Packages index"
    while read -r filename; do
      [[ -f $1/$filename ]] || fail "Packages names a missing file: $filename"
    done < <(awk '/^Filename: / { print $2 }' "$packages")
  done
}

check_rpm() { # staged rpm arch dir
  local repodata=$1/repodata href
  [[ -f $repodata/repomd.xml && -f $repodata/repomd.xml.asc ]] ||
    fail "The RPM repository $1 is missing repomd.xml or its signature"
  signed_by_pin "$repodata/repomd.xml.asc" "$repodata/repomd.xml"
  while read -r href; do
    [[ -f $1/$href ]] || fail "repomd.xml names a missing file: $href"
  done < <(grep -o 'location href="[^"]*"' "$repodata/repomd.xml" | sed 's/^location href="//; s/"$//')
}

content_type() {
  case $1 in
    *.deb) echo application/vnd.debian.binary-package ;;
    *.rpm) echo application/x-rpm ;;
    *.xml) echo application/xml ;;
    *.gz) echo application/gzip ;;
    *.zst) echo application/zstd ;;
    *.xz) echo application/x-xz ;;
    *.bz2) echo application/x-bzip2 ;;
    *.asc|*.gpg) echo application/pgp-signature ;;
    */Packages|*/Release|*/InRelease) echo text/plain ;;
    *) echo application/octet-stream ;;
  esac
}

# A name that holds its content for good is uploaded once: the same bytes already there are kept, different bytes refused.
needs_upload() { # key file
  local code
  code=$(curl -sS -o "$work/existing" -w '%{http_code}' --max-time 300 "$origin/$1") || fail "Could not read $origin/$1"
  case $code in
    404) return 0 ;;
    200) cmp -s -- "$work/existing" "$2" && return 1
      fail "The published $1 differs from the staged file; refusing to replace it" ;;
    *) fail "Unexpected HTTP $code for $origin/$1" ;;
  esac
}

add() { # phase key file cache bucket out
  printf 'r2 object put %s/%s --file=%s --content-type=%s --cache-control=%s --remote\n' \
    "$5" "$2" "$3" "$(content_type "$2")" "$4" >> "$6/phase-$1"
}

classify() { # key file bucket out
  local key=$1 phase cache=$IMMUTABLE
  case $key in
    apt/pool/*.deb|rpm/*/*.rpm) phase=1 ;;
    apt/dists/stable/main/binary-*/by-hash/SHA256/*|apt/dists/stable/main/binary-*/by-hash/SHA512/*) phase=2 ;;
    rpm/*/repodata/repomd.xml|rpm/*/repodata/repomd.xml.asc) phase=4 cache=$NO_STORE ;;
    rpm/*/repodata/*)
      [[ ${key##*/} =~ ^[[:xdigit:]]{64}- ]] || fail "RPM metadata is not named by its hash: $key"
      phase=2 ;;
    apt/dists/stable/main/binary-*/Packages|apt/dists/stable/main/binary-*/Packages.gz) phase=3 cache=$REVALIDATE ;;
    apt/dists/stable/Release|apt/dists/stable/Release.gpg) phase=5 cache=$REVALIDATE ;;
    apt/dists/stable/InRelease) phase=6 cache=$REVALIDATE ;;
    *) fail "Unexpected file in the staged repository: $key" ;;
  esac
  if [[ $cache == "$IMMUTABLE" ]] && ! needs_upload "$key" "$2"; then return; fi
  add "$phase" "$key" "$2" "$cache" "$3" "$4"
}

new_plan() { # out
  [[ ! -e $1 ]] || fail "Plan output already exists: $1"
  mkdir -p -- "$1"
  local n
  for n in 1 2 3 4 5 6; do : > "$1/phase-$n"; done
}

plan() {
  (( $# == 6 )) || fail "Usage: plan <staged-dir> <origin> <public-key.asc> <fingerprint> <bucket> <out-dir>"
  local staged bucket=$5 out=$6 dir file key
  staged=$(realpath -e -- "$1") || fail "No staged repository: $1"
  setup "$2" "$3" "$4"
  check_bucket "$bucket"
  [[ -d $staged/apt || -d $staged/rpm ]] || fail "No apt or rpm repository in $staged"
  if [[ -d $staged/apt ]]; then check_apt "$staged/apt"; fi
  if [[ -d $staged/rpm ]]; then
    for dir in "$staged"/rpm/*/; do check_rpm "${dir%/}"; done
  fi
  new_plan "$out"
  while IFS= read -r -d '' file; do
    key=${file#"$staged"/}
    [[ $key =~ ^[A-Za-z0-9._~+/-]+$ && $file != *[[:space:]]* ]] || fail "Unexpected object name: $key"
    classify "$key" "$file" "$bucket" "$out"
  done < <(find "$staged" -type f -print0 | sort -z)
}

refresh() {
  (( $# == 5 )) || fail "Usage: refresh <origin> <public-key.asc> <fingerprint> <bucket> <out-dir>"
  local bucket=$4 out=$5 dists text hash size path now count=0
  setup "$1" "$2" "$3"
  check_bucket "$bucket"
  gpg --batch --with-colons --list-secret-keys "$fingerprint" > /dev/null 2>&1 ||
    fail "The signing key $fingerprint is not in GNUPGHOME"
  new_plan "$out"
  dists=$(realpath -- "$out")/apt/dists/stable
  mkdir -p -- "$dists"
  fetch apt/dists/stable/InRelease "$work/InRelease" fresh
  # An expired Release is still signed by the pinned key, and re-signing it is the recovery.
  text=$(signed_by_pin "$work/InRelease")
  while read -r hash size path; do
    [[ $path =~ ^main/binary-[a-z0-9]+/[A-Za-z0-9._/-]+$ && $path != *..* ]] || fail "Unexpected file in the published Release: $path"
    # Each index is read by its hash, which no later publication replaces.
    if [[ $path == */by-hash/* ]]; then fetch "apt/dists/stable/$path" "$work/index"
    else fetch "apt/dists/stable/${path%/*}/by-hash/SHA256/$hash" "$work/index"; fi
    [[ $(sha256sum < "$work/index") == "$hash  -" && $(stat -c %s -- "$work/index") == "$size" ]] ||
      fail "The published index for $path does not match its Release"
    count=$((count + 1))
  done < <(release_files "$text")
  (( count > 0 )) || fail "The published Release lists no files"
  now=$(date -u +%s)
  awk -v date="$(date -u -R -d "@$now")" -v valid="$(date -u -R -d "@$((now + 14 * 86400))")" '
    /^Date: / { print "Date: " date; d++; next }
    /^Valid-Until: / { print "Valid-Until: " valid; v++; next }
    { print }
    END { exit !(d == 1 && v == 1) }' <<< "$text" > "$dists/Release" ||
    fail "The published Release does not have exactly one Date and one Valid-Until"
  gpg --batch --yes --local-user "$fingerprint" --clearsign --output "$dists/InRelease" "$dists/Release"
  gpg --batch --yes --local-user "$fingerprint" --armor --detach-sign --output "$dists/Release.gpg" "$dists/Release"
  signed_by_pin "$dists/InRelease" > /dev/null
  signed_by_pin "$dists/Release.gpg" "$dists/Release"
  add 5 apt/dists/stable/Release "$dists/Release" "$REVALIDATE" "$bucket" "$out"
  add 5 apt/dists/stable/Release.gpg "$dists/Release.gpg" "$REVALIDATE" "$bucket" "$out"
  add 6 apt/dists/stable/InRelease "$dists/InRelease" "$REVALIDATE" "$bucket" "$out"
}

# Checks that the origin now serves the files a client reads first, waiting out edge caches for a few minutes.
verify() {
  (( $# == 4 )) || fail "Usage: verify <origin> <expected-dir> <public-key.asc> <fingerprint>"
  local expected key file attempt pending text
  expected=$(realpath -e -- "$2") || fail "No expected repository: $2"
  setup "$1" "$3" "$4"
  local -a keys=()
  [[ ! -f $expected/apt/dists/stable/InRelease ]] || keys+=(apt/dists/stable/InRelease)
  for file in "$expected"/rpm/*/repodata/repomd.xml "$expected"/rpm/*/repodata/repomd.xml.asc; do
    [[ ! -f $file ]] || keys+=("${file#"$expected"/}")
  done
  (( ${#keys[@]} )) || fail "Nothing to verify in $expected"
  for attempt in $(seq "${VERIFY_ATTEMPTS:-30}"); do
    pending=0
    for key in "${keys[@]}"; do
      mkdir -p -- "$work/live/${key%/*}"
      fetch "$key" "$work/live/$key" fresh
      cmp -s -- "$work/live/$key" "$expected/$key" || pending=1
    done
    (( pending )) || break
    (( attempt < ${VERIFY_ATTEMPTS:-30} )) || fail "The origin still does not serve the published files"
    sleep 10
  done
  if [[ -f $work/live/apt/dists/stable/InRelease ]]; then
    text=$(signed_by_pin "$work/live/apt/dists/stable/InRelease")
    (( $(valid_until "$text") > $(date -u +%s) + 86400 )) || fail "The published APT metadata expires within a day"
  fi
  for file in "$work"/live/rpm/*/repodata/repomd.xml; do
    [[ ! -f $file ]] || signed_by_pin "$file.asc" "$file"
  done
  printf 'The origin serves the signed files in %s\n' "$expected"
}

case ${1:-} in
  plan|refresh|verify) command=$1; shift; "$command" "$@" ;;
  *) fail "Usage: $0 plan|refresh|verify ..." ;;
esac
