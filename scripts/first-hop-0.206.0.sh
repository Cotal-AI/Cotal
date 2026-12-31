#!/usr/bin/env bash
# The first hop from a stock Cotal 0.206.0 desktop .deb to a newer package, on a disposable hosted Linux runner.
#
# Installs the published 0.206.0 .deb after checking its size and sha256, and shows by effect that apt holds no source
# for it and that nothing on the machine would update it unattended. Then it takes the two paths a person has to a newer
# package: a software centre (PackageKit's install-local) and a terminal.
#
# The runner's account has no password a polkit agent could give. So after recording, from the system bus, which
# PackageKit action polkit checked, the script completes the software-centre install as root, standing in for the
# administrator who would authenticate, and the line says so. The app's own Settings download needs a display, so the link it would offer is composed by the
# app's rule from the package-format marker it reads, and is not clicked. The bundled CLI runs once, as
# `cotal update --self`, which the desktop runtime refuses before it changes anything; it is given both telemetry
# opt-outs.
#
# Output is fixed words and counts, one line per step; no command output is printed.
#
# Inputs (environment): FIRST_HOP_NEWER is the path of the newer .deb, or the word `rebuilt` for 0.206.0 repacked with
# a raised version. FIRST_HOP_WORK is a private directory for the downloads.
set -euo pipefail

test "${RUNNER_ENVIRONMENT:-}" = github-hosted || { echo "refused: not a GitHub-hosted runner"; exit 2; }
test "$(uname -m)" = x86_64 || { echo "refused: not x86_64"; exit 2; }
test "$(id -u)" -ne 0 || { echo "refused: running as root"; exit 2; }

readonly STOCK_VERSION=0.206.0
readonly STOCK_SIZE=73622938
readonly STOCK_SHA256=362ab54013ed1f0a0ca408ea7064c04582dd4fe38cd3993d5703d1291c9489c6
readonly RAISED_VERSION="${STOCK_VERSION}+firsthop1"
work="${FIRST_HOP_WORK:?}"
newer_input="${FIRST_HOP_NEWER:?}"
quiet() { "$@" >/dev/null 2>&1; }

# 1. Fetch and verify the stock package.
stock="$work/Cotal_${STOCK_VERSION}_amd64.deb"
curl --fail --silent --show-error --location --retry 3 --max-time 300 \
  "https://github.com/${GITHUB_REPOSITORY:?}/releases/download/v${STOCK_VERSION}/Cotal_${STOCK_VERSION}_amd64.deb" -o "$stock" 2>/dev/null
size_ok=no; sha_ok=no
[ "$(stat -c %s "$stock")" = "$STOCK_SIZE" ] && size_ok=ok
[ "$(sha256sum "$stock" | cut -d' ' -f1)" = "$STOCK_SHA256" ] && sha_ok=ok
echo "fetch size=$size_ok sha256=$sha_ok"
[ "$size_ok" = ok ] && [ "$sha_ok" = ok ] || exit 1

# The package name the .deb installs, read from the archive itself.
package=$(dpkg-deb -f "$stock" Package)
installed_version() { dpkg-query -W -f '${Version}' "$package" 2>/dev/null || echo none; }

# 2. Install it as an administrator would.
quiet sudo apt-get -qq update
status=0; quiet sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y "$stock" || status=$?
echo "install exit=$status version=$(installed_version)"
[ "$status" = 0 ] || exit 1

# 3. No source and nothing unattended, by effect.
policy=$(apt-cache policy "$package" 2>/dev/null)
sources_in_policy=$(printf '%s\n' "$policy" | grep -cE '^ +[0-9]+ (https?|file|cdrom):' || true)
status_only=no; [ "$sources_in_policy" = 0 ] && printf '%s\n' "$policy" | grep -q '/var/lib/dpkg/status' && status_only=yes
upgrade=none; apt-get -s upgrade 2>/dev/null | grep -qE "^Inst ${package}( |$)" && upgrade=listed
if ! command -v unattended-upgrade >/dev/null; then quiet sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y unattended-upgrades; fi
unattended=none
sudo unattended-upgrade --dry-run --debug 2>&1 | grep -E "Packages that will be upgraded:" | grep -qw "$package" && unattended=listed
owned_sources=0
for directory in /etc/apt/sources.list.d /etc/apt/trusted.gpg.d /etc/apt/keyrings; do
  [ -d "$directory" ] || continue
  for file in "$directory"/*; do
    [ -e "$file" ] || continue
    dpkg -S "$file" 2>/dev/null | grep -q "^${package}:" && owned_sources=$((owned_sources + 1))
  done
done
timers=$(dpkg -L "$package" 2>/dev/null | grep -cE '/systemd/.*\.(timer|service)$' || true)
echo "nosource policy=$([ "$status_only" = yes ] && echo status-only || echo other) upgrade=$upgrade unattended=$unattended sources=$owned_sources timers=$timers"

# The newer package: the path given, or 0.206.0 repacked with a raised version.
label=""
if [ "$newer_input" = rebuilt ]; then
  unpacked="$work/repack"
  rm -rf "$unpacked"; mkdir -p "$unpacked"
  quiet dpkg-deb -R "$stock" "$unpacked" || { echo "refused: the stock package could not be unpacked"; exit 1; }
  sed -i "s/^Version: .*/Version: ${RAISED_VERSION}/" "$unpacked/DEBIAN/control"
  newer="$work/Cotal_${RAISED_VERSION}_amd64.deb"
  quiet dpkg-deb --build --root-owner-group "$unpacked" "$newer"
  newer_version="$RAISED_VERSION"
  label=" (the newer package is ${STOCK_VERSION} repacked with a raised version, not a released build)"
