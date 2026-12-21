#!/usr/bin/env bash
# The item 6 fix-head run: repro-proof-receipt.sh's four cases against lane/linux-proof-receipt c31533bc98, where the proof
# appends each receipt line as it is said. A cancelled step must leave the lines said before the cancel, and a run that
# ends must leave a receipt byte-identical to main's.
#
#   fixhead-6.sh <tree> <out>
#
# <tree> is a read-only export of lane/linux-proof-receipt c31533bc98; it is mounted read-only and copied inside the container, where its
# dependencies are installed and @cotal-ai/auth... is built, as desktop.yml's proof job does. <out> must be an existing
# empty directory; nothing is written anywhere else. The host needs only docker. One container is created under a unique
# name prefix and removed on exit. It installs packages over docker's default network.
#
# What runs is desktop.yml's own "Move N to N+1 through the system worker and read the uptake" step text, cut from the
# export, as a non-root user with the environment main() asserts, and XDG_RUNTIME_DIR, which the job's earlier step sets. systemctl is the one stand-in: a script first on PATH
# that marks it was called and then sleeps, so the proof's first command (setUp's `systemctl --user show`) holds the run
# part way, at a known stage, with "route <route>" already said. Nothing else is stubbed, and the proof script is the
# shipped one.
#
# How a step is cancelled, from GitHub's workflow cancellation reference: the runner sends SIGINT to the step's entry process
# (bash for a run step), then SIGTERM after 7500 ms if it has not exited, then kills the process tree after 2500 ms more.
# The upload step has `if: always()`, so it runs next and uploads whatever the evidence folder then holds.
#   R1  the runner's sequence: SIGINT to the step's bash, SIGTERM 7.5 s later, then SIGKILL to its process group 2.5 s later.
#   R2  SIGTERM straight to the node process, in case a signal reaches it.
#   R3  SIGINT straight to the node process.
#   C1  control: no signal. The held command times out after the proof's own 20 s, and main() ends through its catch.
# Each case waits for the stand-in's mark, then 2 s, then signals. As soon as the step has ended, which is when the upload
# would read it, the case records whether receipt.md exists, its size and its lines. It also records the evidence folder's
# files, the step's exit, and the private log's "route" line, which shows what was said but never written.
#
# Case lines and the tally are printed only when every setup step succeeded; otherwise the script says setup failed and
# reports no case.
set -euo pipefail

NODE_IMAGE=node:24.24.0-bookworm
PNPM_VERSION=11.28.2
# scripts/linux-package-update-proof.mjs at the fix head c31533bc98d0236edd0f4a35806425dec9ae2e15.
EXPECTED_SHA256=a9546ed99005c5b41af7bab19041e41834bf8e1a040be4874d04799a1a66f77e
# C1's receipt.md as main 48c113a8ac wrote it in repro-proof-receipt's run.
MAIN_C1_RECEIPT_SHA256=3b2c47065f8033bdef677e42e0b3c29c1d3e28a7eaef9b87361c96981740b9b7

setup_failed() { printf 'SETUP FAILED: %s. No case is reported.\n' "$*" >&2; exit 3; }

