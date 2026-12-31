import assert from "node:assert/strict";
import { agentIdentity, agentWideFacts, meshCell } from "../src/commands/agents.js";
import { modelVariants } from "../src/commands/models.js";

let pass = 0;
let fail = 0;
const check = (name: string, actual: string, expected: string): void => {
  try {
    assert.equal(actual, expected, `${name}: ${JSON.stringify(actual)}`);
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    fail++;
    console.error(`  ✗ ${name}: ${(error as Error).message}`);
  }
};

check(
  "default ps identity includes the model and requested variant",
  agentIdentity({ agent: "jcode", model: "gpt-5.6-sol", variant: "high", mode: "pty" }),
  "jcode · gpt-5.6-sol (high) · pty",
);
check(
  "default ps identity keeps an omitted variant visibly absent",
  agentIdentity({ agent: "jcode", model: "opus-5", mode: "pty" }),
  "jcode · opus-5 · pty",
);
check(
  "default ps identity preserves a requested variant without a model",
  agentIdentity({ agent: "custom", variant: "low", mode: "pty" }),
  "custom · variant low · pty",
);
check(
  "default ps identity still supports rows with no model provenance",
  agentIdentity({ agent: "claude", mode: "tmux" }),
  "claude · tmux",
);
check(
  "wide facts do not repeat model or requested variant from the identity row",
  agentWideFacts({
    cwd: "/workspace",
    pid: 42,
    spawner: "owner",
    lifecycleUid: "life",
    instanceId: "instance",
    host: "host",
  }).join(" | "),
  "cwd /workspace | pid 42 | spawner owner | uid life | instance instance | host host",
);
check(
  "wide facts name the reported provider first when the row carries one",
  agentWideFacts({
    provider: "gateway-b",
    cwd: "/workspace",
    pid: 42,
    spawner: "owner",
    lifecycleUid: "life",
    instanceId: "instance",
    host: "host",
  }).join(" | "),
  "provider gateway-b | cwd /workspace | pid 42 | spawner owner | uid life | instance instance | host host",
);
check(
  "a permission-list notice uses the shared startup label",
  `${meshCell({ mesh: "idle", startupNotice: "Permission list ignored." }).text} | ${agentWideFacts({ lifecycleUid: "fixture", startupNotice: "Permission list ignored." })[0]}`,
  "idle · startup notice | startup notice Permission list ignored.",
);
check(
  "an idle-wake notice uses the shared startup label and keeps its wording",
  `${meshCell({ mesh: "idle", startupNotice: "no proven idle wake: distinct live wake failure" }).text} | ${agentWideFacts({ lifecycleUid: "fixture", startupNotice: "no proven idle wake: distinct live wake failure" })[0]}`,
  "idle · startup notice | startup notice no proven idle wake: distinct live wake failure",
);
check(
  "declared Jcode caveat appears where variants print",
  modelVariants({
    id: "model",
    variants: ["low", "high"].map((name) => ({
      name,
      options: {
        provenance: "declared-config",
        authoritative: false,
        warning: "declared by Jcode config; provider acceptance is validated only at launch",
      },
    })),
  }) ?? "",
  "low, high (declared, not provider-verified)",
);
check(
  "ordinary connector variants keep the ordinary label",
  modelVariants({ id: "model", variants: [{ name: "fast" }] }) ?? "",
  "fast",
);

console.log(`\nPS PROVENANCE SMOKE PASSED: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
