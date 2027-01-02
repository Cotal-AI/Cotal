# Build the head and run what covers it. $1 = commit
export PATH=$HOME/src/node_modules/.bin:$HOME/t/bin:$HOME/t/pnpm/node_modules/.bin:$PATH NODE_OPTIONS=--max-old-space-size=6144; cd ~/src3 || exit 1; umask 022
A=$1; O=~/e.out; : > $O; git fetch -q --depth 60 origin $A && git checkout -q --detach $A || { echo "fetch failed" >> $O; exit 1; }
[ "$(git rev-parse HEAD)" = $A ] || { echo wrong >> $O; exit 1; }; echo "head $A dirty $(git status --porcelain | wc -l) $(date -u +%T)" >> $O
pnpm install --frozen-lockfile > ~/e-inst.log 2>&1; echo "install $?" >> $O
pnpm -r -s build > ~/e-build.log 2>&1; echo "build $? $(date -u +%T)" >> $O
mkdir -p -m 700 /tmp/ste; export TMPDIR=/tmp/ste
T() { timeout $1 node_modules/.bin/tsx $2 > ~/e-$3.log 2>&1; echo "$3 $? $(date -u +%T) $(grep -a 'passed' ~/e-$3.log | tail -1 | cut -c1-120)" >> $O; }
pnpm --filter @cotal-ai/manager -s typecheck > ~/e-types.log 2>&1; echo "types manager $? $(date -u +%T)" >> $O
T 1200 implementations/manager/smoke/sleep-wake.smoke.ts sleepwake
T 900 implementations/manager/smoke/crash-keep.smoke.ts crashkeep
T 600 implementations/manager/smoke/host-restart-drop.smoke.ts restartdrop
T 900 implementations/manager/smoke/claude-sleep-wake.smoke.ts claudesleep
T 900 implementations/manager/smoke/claude-permission-kept.smoke.ts permkept
T 900 implementations/manager/smoke/spawn-inline-persona.smoke.ts inline
T 900 implementations/manager/smoke/stopped-agents.smoke.ts stopped
for s in smoke:file-size smoke:function-length check:doc-comments check:comment-history check:docs-voice check:docs-literals check:docs-site smoke:presence-render-census smoke:logic-port-boundary smoke:core-boundary; do pnpm -s $s > ~/e-$(echo $s | tr : _).log 2>&1; echo "$s $?" >> $O; done
echo "ENDE $(date -u +%T)" >> $O
