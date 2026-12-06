#!/usr/bin/env bash
# This cell installs a real system package and starts a native user service.
set -euo pipefail
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
test "$(uname -m)" = x86_64
test "$(id -u)" -ne 0
: "${RUNNER_TEMP:?}"

work="$RUNNER_TEMP/three-copy-diagnostics"
evidence="$work/evidence"
runtime="/run/user/$(id -u)"

download_deb() {
  local version=$1 sha256=$2 name="Cotal_${1}_amd64.deb"
  gh release download "v$version" --repo Cotal-AI/Cotal --pattern "$name" --dir "$work"
  printf '%s  %s\n' "$sha256" "$work/$name" | sha256sum --check
  test "$(dpkg-deb -f "$work/$name" Package)" = cotal
  test "$(dpkg-deb -f "$work/$name" Version)" = "$version"
  test "$(dpkg-deb -f "$work/$name" Architecture)" = amd64
}

cache_npm_release() {
  local version=$1 sha512=$2 archive="$work/cotal-ai-${1}.tgz"
  local url="https://registry.npmjs.org/cotal-ai/-/cotal-ai-${version}.tgz"
  npm view --registry=https://registry.npmjs.org "cotal-ai@$version" dist --json |
    jq -e --arg url "$url" --arg integrity "sha512-$sha512" \
      '.tarball == $url and .integrity == $integrity' >/dev/null
  # Pack by name so npm verifies the registry integrity and warms the same
  # cache the unmodified installer uses. Then independently verify the bytes.
  npm pack "cotal-ai@$version" --pack-destination "$work" --loglevel=error
  test "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" = "$sha512"
}

prepare() {
  mkdir -m 700 "$work" "$evidence"
  test ! -e "$HOME/.cotal"
  test ! -e "$HOME/.local/bin/cotal"
  test ! -e "$HOME/.local/share/cotal"
  test ! -e "$HOME/.claude.json"
  test ! -e /usr/bin/cotal
  download_deb 0.189.0 b9112d04b4353447f7f6f4701ab35d4313c4c6bf0992a53621b64f33878f3d5c
  # 0.189.0 predates command-line adoption. Extract a second app only to probe
  # the operation that shipped later; it does not become an installed copy.
  download_deb 0.197.1 2dfd8ac38d250575cdde09ba34b9362dcd076d597259cd744758276bf6779d29
  unset GH_TOKEN GITHUB_TOKEN
  dpkg-deb -x "$work/Cotal_0.197.1_amd64.deb" "$work/adoption-probe"

  export npm_config_cache="$work/npm-cache" npm_config_prefer_offline=true
  export npm_config_registry=https://registry.npmjs.org
  export DO_NOT_TRACK=1 COTAL_NO_UPDATE_CHECK=1
  export PATH="$HOME/.local/bin:$work/npm-global/bin:$PATH"

  # Use an independently pinned historical installer, never the moving get.cotal.ai URL.
  local installer_commit=1fa7d3f8b9c33aa3b4c6365f2cea16c409c96477
  curl -fsSL "https://raw.githubusercontent.com/Cotal-AI/Cotal/$installer_commit/install.sh" -o "$work/install.sh"
  printf '%s  %s\n' 292cb0f669e0243bdc0a805a56e1da678bb4bb1b6ffe8270e678dfb7c8688c7f "$work/install.sh" | sha256sum --check
  cache_npm_release 0.192.0 'x/XQj60dEwSxYhkQtxckpJoWVST0A15FYZXsTROruJs35zR/yjby+HQalsLBpY6GFTduq/rjGIIccPlSuiYKqA=='
  cache_npm_release 0.176.2 'QU8m6LIKCA0Db6dOgtpF7jLb0WOL7ul7ZdydpwWheuHs/LIBsgG4i5rDJVQQnybsnqEHbkAZp79OBqFmIOBjPA=='
  sh "$work/install.sh" --version 0.192.0 --no-setup --no-modify-path
  test "$(jq -r .version "$HOME/.local/share/cotal/lib/node_modules/cotal-ai/package.json")" = 0.192.0
  npm install -g --prefix "$work/npm-global" "$work/cotal-ai-0.176.2.tgz" --no-audit --no-fund
  test "$(jq -r .version "$work/npm-global/lib/node_modules/cotal-ai/package.json")" = 0.176.2

  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends "$work/Cotal_0.189.0_amd64.deb"
  test "$(dpkg-query -W -f='${Version}' cotal)" = 0.189.0
  test "$(command -v cotal)" = "$HOME/.local/bin/cotal"

  local broker=nats-server-v2.14.0-linux-amd64
  curl -fsSL "https://github.com/nats-io/nats-server/releases/download/v2.14.0/$broker.tar.gz" -o "$work/nats.tar.gz"
  printf '%s  %s\n' 3d8b74dfad39af184c765a6dd120441ed1c648d6672eddf6b304f222661251b8 "$work/nats.tar.gz" | sha256sum --check
  tar -xzf "$work/nats.tar.gz" -C "$work"

  sudo loginctl enable-linger "$USER"
  sudo systemctl start "user@$(id -u).service"
  test -S "$runtime/bus"
}

observe() {
  unset GH_TOKEN GITHUB_TOKEN
  export XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus"
  export COTAL_HOME="$HOME/.cotal" XDG_CONFIG_HOME="$HOME/.config"
  export npm_config_cache="$work/npm-cache" npm_config_prefer_offline=true
  export npm_config_registry=https://registry.npmjs.org
  export PATH="$HOME/.local/bin:$work/npm-global/bin:$work/nats-server-v2.14.0-linux-amd64:$PATH"
  systemctl --user show-environment >/dev/null
  node --import tsx scripts/three-copy-diagnostics.mjs "$work"
}

case "${1:-}" in
  prepare) prepare ;;
  observe) observe ;;
  *) exit 2 ;;
esac
