#!/usr/bin/env bash
# The live conformance suite (plan 8.2) from a plain checkout, in one command:
#
#   packages/workspace/smoke/live-conformance/run.sh [harness...] [--cells=1,3,15]
#
# It builds the tree, then runs every harness found on PATH through the checklist and writes
# results.json and results.md to $COTAL_LIVE_OUT (default ./live-conformance-results). Arguments go
# to the suite unchanged.
#
#   COTAL_LIVE_INSTALL=1      first install the pinned harnesses (only the ones picked, when any are)
#                             into a private prefix ($COTAL_LIVE_PREFIX, default ~/.cache/cotal-live),
#                             never system-wide. An install that fails stops the run.
#   COTAL_LIVE_PROVIDER=real  use the operator's own logins and routes instead of the scripted
#                             provider; name the models with COTAL_LIVE_MODEL_<HARNESS> (and _2).
#   COTAL_LIVE_HARNESSES=codex,pi   COTAL_LIVE_CELLS=1,3,15   pick harnesses and cells.
#   COTAL_LIVE_SKIP_BUILD=1   use the tree as built.
#   COTAL_LIVE_STATIC_AUTH=1  use a private static-auth mesh for native control cells.
#   COTAL_LIVE_OPEN_MESH=1    verify refusals on an open mesh instead of using static auth.
#   COTAL_LIVE_USER_AUTH=1    run on a local user-auth mesh: a disposable sign-in against a local identity
#                             provider, with no external account. Not with the static or open switch.
#                             Start the suite through this script: it preloads the auth package.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../../.."

PREFIX="${COTAL_LIVE_PREFIX:-$HOME/.cache/cotal-live}"
CHECKSUMS="${COTAL_LIVE_CHECKSUMS:-packages/workspace/smoke/live-conformance/checksums.sha256}"
CODEX_VERSION="${COTAL_LIVE_CODEX_VERSION:-0.173.0}"
OPENCODE_VERSION="${COTAL_LIVE_OPENCODE_VERSION:-2.4.3}"
CLAUDE_VERSION="${COTAL_LIVE_CLAUDE_VERSION:-2.1.332}"
PI_VERSION="${COTAL_LIVE_PI_VERSION:-1.7.0}"
JCODE_VERSION="${COTAL_LIVE_JCODE_VERSION:-v0.99.0}"
UV_VERSION="${COTAL_LIVE_UV_VERSION:-0.13.15}"

