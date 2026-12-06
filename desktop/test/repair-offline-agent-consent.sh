export PATH=$HOME/.local/opt/node-v24.21.0-linux-x64/bin:$HOME/.local/bin:$PATH; umask 022
set -euo pipefail
lane=$HOME/fx12319
tree=$PWD
test "$#" = 1 && test "$1" = --real-systemd
test "$(id -un)" = svc5
mkdir -p "$lane"
export FX_CASE FX_APP FX_CLI
FX_CASE=$(mktemp -d "$lane/repair-offline-consent.XXXXXX")
FX_APP=$FX_CASE/app
FX_CLI=$FX_CASE/cli
export XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u)/bus"
unset COTAL_HOME XDG_CONFIG_HOME
export TMPDIR="$FX_CASE/tmp" DO_NOT_TRACK=1 COTAL_TELEMETRY=off COTAL_SKIP_CONNECTOR_SEED=1 CI=true
lock=$HOME/SERVICE.lock
unit=$HOME/.config/systemd/user/cotal-daemon.service
backup=$FX_CASE/backup
mkdir -m 700 "$TMPDIR" "$backup" "$FX_APP" "$FX_CLI"
if [ -f BASELINE_COMMIT ]; then cat BASELINE_COMMIT; else git rev-parse HEAD; fi
cp -a bin/dist bin/package.json "$FX_APP/"
ln -s "$tree/bin/node_modules" "$FX_APP/node_modules"
printf '{}\n' > "$FX_APP/desktop-runtime.json"
cp -a bin/dist bin/package.json "$FX_CLI/"
ln -s "$tree/bin/node_modules" "$FX_CLI/node_modules"
uptime
while awk '{exit !($1 > 12)}' /proc/loadavg; do sleep 25; done
uptime
node bin/scripts/copy-seeded-connectors.mjs
cp -a bin/seeded-connectors "$FX_CLI/"
cp -a bin/seeded-connectors "$FX_APP/"
if ! mkdir "$lock"; then cat "$lock/owner" >&2; exit 1; fi
restore=0
prepared_cotal=0
prepared_config=0
hash_cotal() { (cd "$1" && find . -type f -print0 | sort -z | xargs -0r sha256sum); }
cleanup() {
  if [ "$restore" = 1 ]; then
    if [ -e "$unit" ] || [ -e "$unit.d" ] || [ -S "$XDG_RUNTIME_DIR/cotal/daemon.sock" ]; then
      echo 'Fixture service state still present; leaving the lock and backup in place' >&2
      return 1
    fi
    local dir key
    for key in cotal config; do
      if [ "$key" = cotal ]; then dir=$HOME/.cotal; else dir=$HOME/.config/cotal; fi
      if [ "$key" = cotal ] && [ "$prepared_cotal" = 0 ]; then continue; fi
      if [ "$key" = config ] && [ "$prepared_config" = 0 ]; then continue; fi
      if [ -e "$dir" ]; then mv -- "$dir" "$FX_CASE/fixture-$key"; fi
      if [ -e "$backup/$key" ]; then mv -- "$backup/$key" "$dir"; fi
    done
    if [ -f "$FX_CASE/original-cotal.sha256" ]; then
      hash_cotal "$HOME/.cotal" | cmp "$FX_CASE/original-cotal.sha256" -
      echo 'Verified original ~/.cotal file hashes after restoration.'
    fi
    systemctl --user unset-environment DO_NOT_TRACK
    systemctl --user daemon-reload
  fi
  rm -- "$lock/owner"
  rmdir -- "$lock"
}
trap cleanup EXIT
printf 'never-stop #12319 %s\n' "$(date -u +%FT%TZ)" > "$lock/owner"
for path in "$HOME/.cotal" "$HOME/.config/cotal" "$unit" "$unit.d"; do ls -ld "$path" || :; done
systemctl --user list-units 'cotal*' --all --no-pager
ps -u "$(id -u)" -o pid=,args= | grep -E '[c]otal.*daemon serve|[d]aemon-native\.js' || :
load=$(systemctl --user show cotal-daemon.service -p LoadState --value || :)
test "$load" = not-found
test ! -e "$unit" && test ! -e "$unit.d" && test ! -e "$XDG_RUNTIME_DIR/cotal/daemon.sock"
test "$(loginctl show-user "$(id -un)" -p Linger --value)" = yes
test -z "$(systemctl --user show-environment | grep '^DO_NOT_TRACK=' || :)"
for path in "$HOME/.cotal" "$HOME/.config/cotal"; do test ! -L "$path"; done
restore=1
if [ -e "$HOME/.cotal" ]; then
  hash_cotal "$HOME/.cotal" > "$FX_CASE/original-cotal.sha256"
  mv -- "$HOME/.cotal" "$backup/cotal"
fi
prepared_cotal=1
if [ -e "$HOME/.config/cotal" ]; then mv -- "$HOME/.config/cotal" "$backup/config"; fi
prepared_config=1
systemctl --user set-environment DO_NOT_TRACK=1
uptime
node --import tsx desktop/test/repair-offline-agent-consent.mts
