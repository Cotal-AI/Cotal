/** Static exchange dispatch contract and concurrency proof. Run: pnpm smoke:exchange-handler-g0 */
import assert from "node:assert/strict";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { ExchangeDispatcher } from "../src/exchange-dispatch.js";
import type {
  ExchangeBranchInput,
  ExchangeDecision,
  ExchangeHandler,
  ExchangeInvocation,
} from "../src/exchange-handler-contract.js";

let passed = 0;
let failed = 0;
async function cell(name: string, run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ FAIL: ${name}`, error);
  }
}

let releaseHeld = (_decision: ExchangeDecision): void => { throw new Error("held decision was not installed"); };
const effects: string[] = [];
const handler: ExchangeHandler = {
  decide: async (_invocation: ExchangeInvocation, input: ExchangeBranchInput) => {
    if (input.kind === "managed-agent")
      return new Promise<ExchangeDecision>((resolve) => { releaseHeld = resolve; });
    return { kind: input.kind };
  },
};
const dispatcher = new ExchangeDispatcher(handler);

await cell("the invocation handle is opaque to contract consumers", () => {
  // @ts-expect-error ExchangeInvocation cannot be constructed outside its contract module.
  const forged: ExchangeInvocation = {};
  assert.deepEqual(forged, {});
});

await cell("one held request does not serialize another request's processing", async () => {
  const heldInvocation = dispatcher.admit();
  const held = dispatcher.invoke(heldInvocation, { kind: "managed-agent" });
  const readyInvocation = dispatcher.admit();
  const ready = await dispatcher.invoke(readyInvocation, { kind: "human" });
  assert.deepEqual(dispatcher.commit(ready), { kind: "human" });
  effects.push("human");
  assert.deepEqual(effects, ["human"]);
  releaseHeld({ kind: "managed-agent" });
  assert.deepEqual(dispatcher.commit(await held), { kind: "managed-agent" });
  effects.push("managed-agent");
  assert.deepEqual(effects, ["human", "managed-agent"]);
});

await cell("one decision commits once before host effects", async () => {
  const invocation = dispatcher.admit();
  const completion = await dispatcher.invoke(invocation, { kind: "conversation-resume" });
  assert.deepEqual(dispatcher.commit(completion), { kind: "conversation-resume" });
  effects.push("conversation-resume");
  assert.throws(() => dispatcher.commit(completion), /already committed/);
  assert.equal(effects.filter((effect) => effect === "conversation-resume").length, 1);
});

await cell("stale completion is refused before host effects", async () => {
  const completion = {
    invocation: {} as ExchangeInvocation,
    decision: { kind: "human-manager-caller" } as const,
  };
  assert.throws(() => dispatcher.commit(completion), /stale/);
  assert.equal(effects.includes("human-manager-caller"), false);
});

console.log(`\nexchange handler G0: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
