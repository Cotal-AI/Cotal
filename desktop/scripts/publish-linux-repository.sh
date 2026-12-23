#!/usr/bin/env bash
# Publish a repository that build-linux-repository.sh wrote. The packages stay on the GitHub release, and a static site holds the
# index files (see linux-repository-site.sh).
#
#   prepare <repository-directory> <pinned-public-key.asc> <tag> <new-site-directory>
#     Checks that the repository already published verifies with the pinned key and is older than this one. Then puts the
#     signed RPM packages on the release, reads every package back from it, and writes the site to deploy. A file the release
#     already holds is never replaced.
#   confirm <repository-directory> <site-directory>
#     After the deployment, reads every index file and every package back through the published address.
#
# Until the deployment, computers see the last published repository, so an interrupted run changes nothing for them.
set -euo pipefail
export LC_ALL=C

usage() {
  printf 'Usage: %s prepare <repository-directory> <pinned-public-key.asc> <tag> <new-site-directory>\n' "$0" >&2
  printf '       %s confirm <repository-directory> <site-directory>\n' "$0" >&2
  exit 2
}
fail() { printf '%s\n' "$*" >&2; exit 1; }
REFUSAL='Nothing was published.'
(( $# >= 3 )) || usage
source "$(dirname -- "${BASH_SOURCE[0]}")/linux-repository-site.sh"

mode=$1
repo=$(realpath -- "$2")
[[ -d $repo/apt || -d $repo/rpm ]] || fail "Not a built repository: $repo"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# Every file is a package in the folder of its release, or an index file. Anything else is refused.
packages=() indexes=()
while IFS= read -r -d '' path; do
  path=${path#"$repo"/}
  case $path in
    apt/pool/*/v*/*.deb | rpm/*/packages/v*/*.signed.rpm) packages+=("$path") ;;
    apt/dists/stable/Release | apt/dists/stable/Release.gpg | apt/dists/stable/InRelease) indexes+=("$path") ;;
    apt/dists/stable/main/binary-*/Packages* | apt/dists/stable/main/binary-*/by-hash/SHA*/*) indexes+=("$path") ;;
    rpm/*/repodata/*) indexes+=("$path") ;;
    *) fail "Unexpected repository file: $path" ;;
  esac
done < <(find "$repo" -type f -print0 | sort -z)

signed_at() { date -d "$(field Date "$1/apt/dists/stable/Release")" +%s; }
revision() { sed -n 's:.*<revision>\([0-9]\{1,20\}\)</revision>.*:\1:p' "$1" | head -n 1; }

prepare() {
  (( $# == 3 )) || usage
  local tag=$2 site=$3 live=$work/live dir arch old new assets name sum held path
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Not a release tag: $tag"
  [[ ! -e $site && ! -L $site ]] || fail "The site directory already exists: $site"
  for path in "${packages[@]}"; do
    [[ $path == */"$tag"/* ]] || fail "$path is not a package of $tag. $REFUSAL"
  done
  gpg --batch --yes --dearmor --output "$work/pinned.gpg" "$1"
  mkdir "$live"
  if [[ -d $repo/apt ]]; then
    mirror_apt "$live"
    [[ ! -f $live/apt/dists/stable/InRelease ]] || (( $(signed_at "$live") < $(signed_at "$repo") )) \
      || fail "The published APT repository is not older than this one. $REFUSAL"
  fi
  for dir in "$repo"/rpm/*/; do
    [[ -d $dir ]] || continue
    arch=$(basename "$dir")
    mirror_rpm "$arch" "$live"
    [[ -f $live/rpm/$arch/repodata/repomd.xml ]] || continue
    old=$(revision "$live/rpm/$arch/repodata/repomd.xml") new=$(revision "$dir/repodata/repomd.xml")
    [[ -n $old && -n $new ]] && (( old < new )) || fail "The published RPM repository is not older than this one. $REFUSAL"
  done

  # Signing gives an RPM package new bytes, so the release gets the signed one as a file of its own. The Debian package is
  # the release's own file.
  assets=$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/$tag" --jq '.assets[] | "\(.name) \(.digest)"')
  for path in "${packages[@]}"; do
    name=${path##*/} sum=$(digest "$repo/$path")
    held=$(awk -v name="$name" '$1 == name { print $2 }' <<< "$assets")
    if [[ -z $held && $name == *.signed.rpm ]]; then
      gh release upload "$tag" "$repo/$path" --repo "$GITHUB_REPOSITORY"
      held=sha256:$sum
    fi
    [[ $held == "sha256:$sum" ]] || fail "Release $tag does not hold this $name: ${held:-no such file}. $REFUSAL"
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 --max-time 600 -o "$work/package" -- "$releases_url/$tag/$name"
    [[ $(digest "$work/package") == "$sum" ]] || fail "Release $tag returned other bytes for $name. $REFUSAL"
  done

  # The previous index files that a checksum names stay, so a computer that has just read the previous signatures can finish.
  mkdir "$site"
  site=$(realpath -- "$site")
  while IFS= read -r -d '' path; do
    path=${path#"$live"/}
    case $path in
      */by-hash/* | rpm/*/repodata/*) [[ $path == */repomd.xml* ]] || (cd "$live" && cp --parents -- "$path" "$site") ;;
    esac
  done < <(find "$live" -type f -print0)
  for path in "${indexes[@]}"; do (cd "$repo" && cp --parents -- "$path" "$site"); done
  finish_site "$site"
  printf 'Release %s holds the %s packages; %s index files are ready to deploy.\n' "$tag" "${#packages[@]}" "${#indexes[@]}"
}

confirm() {
  (( $# == 1 )) || usage
  local path
  confirm_site "$(realpath -- "$1")"
  for path in "${packages[@]}"; do
    need "$path" "$work/package"
    [[ $(digest "$work/package") == "$(digest "$repo/$path")" ]] || fail "The published address returned other bytes for $path."
  done
  printf 'Published %s packages and %s index files.\n' "${#packages[@]}" "$confirmed"
}

case $mode in
  prepare) shift 2; prepare "$@" ;;
  confirm) REFUSAL='The deployed site is not the one prepared.'; shift 2; confirm "$@" ;;
  *) usage ;;
esac
