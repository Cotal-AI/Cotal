#!/usr/bin/env bash
# Import the repository signing subkey from standard input into GNUPGHOME, and refuse it unless it is exactly one secret
# signing subkey of the pinned primary, the primary's secret is absent (offline), and the fingerprint names that subkey.
set -euo pipefail
export LC_ALL=C

(( $# == 2 )) || { printf 'Usage: %s <pinned-public-key.asc> <signing-subkey-fingerprint> < subkey.asc\n' "$0" >&2; exit 2; }
pinned=$1
fingerprint=${2^^}
[[ $fingerprint =~ ^[0-9A-F]{40}$ ]] || { echo 'The signing fingerprint is not a full fingerprint.' >&2; exit 1; }
[[ -n ${GNUPGHOME:-} && -d $GNUPGHOME ]] || { echo 'Set GNUPGHOME to a new, empty directory.' >&2; exit 1; }

pinned_listing=$(gpg --batch --with-colons --show-keys "$pinned")
[[ $(awk -F: '$1 == "pub"' <<< "$pinned_listing" | wc -l) == 1 ]] || { echo 'The pinned key file must hold exactly one public key.' >&2; exit 1; }
primary=$(awk -F: '$1 == "pub" { p = 1; next } p && $1 == "fpr" { print $10; p = 0 }' <<< "$pinned_listing")
[[ $primary =~ ^[0-9A-F]{40}$ ]] || { echo 'The pinned public key has no primary key.' >&2; exit 1; }
gpg --batch --quiet --import 2> /dev/null
listing=$(gpg --batch --with-colons --list-secret-keys)

# Exactly one imported primary, the pinned one, with no secret part: sec# is a stub. A second key in the import is refused.
[[ $(awk -F: '$1 == "sec"' <<< "$listing" | wc -l) == 1 ]] || { echo 'Import the signing subkey of one key only.' >&2; exit 1; }
imported=$(awk -F: '$1 == "sec" { p = 1; next } p && $1 == "fpr" { print $10; p = 0 }' <<< "$listing")
[[ $imported == "$primary" ]] || { echo 'The signing subkey does not belong to the pinned primary key.' >&2; exit 1; }
awk -F: '$1 == "sec" && $15 != "#" { present = 1 } END { exit (present ? 1 : 0) }' <<< "$listing" || { echo 'The primary secret key is present; import the signing subkey only.' >&2; exit 1; }

# Exactly one usable secret subkey, the named one, able to sign.
found=$(awk -F: '$1 == "ssb" { cap = $12; stub = $15; next } $1 == "fpr" && cap != "" { print $10, cap, stub; cap = "" }' <<< "$listing")
[[ $(wc -l <<< "$found") == 1 ]] || { echo 'Import exactly one secret subkey.' >&2; exit 1; }
read -r subkey capability stub <<< "$found"
[[ $subkey == "$fingerprint" && $capability == *s* && $stub != "#" ]] || { echo 'The secret subkey is not the named signing subkey.' >&2; exit 1; }
echo "The signing subkey belongs to the pinned primary key."
