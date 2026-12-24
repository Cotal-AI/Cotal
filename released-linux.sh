#!/usr/bin/env bash
# Trial, not for merge: the published Linux package with its background service, updated from Cotal's own repository.
set -uo pipefail
FROM=$1 TO=$2; export DO_NOT_TRACK=1 XDG_RUNTIME_DIR=/run/user/$(id -u); bad=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got '$2', expected '$3'"; bad=$((bad+1)); fi; }
sudo loginctl enable-linger "$USER"; for i in $(seq 30); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 1; done
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus; export PATH=/usr/lib/Cotal/bin:$PATH
sudo apt-get update > /dev/null; sudo apt-get install -y "./Cotal_${FROM}_amd64.deb" > install.log 2>&1 || tail -20 install.log
package() { dpkg-query -W -f '${Version}' cotal; }
service() { cotal daemon status --json 2>/dev/null | jq -r '.result.version // .error.cause.code // .error.message'; }
await() { local s; for i in $(seq 120); do s=$(service); [ "$s" = "$1" ] && break; sleep 2; done; echo "$s"; }
texts() { cotal daemon status --plain | grep -E 'Automatic updates|Last result' | sed "s/^/PROBE $1: /"; }
check "the published $FROM is installed" "$(package)" "$FROM"
cotal daemon install; check "its background service runs $FROM" "$(await "$FROM")" "$FROM"; texts "$FROM"
echo "PROBE private copies, $FROM: $(ls -d ~/.cotal/daemon/*/*/cotal-node 2>/dev/null | wc -l), $(du -sm ~/.cotal/daemon | cut -f1) MB"
timeout 900 cotal update --self; echo "PROBE update --self without a desktop session: exit $?"
echo "PROBE the daily job: $(systemctl is-enabled cotal-package-update.timer), $(systemctl list-timers cotal-package-update.timer --no-legend | head -1)"
sudo timeout 900 systemctl start cotal-package-update@scheduled.service; echo "PROBE the daily job's exit $?"; echo "PROBE receipt: $(sudo cat /var/lib/cotal-package-update/receipt.json)"
check "the package is $TO after the daily job" "$(package)" "$TO"
check "the background service runs $TO" "$(await "$TO")" "$TO"; texts "$TO"
echo "PROBE private copies, $TO: $(ls -d ~/.cotal/daemon/*/*/cotal-node 2>/dev/null | wc -l), $(du -sm ~/.cotal/daemon | cut -f1) MB"
# The copies a service and a Manager run from, made by each release's own code from the same package.
cat > retain.mjs <<'J'
import { once } from "node:events"; import { Worker } from "node:worker_threads"; import { pathToFileURL } from "node:url";
const [worker, home, source, entry, node] = process.argv.slice(2);
const [launcher] = await once(new Worker(pathToFileURL(worker), { execArgv: [], workerData: { home, source, logicalEntry: entry, ...(node ? { daemonRuntimeNode: node } : {}) } }), "message");
console.log(launcher);
J
umask 022; mkdir -m 700 "$HOME/m"; for v in "$FROM" "$TO"; do dpkg-deb -x "Cotal_${v}_amd64.deb" "$HOME/m/$v"; done
for who in "$FROM" "$TO"; do
  home=$HOME/m/home-$who; mkdir -m 700 "$home"; src=$HOME/m/$TO/usr/lib/Cotal/runtime; node=$HOME/m/$TO/usr/bin/cotal-node; worker=$HOME/m/$who/usr/lib/Cotal/runtime/dist/daemon/manager-runtime-worker.js
  s=$("$node" retain.mjs "$worker" "$home" "$src" "$src/dist/cotal.js" "$node") || bad=$((bad+1)); a=$(du -sm "$home" | cut -f1)
  m=$("$(dirname "$s")/cotal-node" retain.mjs "$worker" "$home" "$(dirname "$s")/runtime" "$src/dist/cotal.js") || bad=$((bad+1)); b=$(du -sm "$home" | cut -f1)
  echo "PROBE code of $who: service copy $a MB, with a Manager $b MB, copies $(ls -d "$home"/daemon/*/* | wc -l)"
done
exit "$((bad > 0))"