(( $# == 2 )) || { printf 'Usage: %s <tree> <out>\n' "$0" >&2; exit 2; }
proof=$1/scripts/linux-package-update-proof.mjs
[[ -f $proof && -f $1/.github/workflows/desktop.yml ]] || setup_failed "$1 is not a tree with the proof script and desktop.yml"
[[ $(sha256sum < "$proof" | cut -c1-64) == "$EXPECTED_SHA256" ]] || setup_failed 'the tree does not hold the proof script of c31533bc98'
[[ -d $2 && -z $(ls -A -- "$2") ]] || setup_failed "$2 is not an existing empty directory"
tree=$(cd -- "$1" && pwd -P) out=$(cd -- "$2" && pwd -P)

prefix=fixhead6-$(date -u +%Y%m%d%H%M%S)-$$
cleanup() { docker rm -f "$prefix-lab" > /dev/null 2>&1 || :; }
trap cleanup EXIT

# Passed as an argument, not on stdin, so no command inside can read the rest of the script.
read -r -d '' lab <<'LAB' || :
set -euo pipefail
export LC_ALL=C
trap 'chown -R "$HOST_UID:$HOST_GID" /out || :' EXIT
step() { printf '\n== setup: %s\n' "$*"; }

step 'tools and the checkout'
apt-get update -qq
apt-get install -y -qq --no-install-recommends procps > /dev/null
npm install -g --silent "pnpm@$PNPM_VERSION" > /dev/null
pnpm --version
cp -a /tree /work
chown -R node:node /work

step "desktop.yml's step text, cut from the export"
# The run block of the step named below, up to the next step, with the step's own indentation removed.
awk '
  /^      - name: Move N to N\+1 through the system worker and read the uptake$/ { found = 1; next }
  found && /^        run: \|$/ { on = 1; next }
  on && /^      - / { exit }
  on { sub(/^          /, ""); print }' /work/.github/workflows/desktop.yml > /run/step.sh
cat /run/step.sh
grep -Fxq 'node --import tsx scripts/linux-package-update-proof.mjs > "$RUNNER_TEMP/private-proof.log" 2>&1 || status=$?' /run/step.sh
grep -Fxq 'cat "$RUNNER_TEMP/package-update-evidence/receipt.md"' /run/step.sh

step "install and build as desktop.yml's proof job does"
# Each command's output is kept in /out; on a failure its tail is printed, so a setup failure says why.
logged() { # logged <name> <command>
  if ! su node -s /bin/bash -c "cd /work && $2" > "/out/$1.log" 2>&1; then
    echo "$1 failed; the last lines of /out/$1.log:" >&2
    tail -n 40 "/out/$1.log" >&2
    exit 1
  fi
}
logged install 'pnpm install --frozen-lockfile --child-concurrency=2'
logged build 'pnpm --filter @cotal-ai/auth... --workspace-concurrency 3 build'

step 'the systemctl stand-in'
mkdir -p /stub
cat > /stub/systemctl <<'STUB'
#!/bin/bash
: > "$STUB_MARK"
exec sleep 600
STUB
chmod 755 /stub/systemctl

# run_case <case> <signal plan>: the step's bash in its own session, as the node user, signalled by plan.
run_case() {
  local case=$1 plan=$2 temp=/tmp/runner-$1 mark=/tmp/stub-$1 bash_pid node_pid code=none t
  step "case $case ($plan)"
  rm -rf -- "$temp" "$mark"
  install -d -o node -g node -m 700 "$temp"
  setsid su node -s /bin/bash -c "cd /work && exec env -i HOME=/home/node PATH=/stub:/usr/local/bin:/usr/bin:/bin \
    GITHUB_ACTIONS=true GITHUB_EVENT_NAME=workflow_dispatch RUNNER_ENVIRONMENT=github-hosted RUNNER_TEMP=$temp \
    DO_NOT_TRACK=1 COTAL_TELEMETRY=off PROOF_ROUTE=timer PROOF_SOURCE=0.1.0 PROOF_TARGET=0.1.1 STUB_MARK=$mark \
    XDG_RUNTIME_DIR=/run/user/$(id -u node) \
    bash -e /run/step.sh" > "/out/$case.step-output" 2>&1 &
  local outer=$!
  for t in $(seq 600); do [[ -e $mark ]] && break; sleep 0.1; done
  [[ -e $mark ]] || { echo "$case: the proof never reached its first command" >&2; exit 1; }
  sleep 2
  bash_pid=$(pgrep -u node -f '^bash -e /run/step.sh$' | head -n 1)
  node_pid=$(pgrep -u node -f 'scripts/linux-package-update-proof.mjs' | head -n 1)
  [[ -n $bash_pid && -n $node_pid ]] || { echo "$case: no step bash or proof node to signal" >&2; exit 1; }
  echo "pids bash=$bash_pid node=$node_pid" > "/out/$case.pids"
  case $plan in
    runner)
      kill -INT "$bash_pid"; sleep 7.5
      if kill -0 "$bash_pid" 2> /dev/null; then kill -TERM "$bash_pid"; fi; sleep 2.5
      kill -KILL -- "-$(ps -o pgid= -p "$node_pid" | tr -d ' ')" 2> /dev/null || : ;;
    term-node) kill -TERM "$node_pid" ;;
    int-node) kill -INT "$node_pid" ;;
    none) ;;
  esac
  wait "$outer" && code=0 || code=$?
  # The upload reads the evidence folder now, as the step has ended.
  local receipt=$temp/package-update-evidence/receipt.md
  if [[ -f $receipt ]]; then
    printf 'present size=%s lines=%s\n' "$(stat -c %s "$receipt")" "$(wc -l < "$receipt")" > "/out/$case.receipt-state"
    cp -- "$receipt" "/out/$case.receipt.md"
  else
    echo absent > "/out/$case.receipt-state"
  fi
  ls -A "$temp/package-update-evidence" > "/out/$case.evidence-files" 2> /dev/null || echo 'no folder' > "/out/$case.evidence-files"
  echo "$code" > "/out/$case.step-exit"
  grep -m 1 '^route ' "$temp/private-proof.log" > "/out/$case.said" 2> /dev/null || : > "/out/$case.said"
  cp -- "$temp/private-proof.log" "/out/$case.private-proof.log" 2> /dev/null || : > "/out/$case.private-proof.log"
  pkill -KILL -u node 2> /dev/null || :
  sleep 1
  cat "/out/$case.receipt-state" "/out/$case.evidence-files" "/out/$case.said"
}
run_case R1 runner
run_case R2 term-node
run_case R3 int-node
run_case C1 none
touch /out/ready
LAB

