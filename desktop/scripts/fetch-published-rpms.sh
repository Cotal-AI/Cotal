#!/usr/bin/env bash
# Copy the RPM packages an earlier publication already put in the bucket, for build-linux-repository.sh to keep:
#   fetch-published-rpms.sh <new-output-directory> <package.rpm>...
# For each package, rpm/<arch>/<file name> is fetched into the output directory. It is skipped only when the bucket
# answers NoSuchKey, which names that object. Any other answer, a missing bucket or a bare 404 included, stops the run and
# leaves no partial file. Reads only; needs no signing material.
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
partial=$output/.partial err=$output/.get.err
trap 'rm -f -- "$partial" "$err"' EXIT

# A HEAD answer has no body, so its 404 cannot tell a missing key from a missing bucket or a wrong route; GetObject's error
# code comes from the body.
for package in "$@"; do
  [[ -f $package && $package == *.rpm ]] || fail "Not an RPM package: $package"
  key=rpm/$(rpm -qp --queryformat '%{ARCH}' "$package")/${package##*/}
  if aws --endpoint-url "$endpoint" s3api get-object --bucket "$bucket" --key "$key" "$partial" > /dev/null 2> "$err"; then
    mv -- "$partial" "$output/${package##*/}"
    printf 'Fetched the published %s.\n' "$key"
  elif grep -Fq '(NoSuchKey)' "$err"; then
    rm -f -- "$partial"
    printf 'The bucket holds no %s.\n' "$key"
  else
    cat "$err" >&2
    fail "Could not read $key from the bucket."
  fi
done