picked=()
for arg in "$@"; do [[ "$arg" == -* || "$arg" =~ ^[0-9]+$ ]] || picked+=("$arg"); done
if ((${#picked[@]} == 0)) && [[ -n "${COTAL_LIVE_HARNESSES:-}" ]]; then IFS=, read -ra picked <<< "$COTAL_LIVE_HARNESSES"; fi

want() {
  ((${#picked[@]} == 0)) && return 0
  local name
  for name in "${picked[@]}"; do [[ "$name" == "$1" || ("$1" == claude && "$name" == claude-structured) ]] && return 0; done
  return 1
}

# Download $1 as $3 and keep it only if its SHA-256 is the one committed in $CHECKSUMS under $2.
# COTAL_LIVE_CHECKSUMS and COTAL_LIVE_ASSET_ROOT (a local directory laid out as the keys are) exist for
# the install guard smoke, which sources this file to call the install functions; the hash is still
# checked against the checksum file.
fetch_pinned() {
  local url="$1" key="$2" out="$3" sum
  sum="$(awk -v key="$key" '$2 == key { print $1 }' "$CHECKSUMS")"
  [[ -n "$sum" ]] || { echo "no SHA-256 committed for $key in $CHECKSUMS"; return 1; }
  [[ -z "${COTAL_LIVE_ASSET_ROOT:-}" ]] || url="file://$COTAL_LIVE_ASSET_ROOT/$key"
  curl -fsSL --retry 2 "$url" -o "$out" || { echo "download failed for $key"; return 1; }
  printf '%s  %s\n' "$sum" "$out" | sha256sum -c --quiet - > /dev/null 2>&1 || { echo "SHA-256 mismatch for $key"; return 1; }
}

linux_arch() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) echo x86_64 ;;
    Linux-aarch64 | Linux-arm64) echo aarch64 ;;
    *) echo "no pinned asset for $(uname -s) $(uname -m)" >&2; return 1 ;;
  esac
}

install_jcode() {
  local arch asset dir tmp
  arch="$(linux_arch)" || return 1
  asset="jcode-linux-$arch"; dir="$PREFIX/jcode/$JCODE_VERSION"; tmp="$(mktemp -d)"
  fetch_pinned "https://github.com/1jehuang/jcode/releases/download/$JCODE_VERSION/$asset.tar.gz" "jcode/$JCODE_VERSION/$asset.tar.gz" "$tmp/jcode.tar.gz" \
    && mkdir -p "$dir" \
    && tar xzf "$tmp/jcode.tar.gz" -C "$dir" \
    && mv "$dir/$asset" "$dir/jcode" \
    && ln -sfn "$dir/jcode" "$PREFIX/bin/jcode"
  local status=$?
  rm -rf "$tmp"
  return $status
}

install_uv() {
  local arch asset tmp
  arch="$(linux_arch)" || return 1
  asset="uv-$arch-unknown-linux-gnu"; tmp="$(mktemp -d)"
  fetch_pinned "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/$asset.tar.gz" "uv/$UV_VERSION/$asset.tar.gz" "$tmp/uv.tar.gz" \
    && tar xzf "$tmp/uv.tar.gz" -C "$PREFIX/bin" --strip-components=1
  local status=$?
  rm -rf "$tmp"
  return $status
}

install_harnesses() {
  mkdir -p "$PREFIX/bin"
  local log="$PREFIX/install.log"
  : > "$log"
  step() {
    local name="$1"
    shift
    printf '  %-10s ' "$name"
    if "$@" >> "$log" 2>&1; then echo ok; else echo failed; echo "install failed: $name (see $log)" >&2; exit 1; fi
  }
  echo "installing harnesses into $PREFIX"
  ! want codex || step codex npm install -g --prefix "$PREFIX" "@openai/codex@$CODEX_VERSION"
  ! want opencode || step opencode npm install -g --prefix "$PREFIX" "@opencode/cli@$OPENCODE_VERSION"
  ! want claude || step claude npm install -g --prefix "$PREFIX" "@anthropic-ai/claude-code@$CLAUDE_VERSION"
  ! want pi || step pi npm install -g --prefix "$PREFIX" "@earendil-works/pi-coding-agent@$PI_VERSION"
  ! want jcode || step jcode install_jcode
  # Hermes runs through `uv run --project extensions/connector-hermes`, which pins Hermes itself.
  ! want hermes || command -v uv > /dev/null || step uv install_uv
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0

[[ "${COTAL_LIVE_INSTALL:-}" == 1 ]] && install_harnesses
export COTAL_LIVE_BIN_PATH="$PREFIX/bin${COTAL_LIVE_BIN_PATH:+:$COTAL_LIVE_BIN_PATH}"
export PATH="$COTAL_LIVE_BIN_PATH:$PATH"

if [[ "${COTAL_LIVE_SKIP_BUILD:-}" != 1 ]]; then
  pnpm install --frozen-lockfile > /dev/null
  pnpm build > "${TMPDIR:-/tmp}/cotal-live-build.log" 2>&1 || { echo "build failed: ${TMPDIR:-/tmp}/cotal-live-build.log"; exit 1; }
  pnpm --filter cotal-ai seeded-connectors > /dev/null
fi
command -v nats-server > /dev/null || { echo "nats-server is not on PATH"; exit 1; }
# Hermes runs through `uv run --project`, whose first run resolves and installs Hermes: do that once
# here, so a seat's first start is not spent installing past the Manager's join wait.
if want hermes && command -v uv > /dev/null; then
  (cd extensions/connector-hermes && uv sync --quiet > /dev/null 2>&1 && uv run --quiet hermes --version 2>/dev/null | head -1) || echo "hermes: uv could not prepare the connector's Hermes"
fi

status=0
if [[ "${COTAL_LIVE_USER_AUTH:-}" == 1 ]]; then
  # The suite's owner client resolves the auth provider by name, so this one process loads the auth
  # package first. The flag is on this call alone: the seats and the fixture start without it.
  pnpm --silent exec tsx --import ./implementations/auth/smoke/_register-auth-provider.ts packages/workspace/smoke/live-conformance.live.ts "$@" || status=$?
else
  pnpm --silent smoke:live-conformance:live "$@" || status=$?
fi

# Each harness heading, its tally and every cell row, one "INFO " line each, so a runner that keeps only
# those lines still shows the version and every cell's result.
results="${COTAL_LIVE_OUT:-live-conformance-results}/results.md"
selected=0
[[ -n "${COTAL_LIVE_CELLS:-}" ]] && selected=1
for arg in "$@"; do [[ "$arg" == --cells=* || "$arg" =~ ^[0-9]+$ ]] && selected=1; done
if [[ -f "$results" ]]; then
  # With no cell selection, a number missing from a harness's rows is a cell the suite skips for it.
  awk -v selected="$selected" '
    /^## / { prev = 0 }
    /^\| [0-9]+ \|/ {
      n = $2 + 0
      if (!selected) for (i = prev + 1; i < n; i++) print "| " i " | (no cell for this harness) |"
      prev = n
    }
    /^(## |Model: |> |\| [0-9]+ \|)/ { print }
  ' "$results" | sed 's/^/INFO /'
else
  echo "INFO no results file at $results"
fi
exit "$status"
