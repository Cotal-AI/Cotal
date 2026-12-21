#!/usr/bin/env bash
# Copy the RPM packages an earlier publication already put in the bucket, for build-linux-repository.sh to keep:
#   fetch-published-rpms.sh <new-output-directory> <package.rpm>...
# For each package, the bucket is listed under rpm/<arch>/<file name>. The package is absent only when that listing
# succeeds and names no object with exactly that key; it is fetched when it does. Any failed listing or fetch stops the
# run with the bucket's message and leaves no partial file. Reads only; needs list and read access and no signing material.
set -euo pipefail
export LC_ALL=C

usage() {
  printf 'Usage: %s <new-output-directory> <package.rpm>...\n' "$0" >&2
  printf 'Set COTAL_LINUX_REPOSITORY_BUCKET and COTAL_LINUX_REPOSITORY_ENDPOINT, and the S3 credentials in the AWS_* variables.\n' >&2
  exit 2
}
fail() { printf '%s\n' "$*" >&2; exit 1; }

(( $# >= 2 )) || usage
output=$1
shift
bucket=${COTAL_LINUX_REPOSITORY_BUCKET:-}
endpoint=${COTAL_LINUX_REPOSITORY_ENDPOINT:-}
[[ -n $bucket && $endpoint == http*://* ]] || usage
[[ ! -e $output && ! -L $output ]] || fail "Output already exists: $output"
mkdir -p -- "$output"
partial=$output/.partial err=$output/.s3.err
trap 'rm -f -- "$partial" "$err"' EXIT

s3() { aws --endpoint-url "$endpoint" s3api "$@"; }

# Absence is read from the listing, which is structured, never from error text: a message can quote any error code.
for package in "$@"; do
  [[ -f $package && $package == *.rpm ]] || fail "Not an RPM package: $package"
  key=rpm/$(rpm -qp --queryformat '%{ARCH}' "$package")/${package##*/}
  if ! listing=$(s3 list-objects-v2 --bucket "$bucket" --prefix "$key" --query 'Contents[].Key' --output text 2> "$err"); then
    cat "$err" >&2
    fail "Could not list $key in the bucket."
  fi
  if ! grep -Fxq -- "$key" <<< "${listing//$'\t'/$'\n'}"; then
    printf 'The bucket holds no %s.\n' "$key"
    continue
  fi
  if ! s3 get-object --bucket "$bucket" --key "$key" "$partial" > /dev/null 2> "$err"; then
    cat "$err" >&2
    fail "Could not read $key from the bucket."
  fi
  mv -- "$partial" "$output/${package##*/}"
  printf 'Fetched the published %s.\n' "$key"
done
