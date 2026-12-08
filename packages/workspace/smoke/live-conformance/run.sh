#!/usr/bin/env bash
# The live conformance suite (plan 8.2) from a plain checkout, in one command:
#
#   packages/workspace/smoke/live-conformance/run.sh
#
# It builds the tree, then runs every harness found on PATH through the checklist and writes
# results.json and results.md to $COTAL_LIVE_OUT (default ./live-conformance-results).
#
#   COTAL_LIVE_INSTALL=1      first install the pinned harnesses into a private prefix
#                             ($COTAL_LIVE_PREFIX, default ~/.cache/cotal-live), never system-wide.
#   COTAL_LIVE_PROVIDER=real  use the operator's own logins and routes instead of the scripted
#                             provider; name the models with COTAL_LIVE_MODEL_<HARNESS> (and _2).
#   COTAL_LIVE_HARNESSES=codex,pi   COTAL_LIVE_CELLS=1,3,15   pick harnesses and cells.
#   COTAL_LIVE_SKIP_BUILD=1   use the tree as built.
#   COTAL_LIVE_STATIC_AUTH=1  use a private static-auth mesh for native control cells.
#   COTAL_LIVE_OPEN_MESH=1    verify refusals on an open mesh instead of using static auth.
set -euo pipefail
cd "$(dirname "$0")/../../../.."

PREFIX="${COTAL_LIVE_PREFIX:-$HOME/.cache/cotal-live}"
CODEX_VERSION="${COTAL_LIVE_CODEX_VERSION:-0.170.0}"
OPENCODE_VERSION="${COTAL_LIVE_OPENCODE_VERSION:-2.4.3}"
CLAUDE_VERSION="${COTAL_LIVE_CLAUDE_VERSION:-2.1.332}"
PI_VERSION="${COTAL_LIVE_PI_VERSION:-0.79.10}"
JCODE_VERSION="${COTAL_LIVE_JCODE_VERSION:-v0.99.0}"

install_harnesses() {
  mkdir -p "$PREFIX/bin"
  local log="$PREFIX/install.log"
  : > "$log"
  step() { printf '  %-10s ' "$1"; shift; if "$@" >> "$log" 2>&1; then echo ok; else echo "failed (see $log)"; fi; }
  echo "installing harnesses into $PREFIX"
  step codex npm install -g --prefix "$PREFIX" "@openai/codex@$CODEX_VERSION"
  step opencode npm install -g --prefix "$PREFIX" "@opencode/cli@$OPENCODE_VERSION"
  step claude npm install -g --prefix "$PREFIX" "@anthropic-ai/claude-code@$CLAUDE_VERSION"
  step pi npm install -g --prefix "$PREFIX" "@earendil-works/pi-coding-agent@$PI_VERSION"
  # Jcode's own installer verifies the release's SHA-256; it writes only under JCODE_INSTALL_DIR and HOME/.jcode.
  step jcode sh -c "curl -fsSL https://jcode.sh/install | JCODE_INSTALL_DIR='$PREFIX/bin' JCODE_VERSION='$JCODE_VERSION' bash"
  # Hermes runs through `uv run --project extensions/connector-hermes`, which pins Hermes itself.
  command -v uv > /dev/null || step uv sh -c "curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR='$PREFIX/bin' INSTALLER_NO_MODIFY_PATH=1 sh"
}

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
if command -v uv > /dev/null; then
  (cd extensions/connector-hermes && uv sync --quiet > /dev/null 2>&1 && uv run --quiet hermes --version 2>/dev/null | head -1) || echo "hermes: uv could not prepare the connector's Hermes"
fi

exec pnpm --silent smoke:live-conformance:live