status=0
docker run --name "$prefix-lab" -v "$tree:/tree:ro" -v "$out:/out" -e PNPM_VERSION="$PNPM_VERSION" \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" "$NODE_IMAGE" bash -c "$lab" > "$out/lab.log" 2>&1 < /dev/null || status=$?
(( status == 0 )) && [[ -f $out/ready ]] || setup_failed "the lab stopped with exit $status; see $out/lab.log"

: > "$out/cases.txt"
for case in R1 R2 R3 C1; do
  printf '%s step-exit=%s receipt=%s evidence-files=[%s] said="%s"\n' "$case" "$(cat "$out/$case.step-exit")" \
    "$(cat "$out/$case.receipt-state")" "$(paste -sd' ' "$out/$case.evidence-files")" "$(cat "$out/$case.said")" >> "$out/cases.txt"
done
# A receipt matches what was said when it is non-empty, each of its lines is "- " and a line the private log holds, and its
# lines appear in the private log in the same order.
matches_said() {
  local receipt=$out/$1.receipt.md log=$out/$1.private-proof.log
  [[ -s $receipt ]] || return 1
  grep -vq '^- ' "$receipt" && return 1
  diff <(sed 's/^- //' "$receipt") <(grep -Fx -f <(sed 's/^- //' "$receipt") "$log" | awk '!seen[$0]++') > /dev/null
}
kept() { # kept <case>: present, at least "- route timer", and every line a said line, in order
  [[ $(cat "$out/$1.receipt-state") == present* ]] && grep -Fxq -- '- route timer' "$out/$1.receipt.md" && matches_said "$1" && echo yes || echo no
}
c1=fail
[[ -f $out/C1.receipt.md && $(sha256sum < "$out/C1.receipt.md" | cut -c1-64) == "$MAIN_C1_RECEIPT_SHA256" ]] && c1=pass
echo "fixed R1=$(kept R1) R2=$(kept R2) R3=$(kept R3) control C1=$c1" > "$out/tally.txt"
printf 'C1 receipt sha256 %s, main %s\n' "$( [[ -f $out/C1.receipt.md ]] && sha256sum < "$out/C1.receipt.md" | cut -c1-64 || echo none)" "$MAIN_C1_RECEIPT_SHA256" >> "$out/cases.txt"
cat "$out/cases.txt" "$out/tally.txt"
(cd "$out" && sha256sum lab.log install.log build.log cases.txt tally.txt)
