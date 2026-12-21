#!/usr/bin/env bash
# Copy the RPM packages an earlier publication already put in the bucket, for build-linux-repository.sh to keep:
#   fetch-published-rpms.sh <new-output-directory> <package.rpm>...
# For each package, rpm/<arch>/<file name> is fetched into the output directory when the bucket holds it, and skipped when
# it does not. Any other answer from the bucket stops the run. Reads only; needs no signing material.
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

s3() { aws --endpoint-url "$endpoint" s3api "$@"; }
for package in "$@"; do
  [[ -f $package && $package == *.rpm ]] || fail "Not an RPM package: $package"
  key=rpm/$(rpm -qp --queryformat '%{ARCH}' "$package")/${package##*/}
  if ! s3 head-object --bucket "$bucket" --key "$key" > /dev/null 2> "$output/.head.err"; then
    grep -Eq '\(404\)|Not Found' "$output/.head.err" || { cat "$output/.head.err" >&2; fail "Could not read $key from the bucket."; }
    printf 'The bucket holds no %s.\n' "$key"
    continue
  fi
  s3 get-object --bucket "$bucket" --key "$key" "$output/${package##*/}" > /dev/null || fail "Could not read $key from the bucket."
  printf 'Fetched the published %s.\n' "$key"
done
rm -f -- "$output/.head.err"
