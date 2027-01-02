# Build the head and run what covers it. $1 = commit, in ~/src4
export PATH=$HOME/src4/node_modules/.bin:$HOME/t/bin:$HOME/t/pnpm/node_modules/.bin:$PATH NODE_OPTIONS=--max-old-space-size=6144; cd ~/src4 || exit 1; umask 022
A=$1; O=~/n.out; : > $O; git fetch -q --depth 60 origin $A && git checkout -q --detach $A || { echo "fetch failed" >> $O; exit 1; }
[ "$(git rev-parse HEAD)" = $A ] || { echo wrong >> $O; exit 1; }; echo "head $A dirty $(git status --porcelain | wc -l) $(date -u +%T)" >> $O
pnpm install --frozen-lockfile > ~/n-inst.log 2>&1; echo "install $?" >> $O
pnpm --filter '@cotal-ai/connector-claude-code...' -s build > ~/n-build.log 2>&1; echo "build $? $(date -u +%T)" >> $O
mkdir -p -m 700 /tmp/stn; export TMPDIR=/tmp/stn
T() { timeout $1 node_modules/.bin/tsx $2 > ~/n-$3.log 2>&1; echo "$3 $? $(date -u +%T) $(grep -a 'passed' ~/n-$3.log | tail -1 | cut -c1-120)" >> $O; }
pnpm --filter @cotal-ai/connector-claude-code -s typecheck > ~/n-types.log 2>&1; echo "types connector-claude-code $? $(date -u +%T)" >> $O
X=extensions/connector-claude-code/smoke
T 800 $X/command-mod.smoke.ts mod; T 300 $X/persona-file.smoke.ts persona; T 300 $X/orientation-boot.smoke.ts orientation; T 300 $X/connected-compaction.smoke.ts compaction; T 300 $X/command-seat.smoke.ts seat; T 300 $X/claude-stream.smoke.ts stream; T 300 bin/smoke/stack-connectors.smoke.ts stackconn
for s in smoke:file-size smoke:function-length check:doc-comments check:comment-history check:docs-voice check:docs-literals check:docs-site smoke:flag-inventory smoke:core-boundary smoke:connector-endpoint-boundary smoke:suite-ambient-env; do pnpm -s $s > ~/n-$(echo $s | tr : _).log 2>&1; echo "$s $?" >> $O; done
echo "ENDN $(date -u +%T)" >> $O
