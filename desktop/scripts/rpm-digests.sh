# Sourced by build-linux-repository.sh and refresh-linux-repository.sh, which each define fail() and name their refusal in
# RPM_DIGESTS_REFUSAL. Signing changes neither digest, so two packages with the same pair are the same package.

# "<header sha256> <payload sha256>", which signing does not change. RPM 6 names the payload digest PAYLOADSHA256 and has no
# PAYLOADDIGEST, and it answers a query for an unknown tag with empty output and success, so the tag is chosen from the ones
# this rpm lists and the answer must hold two digests.
rpm_digests() {
  local tags payload answer
  tags=$(rpm --querytags)
  if grep -qx PAYLOADSHA256 <<< "$tags"; then payload=PAYLOADSHA256
  elif grep -qx PAYLOADDIGEST <<< "$tags"; then payload=PAYLOADDIGEST
  else fail "Cannot read the digests of ${1##*/}. $RPM_DIGESTS_REFUSAL"
  fi
  answer=$(rpm -qp --nosignature --queryformat "%{SHA256HEADER} %{$payload}" "$1") || answer=
  [[ $answer =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ ]] || fail "Cannot read the digests of ${1##*/}. $RPM_DIGESTS_REFUSAL"
  printf '%s\n' "$answer"
}
