#!/usr/bin/env bash
# #11369 rebased: the suites its body lists, and the ones the review PRs added.
run() {
  local name="$1"; shift
  timeout 1500 "$@" > /tmp/p11369-run.log 2>&1
  local rc=$?
  echo "$name=$rc $(grep -a -E 'SENTINEL|passed|OK' /tmp/p11369-run.log | tail -1 | cut -c1-110)"
  if [ "$rc" -ne 0 ]; then grep -a -E "✗|FAIL|error" /tmp/p11369-run.log | head -5 | cut -c1-250; fi
}
run owner-session pnpm -s --filter @cotal-ai/owner-session test
run acp-test pnpm -s --filter @cotal-ai/acp test
run workspace-test pnpm -s --filter @cotal-ai/workspace test
run cli-test pnpm -s --filter @cotal-ai/cli test
run console-tool-payloads ./node_modules/.bin/tsx implementations/cli/smoke/console-tool-payloads.smoke.tsx
run acp-space-reads pnpm -s smoke:acp-space-reads
run acp-load-sent pnpm -s smoke:acp-load-sent
run acp-seat-options pnpm -s smoke:acp-seat-options
run acp-session-ops pnpm -s smoke:acp-session-ops
run acp-turn-error pnpm -s smoke:acp-turn-error
run space-reads pnpm -s smoke:space-reads
run npm-publish-preflight ./node_modules/.bin/tsx bin/smoke/npm-publish-preflight.smoke.ts
run verify-publish-closure ./node_modules/.bin/tsx bin/smoke/verify-publish-closure.smoke.ts
run package-test-contract pnpm -s smoke:package-test-contract
run core-boundary pnpm -s smoke:core-boundary
run capability-census pnpm -s smoke:capability-census
run comment-history pnpm -s check:comment-history
run function-length pnpm -s check:function-length
run file-size pnpm -s check:file-size
run docsbundle pnpm -s check:docsbundle
run changeset pnpm -s changeset status
echo P11369-DONE