else
  newer="$newer_input"
  newer_version=$(dpkg-deb -f "$newer" Version)
fi

# 4. The link the app would offer, by the app's rule at 0.206.0; not clicked.
marker=$(cat /usr/lib/Cotal/package-format 2>/dev/null || echo none)
cli=other
if out=$(DO_NOT_TRACK=1 COTAL_TELEMETRY=off cotal update --self 2>&1); then cli=accepted
else printf '%s' "$out" | grep -q 'update the desktop app with its signed platform installer' && cli=refused-desktop
fi
link=none; [ "$marker" = deb ] && link="Cotal_${newer_version}_amd64.deb"
echo "offer marker=$marker link=$link cli=$cli clicked=no"

after() {
  local target marker_now
  target=$(readlink /usr/bin/cotal 2>/dev/null || echo none)
  marker_now=$(cat /usr/lib/Cotal/package-format 2>/dev/null || echo none)
  echo "after link=$([ "$target" = /usr/lib/Cotal/bin/cotal ] && echo ok || echo other) marker=$marker_now"
}

# 5. The software-centre path: PackageKit's local install, with the polkit action it checks read from the system bus.
packagekit=present
if ! command -v pkcon >/dev/null; then
  quiet sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y packagekit packagekit-tools policykit-1
  packagekit=installed-for-test
fi
quiet sudo systemctl start packagekit || true
# The image's own polkit defaults for the two install actions, as fixed words in any,inactive,active order; Ubuntu's
# packaging may differ from upstream's policy file.
policy_file=/usr/share/polkit-1/actions/org.freedesktop.packagekit.policy
if [ -r "$policy_file" ]; then
  policy=$(python3 - "$policy_file" <<'READ' 2>/dev/null || echo "install=none untrusted=none"
import sys, xml.etree.ElementTree as ET
words = {"no", "yes", "auth_self", "auth_admin", "auth_self_keep", "auth_admin_keep"}
actions = {a.get("id"): a for a in ET.parse(sys.argv[1]).getroot().iter("action")}
def defaults(name):
    action = actions.get("org.freedesktop.packagekit." + name)
    found = action.find("defaults") if action is not None else None
    values = []
    for key in ("allow_any", "allow_inactive", "allow_active"):
        element = found.find(key) if found is not None else None
        text = (element.text or "").strip() if element is not None else ""
        values.append(text if text in words else ("none" if not text else "other"))
    return ",".join(values)
print(f"install={defaults('package-install')} untrusted={defaults('package-install-untrusted')}")
READ
)
  echo "policy $policy"
else
  echo "policy file=none"
fi
authorization=none; action=none; answered=none
# polkit's CheckAuthorization(subject, action_id, details, flags, cancellation_id), as the bus carries it while the
# account's install runs. Only the PackageKit action id is kept, as a fixed word; anything else reads as unrecorded.
monitor_out="$work/polkit-calls.json"
sudo busctl --system monitor org.freedesktop.PolicyKit1 --json=short \
  --match="type='method_call',interface='org.freedesktop.PolicyKit1.Authority',member='CheckAuthorization'" >"$monitor_out" 2>/dev/null &
monitor=$!
sleep 1
status=0; centre_out=$(pkcon --noninteractive install-local "$newer" 2>&1) || status=$?
sleep 1
sudo kill "$monitor" 2>/dev/null || true
wait "$monitor" 2>/dev/null || true
recorded=$(python3 - "$monitor_out" <<'READ' 2>/dev/null || true
import json, re, sys
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    try: message = json.loads(line)
    except ValueError: continue
    if message.get("member") != "CheckAuthorization": continue
    data = (message.get("payload") or {}).get("data")
    if not isinstance(data, list) or len(data) < 2 or not isinstance(data[1], str): continue
    match = re.fullmatch(r"org\.freedesktop\.packagekit\.([a-z-]+)", data[1])
    print(match.group(1) if match else "other")
    break
READ
)
action=${recorded:-unrecorded}
if [ "$status" != 0 ] && { [ -n "$recorded" ] || printf '%s' "$centre_out" | grep -qiE 'authenticat|authoriz'; }; then authorization=required
elif [ "$status" = 0 ] && [ -n "$recorded" ]; then authorization=granted
fi
if [ "$status" != 0 ] && [ "$authorization" = required ]; then
  # The administrator's authentication, stood in for by root on this disposable runner.
  status=0; quiet sudo pkcon --noninteractive install-local "$newer" || status=$?
  answered=root-stand-in
fi
echo "centre authorization=$authorization action=$action answered=$answered packagekit=$packagekit exit=$status version=$(installed_version)$label"
after

# 6. The terminal path, from the stock package again.
quiet sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --allow-downgrades "$stock"
status=0; quiet sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y "$newer" || status=$?
echo "terminal exit=$status version=$(installed_version)$label"
after
