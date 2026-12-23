#!/usr/bin/env bash
# Make the key of the Linux package repository. Run it once, on a Linux computer that is offline. It writes three files into
# a new folder:
#   public-key.asc      the public key that every package carries
#   signing-subkey.asc  the only secret that goes online. It has no passphrase, because a release signs unattended
#   primary-backup.asc  the primary key, encrypted with the passphrase typed here. It stays offline
# The keys never expire. An installed package accepts only the public key it carries, so an expired key would end its updates.
# Nothing secret is printed. The files are checked with the same scripts the release uses before the folder is kept.
set -euo pipefail
export LC_ALL=C
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
(( $# == 1 )) || { printf 'Usage: %s <new-folder>\n' "$0" >&2; exit 2; }
out=$1
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ ! -e $out && ! -L $out ]] || fail "$out already exists. Nothing was made. Name a new folder."

if [[ -t 0 ]]; then
  read -rsp 'Passphrase for the offline backup: ' passphrase; printf '\n' >&2
  read -rsp 'Type it again: ' again; printf '\n' >&2
  [[ $passphrase == "$again" ]] || fail 'The two passphrases differ. Nothing was made.'
else
  IFS= read -r passphrase || true
fi
(( ${#passphrase} >= 16 )) || fail 'The passphrase needs at least 16 characters. Nothing was made.'

# The unencrypted primary key exists only here, in memory where the system offers it, and is removed on every exit.
base=/dev/shm
[[ -d $base && -w $base ]] || base=${TMPDIR:-/tmp}
work=$(mktemp -d -p "$base")
made='' kept=''
cleanup() {
  local home
  for home in "$work"/*/; do gpgconf --homedir "$home" --kill all 2> /dev/null || true; done
  rm -rf -- "$work"
  [[ -z $made || -n $kept ]] || rm -rf -- "$out"
}
trap cleanup EXIT
mkdir "$work/make" "$work/release" "$work/restore"

in_home() { local home=$1; shift; gpg --homedir "$work/$home" --batch --quiet --pinentry-mode loopback "$@"; }
# The secret keys of a home, one line each: record type, fingerprint, and "#" when the secret part is missing.
secrets_of() { in_home "$1" --with-colons --list-secret-keys | awk -F: '$1 == "sec" || $1 == "ssb" { type = $1; stub = $15; next } $1 == "fpr" && type { print type, $10, stub; type = "" }'; }

in_home make --passphrase '' --quick-generate-key 'Cotal Linux packages' ed25519 cert never
primary=$(secrets_of make | awk '$1 == "sec" { print $2 }')
in_home make --passphrase '' --quick-add-key "$primary" ed25519 sign never
subkey=$(secrets_of make | awk '$1 == "ssb" { print $2 }')
[[ $primary =~ ^[0-9A-F]{40}$ && $subkey =~ ^[0-9A-F]{40}$ ]] || fail 'GnuPG did not make one primary key and one signing subkey. Nothing was kept.'

mkdir -- "$out"
made=1
in_home make --armor --export "$primary" > "$out/public-key.asc"
in_home make --armor --export-secret-subkeys "$subkey!" > "$out/signing-subkey.asc"
in_home make --armor --export-secret-keys "$primary" \
  | in_home make --passphrase-fd 3 --cipher-algo AES256 --s2k-digest-algo SHA512 --s2k-count 65011712 --armor --symmetric --output "$out/primary-backup.asc" 3< <(printf '%s\n' "$passphrase")

# What a release does with the two online files: check both, then sign without a passphrase.
bash "$scripts/check-linux-package-key.sh" "$out/public-key.asc" "$subkey" > /dev/null
GNUPGHOME="$work/release" bash "$scripts/check-linux-signing-subkey.sh" "$out/public-key.asc" "$subkey" < "$out/signing-subkey.asc" > /dev/null
printf 'Cotal\n' > "$work/sample"
in_home release --local-user "$subkey!" --detach-sign --output "$work/sample.sig" "$work/sample"
in_home release --verify "$work/sample.sig" "$work/sample" 2> /dev/null || fail 'The signing subkey does not sign. Nothing was kept.'
# What a person does with the backup: open it with the passphrase and get the primary key back.
in_home restore --passphrase-fd 3 --decrypt "$out/primary-backup.asc" 3< <(printf '%s\n' "$passphrase") > "$work/primary.asc"
in_home restore --import "$work/primary.asc"
[[ $(secrets_of restore | awk '$1 == "sec" { print $2, $3 }') =~ ^"$primary"\ [^#]*$ ]] || fail 'The backup does not give the primary key back. Nothing was kept.'
kept=1

cat <<TEXT
The key is ready in $out.

Signing fingerprint: $subkey

Set these together with the storage settings, as desktop/README.md describes:
1. The GitHub variable COTAL_LINUX_REPOSITORY_PUBLIC_KEY: the whole text of public-key.asc.
2. The GitHub variable COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT: the fingerprint above.
3. The secret COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY in the GitHub environment linux-repository: the whole text of signing-subkey.asc. Then delete signing-subkey.asc.

Keep primary-backup.asc in two offline places, and its passphrase somewhere else.
TEXT
