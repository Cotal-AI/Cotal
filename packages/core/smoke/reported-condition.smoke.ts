/**
 * The condition a connector publishes for a turn that failed: a code, the harness's own name for the
 * error, the HTTP status, and a sentence of ours. Everyone in the space reads presence.
 *
 * Run: pnpm smoke:reported-condition
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { reportedCondition } from "../src/presence-text.js";
import type { PresenceConditionCode } from "../src/types.js";

const { check, finish } = createSuite();
const shown = (code: PresenceConditionCode, from: Parameters<typeof reportedCondition>[1]) => JSON.stringify(reportedCondition(code, { since: 7, ...from }));

check("a code, a name and a status make the whole condition",
  shown("auth", { source: "provider.auth", status: 401 }) === '{"code":"auth","source":"provider.auth","message":"The model provider refused the sign-in (401).","since":7}', shown("auth", { source: "provider.auth", status: 401 }));
check("a name or status that was not reported is left out", shown("failed", {}) === '{"code":"failed","message":"The turn failed.","since":7}', shown("failed", {}));

const plain = shown("failed", {});
for (const [what, source] of [["a sentence", "key sk-made-up-4f1c refused"], ["a mail address", "ada@example.com"], ["an address with a port", "gateway.example.internal:8443"],
  ["a line break", "failed\n"], ["more than 64 characters", "a".repeat(65)], ["nothing", ""], ["an object", { type: "auth" }]] as const)
  check(`a source that is ${what} is left out`, shown("failed", { source }) === plain, shown("failed", { source }));
check("one of 64 characters stays", shown("failed", { source: "a".repeat(64) }).includes("a".repeat(64)));
for (const status of ["401", 99, 600, 401.5, Number.NaN, null, { code: 401 }])
  check(`a status of ${JSON.stringify(status)} is left out`, shown("failed", { status }) === plain, shown("failed", { status }));

const before = Date.now(), { since } = reportedCondition("failed");
check("since is now when the caller has no time", typeof since === "number" && since >= before && since <= Date.now(), since);
finish();
