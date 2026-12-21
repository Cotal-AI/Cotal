#!/usr/bin/env bash
# Copy the RPM packages an earlier publication already put in the bucket, for build-linux-repository.sh to keep:
#   fetch-published-rpms.sh <new-output-directory> <package.rpm>...
# For each package, the bucket is listed under rpm/<arch>/<file name> as JSON. The package is absent when the answer is
# null, an empty list, or a list of names without exactly that key, and fetched when the list names it. A failed listing
# or fetch stops the run with the bucket's message. Any other answer, empty output included, stops it with "Could not
# read the bucket's listing of <key>.", after jq's message when jq has one. No partial file is left. Reads only; needs jq,
# list and read access, and no signing material.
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

# Absence is read from the listing, never from error text, which can quote any error code. The listing is JSON because a
# key may hold a tab or a newline, which the text output uses as separators. Any other shape of answer is no proof of
# absence, so it stops the run.
for package in "$@"; do
  [[ -f $package && $package == *.rpm ]] || fail "Not an RPM package: $package"
  key=rpm/$(rpm -qp --queryformat '%{ARCH}' "$package")/${package##*/}
  if ! listing=$(s3 list-objects-v2 --bucket "$bucket" --prefix "$key" --query 'Contents[].Key' --output json 2> "$err"); then
    cat "$err" >&2
    fail "Could not list $key in the bucket."
  fi
  answer=$(jq -r --arg key "$key" '
    if . == null then "absent"
    elif type == "array" and all(.[]; type == "string") then (if any(.[]; . == $key) then "present" else "absent" end)
    else "unreadable" end' <<< "$listing" 2> "$err") || answer=
  case $answer in
    present) ;;
    absent) printf 'The bucket holds no %s.\n' "$key"; continue ;;
    *) cat "$err" >&2; fail "Could not read the bucket's listing of $key." ;;
  esac
  if ! s3 get-object --bucket "$bucket" --key "$key" "$partial" > /dev/null 2> "$err"; then
    cat "$err" >&2
    fail "Could not read $key from the bucket."
  fi
  mv -- "$partial" "$output/${package##*/}"
  printf 'Fetched the published %s.\n' "$key"
done
