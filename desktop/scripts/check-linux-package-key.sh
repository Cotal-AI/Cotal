#!/usr/bin/env bash
# Refuse the public key a Linux package will carry unless the armored file holds exactly one public key, no secret key material,
# and the named repository signing subkey. Reads the file only; imports nothing.
set -euo pipefail
export LC_ALL=C

(( $# == 2 )) || { printf 'Usage: %s <public-key.asc> <signing-subkey-fingerprint>\n' "$0" >&2; exit 2; }
key=$1
fingerprint=${2^^}
[[ $fingerprint =~ ^[0-9A-F]{40}$ ]] || { echo 'The signing fingerprint is not a full fingerprint.' >&2; exit 1; }
[[ -f $key && ! -L $key ]] || { echo 'The package key is not a regular file.' >&2; exit 1; }

listing=$(gpg --batch --with-colons --show-keys "$key" 2> /dev/null) || { echo 'The package key does not read as an OpenPGP key.' >&2; exit 1; }
[[ $(awk -F: '$1 == "pub"' <<< "$listing" | wc -l) == 1 ]] || { echo 'The package key file must hold exactly one public key.' >&2; exit 1; }
! awk -F: '$1 == "sec" || $1 == "ssb" { found = 1 } END { exit !found }' <<< "$listing" \
  || { echo 'The package key file holds secret key material.' >&2; exit 1; }
awk -F: -v want="$fingerprint" '$1 == "sub" { s = 1; cap = $12; next } s && $1 == "fpr" { if ($10 == want && cap ~ /s/) found = 1; s = 0 } END { exit !found }' <<< "$listing" \
  || { echo 'The package key does not hold the named signing subkey.' >&2; exit 1; }
echo 'The package key is one public key holding the signing subkey.'
