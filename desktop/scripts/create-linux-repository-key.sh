#!/usr/bin/env bash
# Make the key of the Linux package repository, or add a new signing subkey to it. Run it on a Linux computer that is offline.
#   create-linux-repository-key.sh <new-folder>                       a new key
#   create-linux-repository-key.sh <new-folder> <primary-backup.asc>  a new signing subkey for the key in that backup
# It writes three files into the new folder:
#   public-key.asc      the public key that every package carries, with every signing subkey made so far
#   signing-subkey.asc  the new subkey, the only secret that goes online. It has no passphrase, because a release signs unattended
#   primary-backup.asc  the whole key, encrypted with the passphrase typed here. It stays offline
# The keys never expire. An installed package accepts only the public key it carries, so an expired key would end its updates.
# desktop/README.md says how a changed key reaches installed computers. Nothing secret is printed. The files are checked with
# the same scripts the release uses before the folder is kept.
set -euo pipefail
export LC_ALL=C
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
(( $# == 1 || $# == 2 )) || { printf 'Usage: %s <new-folder> [<primary-backup.asc>]\n' "$0" >&2; exit 2; }
out=$1 backup=${2-}
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ ! -e $out && ! -L $out ]] || fail "$out already exists. Nothing was made. Name a new folder."
(( $# == 1 )) || [[ -f $backup ]] || fail "There is no backup file at $backup. Nothing was made."

# One line, kept exactly as typed, spaces included.
if [[ -t 0 ]]; then
  IFS= read -rsp 'Passphrase of the offline backup: ' passphrase; printf '\n' >&2
  IFS= read -rsp 'Type it again: ' again; printf '\n' >&2
  [[ $passphrase == "$again" ]] || fail 'The two passphrases differ. Nothing was made.'
else
  IFS= read -r passphrase || true
fi
# Another computer has to produce the same bytes when the backup is opened, so only characters that are the same everywhere
# are accepted. Each of them is one byte, so the length below counts characters.
[[ $passphrase != *[!\ -~]* ]] || fail 'Use only unaccented letters, digits, spaces and common punctuation in the passphrase. Nothing was made.'
(( ${#passphrase} >= 16 )) || fail 'The passphrase needs at least 16 characters. Nothing was made.'

# The unencrypted key is written only to this folder. Linux keeps it in memory, and may move memory to swap space on a disk.
# The folder is removed on every exit the script can see.
[[ -d /dev/shm && -w /dev/shm ]] || fail 'This computer has no /dev/shm, so the key would have to be written to a disk. Nothing was made.'
work=$(mktemp -d -p /dev/shm)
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
# in_home with the passphrase on descriptor 3, never as an argument.
with_passphrase() { in_home "$@" 3< <(printf '%s\n' "$passphrase"); }
# The secret keys of a home, one line each: record type, fingerprint, and "#" when the secret part is missing.
secrets_of() { in_home "$1" --with-colons --list-secret-keys | awk -F: '$1 == "sec" || $1 == "ssb" { type = $1; stub = $15; next } $1 == "fpr" && type { print type, $10, stub; type = "" }'; }
subkeys_of() { secrets_of "$1" | awk '$1 == "ssb" { print $2 }'; }

earlier=''
if [[ -n $backup ]]; then
  with_passphrase make --passphrase-fd 3 --decrypt "$backup" > "$work/backup.asc" 2> /dev/null || fail 'The passphrase does not open that backup. Nothing was made.'
  in_home make --import "$work/backup.asc"
  earlier=$(subkeys_of make)
else
  in_home make --passphrase '' --quick-generate-key 'Cotal Linux packages' ed25519 cert never
fi
primary=$(secrets_of make | awk '$1 == "sec" && $3 != "#" { print $2 }')
[[ $primary =~ ^[0-9A-F]{40}$ ]] || fail 'There is not exactly one primary key with its secret part. Nothing was kept.'
in_home make --passphrase '' --quick-add-key "$primary" ed25519 sign never
subkey=$(subkeys_of make | grep -vxF -- "$earlier" || true)
[[ $subkey =~ ^[0-9A-F]{40}$ ]] || fail 'GnuPG did not add exactly one signing subkey. Nothing was kept.'

mkdir -- "$out"
made=1
in_home make --armor --export "$primary" > "$out/public-key.asc"
in_home make --armor --export-secret-subkeys "$subkey!" > "$out/signing-subkey.asc"
in_home make --armor --export-secret-keys "$primary" \
  | with_passphrase make --passphrase-fd 3 --cipher-algo AES256 --s2k-digest-algo SHA512 --s2k-count 65011712 --armor --symmetric --output "$out/primary-backup.asc"

# What a release does with the two online files: check both, then sign without a passphrase. An earlier subkey must still be
# in the public key, because it signs the releases that carry this public key to installed computers.
for one in $subkey $earlier; do bash "$scripts/check-linux-package-key.sh" "$out/public-key.asc" "$one" > /dev/null; done
GNUPGHOME="$work/release" bash "$scripts/check-linux-signing-subkey.sh" "$out/public-key.asc" "$subkey" < "$out/signing-subkey.asc" > /dev/null
printf 'Cotal\n' > "$work/sample"
in_home release --local-user "$subkey!" --detach-sign --output "$work/sample.sig" "$work/sample"
in_home release --verify "$work/sample.sig" "$work/sample" 2> /dev/null || fail 'The signing subkey does not sign. Nothing was kept.'
# What a person does with the backup: open it with the passphrase and get the same secret keys back.
with_passphrase restore --passphrase-fd 3 --decrypt "$out/primary-backup.asc" > "$work/restored.asc"
in_home restore --import "$work/restored.asc"
[[ $(secrets_of restore) == "$(secrets_of make)" ]] || fail 'The backup does not give the whole key back. Nothing was kept.'
kept=1

printf 'The key is ready in %s.\n\nSigning fingerprint: %s\n\n' "$out" "$subkey"
if [[ -z $backup ]]; then
  cat <<'TEXT'
Set these together with the repository address, as desktop/README.md describes:
1. The GitHub variable COTAL_LINUX_REPOSITORY_PUBLIC_KEY: the whole text of public-key.asc.
2. The GitHub variable COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT: the fingerprint above.
3. The secret COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY in the GitHub environment linux-repository: the whole text of signing-subkey.asc. Then delete signing-subkey.asc.

Keep primary-backup.asc in two offline places, and its passphrase somewhere else.
TEXT
else
  cat <<'TEXT'
Do these in order, as desktop/README.md describes:
1. Set only the GitHub variable COTAL_LINUX_REPOSITORY_PUBLIC_KEY, to the whole text of public-key.asc, and publish a release. The old subkey still signs it.
2. Give computers time to install that release. A computer that skips it refuses every update after step 3.
3. Set the variable COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT to the fingerprint above, and the secret COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY to the whole text of signing-subkey.asc. Then delete signing-subkey.asc.

Keep the new primary-backup.asc in two offline places in place of the old one.
TEXT
fi
