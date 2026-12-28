# Sourced by publish-linux-repository.sh and refresh-linux-repository.sh, which each define fail(), a scratch folder in `work`
# with the pinned key in pinned.gpg, and REFUSAL, the words that end every refusal.
#
# The published repository is a static site that holds the index files and sends every package request on to the GitHub release
# that holds the package. A deployment replaces the whole site in one step, so both scripts write the next site in full.

site_url=${COTAL_LINUX_REPOSITORY_URL:-}
site_url=${site_url%/}
[[ $site_url == https://* || $site_url == http://127.0.0.1:* ]] || fail "Set COTAL_LINUX_REPOSITORY_URL to the repository's address."
[[ ${GITHUB_REPOSITORY:-} == */* ]] || fail 'Set GITHUB_REPOSITORY to the repository that holds the releases.'
# Another address is for the proof only, which serves the releases itself.
releases_url=${COTAL_LINUX_REPOSITORY_RELEASES_URL:-https://github.com/$GITHUB_REPOSITORY/releases/download}

digest() { sha256sum -- "$1" | cut -d' ' -f1; }
field() { sed -n "s/^$1: //p" "$2" | head -n 1; }

# get <path> <file>: 0 with the published file saved, 1 when the site has no such file. Any other answer stops the run.
get() {
  local code
  code=$(curl -sSL --retry 3 --max-time 600 -o "$2" -w '%{http_code}' -- "$site_url/$1") || fail "Could not read $site_url/$1. $REFUSAL"
  case $code in
    200) ;;
    404) rm -f -- "$2"; return 1 ;;
    *) fail "$site_url/$1 answered HTTP $code. $REFUSAL" ;;
  esac
}
need() { get "$1" "$2" || fail "The published repository has no $1. $REFUSAL"; }

# The published APT index files, written under <directory> as a repository holds them: InRelease verified with the pinned key,
# Release as it signs it, and every index with its signed digest. Writes no InRelease when the site has none.
mirror_apt() {
  local dists=$1/apt/dists/stable sum name index
  mkdir -p "$dists"
  get apt/dists/stable/InRelease "$dists/InRelease" || return 0
  gpgv --keyring "$work/pinned.gpg" --output "$dists/Release" "$dists/InRelease" 2> /dev/null \
    || fail "The published InRelease does not verify with the pinned key. $REFUSAL"
  while read -r sum _ name; do
    [[ $name =~ ^main/binary-[a-z0-9]+/Packages(\.gz)?$ ]] || continue
    index=$dists/$name
    mkdir -p "${index%/*}/by-hash/SHA256" "${index%/*}/by-hash/SHA512"
    need "apt/dists/stable/${name%/*}/by-hash/SHA256/$sum" "$index"
    [[ $(digest "$index") == "$sum" ]] || fail "The published index $name does not match its signed digest. $REFUSAL"
    cp -- "$index" "${index%/*}/by-hash/SHA256/$sum"
    cp -- "$index" "${index%/*}/by-hash/SHA512/$(sha512sum -- "$index" | cut -d' ' -f1)"
  done < <(awk '/^SHA256:/ { on = 1; next } /^[^ ]/ { on = 0 } on { print $1, $2, $3 }' "$dists/Release")
}

# Each <data> entry of a repomd.xml: "<type> <location> <sha256>".
repomd_entries() {
  tr '\n' ' ' < "$1" | sed 's/<data /\n<data /g' \
    | sed -n 's:^<data type="\([a-z_]*\)".*<checksum type="sha256">\([0-9a-f]\{64\}\)</checksum>.*<location href="\([^"]*\)".*:\1 \3 \2:p'
}

# The published RPM index files for <architecture>, written under <directory>: repomd.xml verified with the pinned key and every
# index it names with its signed digest. Writes no repomd.xml when the site has none.
mirror_rpm() {
  local base=rpm/$1 data=$2/rpm/$1/repodata entries href sum
  mkdir -p "$data"
  get "$base/repodata/repomd.xml" "$data/repomd.xml" || return 0
  need "$base/repodata/repomd.xml.asc" "$data/repomd.xml.asc"
  gpgv --keyring "$work/pinned.gpg" "$data/repomd.xml.asc" "$data/repomd.xml" 2> /dev/null \
    || fail "The published repomd.xml does not verify with the pinned key. $REFUSAL"
  entries=$(repomd_entries "$data/repomd.xml")
  [[ -n $entries && $(wc -l <<< "$entries") == "$(grep -o '<data ' "$data/repomd.xml" | wc -l)" ]] \
    || fail "The published repomd.xml names an index that cannot be read. $REFUSAL"
  while read -r _ href sum; do
    [[ $href =~ ^repodata/[0-9A-Za-z._-]+$ ]] || fail "The published repomd.xml names an index outside its folder. $REFUSAL"
    need "$base/$href" "$2/$base/$href"
    [[ $(digest "$2/$base/$href") == "$sum" ]] || fail "The published $href does not match its signed digest. $REFUSAL"
  done <<< "$entries"
}

# The text of an RPM index file, by the compression its name gives.
index_text() {
  case $1 in
    *.gz) zcat -- "$1" ;; *.zst) zstd -dcq -- "$1" ;; *.xz) xzcat -- "$1" ;; *.bz2) bzcat -- "$1" ;;
    *) return 1 ;;
  esac
}

# The Cotal version one part of a repository mirrored under <directory> lists, `apt` or `rpm/<architecture>`, only when its index
# lists exactly one package, named cotal, with a release version.
listed_version() {
  local text names versions
  if [[ $2 == apt ]]; then
    text=$(cat -- "$1"/apt/dists/stable/main/binary-*/Packages 2> /dev/null) || return 1
    names=$(sed -n 's/^Package: //p' <<< "$text") versions=$(sed -n 's/^Version: //p' <<< "$text")
  else
    text=$(repomd_entries "$1/$2/repodata/repomd.xml" | awk '$1 == "primary" { print $2 }')
    text=$(index_text "$1/$2/$text" | tr '\n' ' ' | sed 's/<package type="rpm">/\n&/g') || return 1
    names=$(sed -n 's:^<package type="rpm">.*<name>\([^<]*\)</name>.*:\1:p' <<< "$text")
    versions=$(sed -n 's:^<package type="rpm">.*<version epoch="0" ver="\([^"]*\)" rel="[^"]*"/>.*:\1:p' <<< "$text")
  fi
  [[ $names == cotal && $versions =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  printf '%s\n' "$versions"
}

# served_version <directory> <part>...: mirrors the published index files into <directory> and sets `served` to the one Cotal
# version their signed indexes list. The address must hold every part named and no other: a site is deployed whole, so a part that
# is left out is gone. `served` stays empty only when the address holds nothing of a repository and none was published before,
# which COTAL_LINUX_REPOSITORY_REFRESH=true says one was. Anything between the two is refused, because nothing then says which
# version computers get.
served_version() {
  local into=$1 part path signed version
  local -a parts held=() rest
  shift
  parts=("$@") served=
  for part in apt rpm/x86_64; do [[ " $* " == *" $part "* ]] || parts+=("$part"); done
  for part in "${parts[@]}"; do
    if [[ $part == apt ]]; then
      mirror_apt "$into"
      signed=$into/apt/dists/stable/InRelease
      rest=(apt/dists/stable/Release apt/dists/stable/Release.gpg apt/dists/stable/main/binary-amd64/Packages)
    else
      mirror_rpm "${part#rpm/}" "$into"
      signed=$into/$part/repodata/repomd.xml
      rest=("$part/repodata/repomd.xml.asc")
    fi
    if [[ -f $signed ]]; then held+=("$part"); continue; fi
    for path in "${rest[@]}"; do
      ! get "$path" "$work/rest" || fail "The published repository has $path but not the signed index it belongs to. $REFUSAL"
    done
  done
  if (( ${#held[@]} == 0 )); then
    [[ ${COTAL_LINUX_REPOSITORY_REFRESH:-false} != true ]] \
      || fail "$site_url serves no repository, but one has been published there: its refresh is on. $REFUSAL"
    return 0
  fi
  [[ $(printf '%s\n' "${held[@]}" | sort) == "$(printf '%s\n' "$@" | sort)" ]] \
    || fail "The published repository holds ${held[*]}, and this needs $*. $REFUSAL"
  for part in "${held[@]}"; do
    version=$(listed_version "$into" "$part") || fail "The published $part index does not list one Cotal version. $REFUSAL"
    [[ -z $served || $served == "$version" ]] || fail "The published repository lists both Cotal $served and Cotal $version. $REFUSAL"
    served=$version
  done
}

# The rules of the site: a package request goes to the release its folder names, and a missing file answers 404, which the
# host does only for a site that has a 404 page.
finish_site() {
  {
    printf '/apt/pool/:arch/:tag/:file %s/:tag/:file 302\n' "$releases_url"
    printf '/rpm/:arch/packages/:tag/:file %s/:tag/:file 302\n' "$releases_url"
  } > "$1/_redirects"
  printf '<!doctype html>\n<title>Cotal Linux packages</title>\n<p>This address serves the Cotal package repository to apt and dnf. There is nothing here to read.</p>\n' > "$1/404.html"
}

# Reads every index file of a deployed site back from the published address. The previous deployment can answer for a moment, so
# a file that differs is read again until COTAL_LINUX_REPOSITORY_WAIT seconds have passed (300 when unset).
confirm_site() {
  local site=$1 deadline=$(( SECONDS + ${COTAL_LINUX_REPOSITORY_WAIT:-300} )) path
  confirmed=0
  while IFS= read -r -d '' path; do
    path=${path#"$site"/}
    [[ $path != _redirects && $path != 404.html ]] || continue
    until get "$path" "$work/remote" && [[ $(digest "$work/remote") == "$(digest "$site/$path")" ]]; do
      (( SECONDS < deadline )) || fail "The published address does not serve the deployed $path."
      sleep 5
    done
    confirmed=$(( confirmed + 1 ))
  done < <(find "$site" -type f -print0 | sort -z)
  (( confirmed > 0 )) || fail 'The site holds no index files.'
}
