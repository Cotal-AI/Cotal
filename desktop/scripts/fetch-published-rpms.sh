#!/usr/bin/env bash
# Copy the signed RPM packages an interrupted publication already put on the release, for build-linux-repository.sh to keep:
#   fetch-published-rpms.sh <new-output-directory> <tag> <package.rpm>...
# The release's list of files decides whether a package is there. A list or a download that fails stops the run. Reads only, with
# no signing material.
set -euo pipefail
export LC_ALL=C

fail() { printf '%s\n' "$*" >&2; exit 1; }
(( $# >= 3 )) && [[ ${GITHUB_REPOSITORY:-} == */* ]] || {
  printf 'Usage: %s <new-output-directory> <tag> <package.rpm>...\n' "$0" >&2
  printf 'Set GITHUB_REPOSITORY to the repository that holds the release.\n' >&2
  exit 2
}
output=$1 tag=$2
shift 2
[[ ! -e $output && ! -L $output ]] || fail "Output already exists: $output"
mkdir -p -- "$output"
assets=$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/$tag" --jq '.assets[].name')
for package in "$@"; do
  [[ -f $package && $package == *.rpm ]] || fail "Not an RPM package: $package"
  name=$(basename -- "$package" .rpm).signed.rpm
  if ! grep -Fxq -- "$name" <<< "$assets"; then printf 'Release %s holds no %s.\n' "$tag" "$name"; continue; fi
  gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern "$name" --dir "$output"
  [[ -f $output/$name ]] || fail "Release $tag lists $name, but it was not downloaded."
  printf 'Fetched the published %s.\n' "$name"
done
