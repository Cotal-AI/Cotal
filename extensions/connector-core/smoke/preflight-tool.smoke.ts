/** Unit smoke for cotal_preflight tool spec, annotations, source order and overview contract (no broker). */
import { createSuite } from "@cotal-ai/smoke-kit";
import { EP_UNDECLARED_ARG, EpEnvelopeError, type RegistryEndpointsOutput } from "@cotal-ai/core";
import * as conn from "../src/index.js";
import type { LogicPort } from "../src/agent-port.js";
import { holdLogicPort } from "../src/agent-port-held.js";
import { renderConnectorPreflightOverview, safePreflightError } from "../src/preflight.js";

const suite = createSuite();

const config: conn.AgentConfig = {
  space: "pfconn",
  name: "lead",
  servers: "nats://127.0.0.1:4222",
  subscribe: ["review.>"],
  allowSubscribe: ["review.>"],
  allowPublish: ["review.>"],
  capabilities: ["run", "spawn"],
  kind: "agent",
  tls: false,
};

const tools = conn.cotalToolSpecs(config);
const toolNames = tools.map((t) => t.name);
suite.check(
  "cotalToolSpecs exposes cotal_orientation and cotal_endpoints",
  toolNames.includes("cotal_orientation") && toolNames.includes("cotal_endpoints"),
  toolNames,
);
suite.check(
  "cotalToolSpecs exposes cotal_preflight",
  toolNames.includes("cotal_preflight"),
  toolNames.filter((n) => n.includes("preflight")),
);

const preflightSpec = tools.find((t) => t.name === "cotal_preflight");
const overviewIdx = toolNames.indexOf("cotal_overview");
const preflightIdx = toolNames.indexOf("cotal_preflight");
suite.check(
  "cotal_preflight declares read-only non-destructive annotations and sits right after cotal_overview",
  preflightSpec !== undefined
    && preflightSpec.annotations?.readOnlyHint === true
    && preflightSpec.annotations?.destructiveHint === false
    && preflightSpec.annotations?.openWorldHint === false
    && overviewIdx >= 0
    && preflightIdx === overviewIdx + 1,
  { overviewIdx, preflightIdx, annotations: preflightSpec?.annotations },
);

// Cell 4 (B2 RED before product fix): an unchecked visible Manager must never be reported as "yes on ... accepting".
const uncheckedCfg: conn.AgentConfig = { ...config, capabilities: ["spawn"], managerInstanceId: "m_unchecked1" };
const uncheckedOverview = renderConnectorPreflightOverview(uncheckedCfg, undefined, { observedAt: 1797200000000 });
suite.check(
  "overview with spawn capability and no Manager check reports unknown availability, never yes on accepting",
  !uncheckedOverview.text.includes("yes on")
    && uncheckedOverview.text.includes("unknown")
    && uncheckedOverview.text.includes("m_unchecked1"),
  uncheckedOverview.text,
);

const noSpawnCfg: conn.AgentConfig = { ...config, capabilities: [], managerInstanceId: "m_visible1" };
const noSpawnTool = conn.cotalToolSpecs(noSpawnCfg).find((t) => t.name === "cotal_preflight");
const noSpawnOverview = renderConnectorPreflightOverview(noSpawnCfg, undefined, { observedAt: 1797200000000 });
const noSpawnExact = noSpawnTool
  ? await noSpawnTool.run({} as conn.MeshAgent, noSpawnCfg, { action: "manager.spawn", instance: "m_visible1" })
  : undefined;
suite.check(
  "a caller with no spawn grant sees denied missing spawn capability for a visible Manager",
  noSpawnExact !== undefined
    && !noSpawnOverview.text.includes("yes on")
    && noSpawnOverview.text.includes("missing spawn capability")
    && noSpawnExact.text.startsWith("no (perm=denied, avail=unknown, compat=unknown)")
    && noSpawnExact.text.includes("reason: missing spawn capability"),
  { overview: noSpawnOverview.text, exact: noSpawnExact?.text },
);

const bareCfg: conn.AgentConfig = { ...config, capabilities: [] };
const bare = renderConnectorPreflightOverview(bareCfg, undefined, { observedAt: 1797200000000 });
const bareLines = bare.text.split("\n").filter((l) => l.length > 0);
suite.check(
  "a caller with no spawn grant and no endpoint grant still gets a useful truthful overview",
  bareLines.length <= 12
    && bare.text.includes("preflight v1 · advisory")
    && bare.text.includes("managers (0 visible, complete):")
    && bare.text.includes("endpoints (0 visible, complete):")
    && bare.text.includes("channels read [review.>] post [review.>]"),
  { lines: bareLines.length, text: bare.text },
);

// Cell 7: overview pagination cursor comes strictly from page.next, never fabricated from row names.
const twoRowPage: RegistryEndpointsOutput = {
  source: "recorded-ceiling",
  rows: [
    { endpoint: "alpha.example", instances: [{ instanceId: "e_1", state: "ready", artifacts: "verified" }], commands: [] },
    { endpoint: "beta.example", instances: [{ instanceId: "e_2", state: "ready", artifacts: "verified" }], commands: [] },
  ],
};
const noCursorOverview = renderConnectorPreflightOverview(bareCfg, twoRowPage, { detail: "full", limit: 1, observedAt: 1797200000000 });
const withCursorOverview = renderConnectorPreflightOverview(bareCfg, { ...twoRowPage, next: "beta.example" }, { detail: "full", limit: 1, observedAt: 1797200000000 });
const noCursorData = noCursorOverview.data as { truncated?: boolean; next?: string };
const withCursorData = withCursorOverview.data as { truncated?: boolean; next?: string };
suite.check(
  "overview cursor comes strictly from registry page.next and is never fabricated from endpoint names",
  noCursorData.next === undefined
    && noCursorData.truncated === false
    && withCursorData.next === "beta.example"
    && withCursorData.truncated === true,
  { noCursorData, withCursorData },
);

// Cell 8: preflight catch and error mapper never leak NATS subjects, host paths or other owners.
const rawSubjectErr = new Error('Permissions Violation for Publish to "cotal.space.ep.manager.m_foreign.spawn" at /home/alice/secret');
const envErr = new EpEnvelopeError("unavailable", "host /srv/other-owner/key failed on cotal.other.ep.foo");
const safeRaw = safePreflightError(rawSubjectErr);
const safeEnv = safePreflightError(envErr);
const caughtRun = preflightSpec
  ? await preflightSpec.run({} as conn.MeshAgent, config, {})
  : undefined;
suite.check(
  "preflight error handling never echoes raw transport subjects, host paths or foreign owners",
  !safeRaw.includes("cotal.space")
    && !safeRaw.includes("/home/alice")
    && !safeEnv.includes("/srv/other-owner")
    && !safeEnv.includes("cotal.other")
    && safeEnv === "Preflight check failed: unavailable"
    && caughtRun?.isError === true
    && caughtRun.text === "Preflight check failed: service unavailable",
  { safeRaw, safeEnv, caughtRun },
);

// Cell 9 (RED before closed-marker fix): bad-request mentioning "checkOnly" in message text
// without the closed EP_UNDECLARED_ARG marker must read invalid arguments, not pre-rev-66.
const textOnlyAgent = {} as conn.MeshAgent;
holdLogicPort(textOnlyAgent, {
  call: {
    invokeService: async () => {
      throw new EpEnvelopeError(
        "bad-request",
        "invalid spawn payload mentioning checkOnly without undeclared-arg marker",
        [{ kind: "ai.cotal.ep.other" }],
        "not-executed",
      );
    },
  },
} as unknown as LogicPort);
const textOnlyRes = preflightSpec
  ? await preflightSpec.run(textOnlyAgent, config, { action: "manager.spawn", instance: "m_text", args: { name: "worker" } })
  : undefined;
suite.check(
  "bad-request mentioning checkOnly without EP_UNDECLARED_ARG marker reads invalid arguments, not pre-rev-66",
  textOnlyRes !== undefined
    && textOnlyRes.isError !== true
    && textOnlyRes.text.startsWith("no (perm=unknown, avail=unknown, compat=incompatible)")
    && textOnlyRes.text.includes("reason: invalid spawn preflight arguments"),
  textOnlyRes,
);

// Cell 10 (RED before closed-marker fix): bad-request carrying the closed EP_UNDECLARED_ARG
// marker for checkOnly reads pre-rev-66 even when the message text omits "checkOnly".
const markerOnlyAgent = {} as conn.MeshAgent;
holdLogicPort(markerOnlyAgent, {
  call: {
    invokeService: async () => {
      throw new EpEnvelopeError(
        "bad-request",
        "schema rejected request",
        [{ kind: EP_UNDECLARED_ARG, property: "checkOnly", instanceId: "m_rev65" }],
        "not-executed",
      );
    },
  },
} as unknown as LogicPort);
const markerOnlyRes = preflightSpec
  ? await preflightSpec.run(markerOnlyAgent, config, { action: "manager.spawn", instance: "m_rev65", args: { name: "worker" } })
  : undefined;
suite.check(
  "bad-request carrying closed EP_UNDECLARED_ARG for checkOnly reads pre-rev-66 regardless of message text",
  markerOnlyRes !== undefined
    && markerOnlyRes.isError !== true
    && markerOnlyRes.text.startsWith("unknown (perm=unknown, avail=unknown, compat=unknown)")
    && markerOnlyRes.text.includes("reason: manager predates check-only spawn preflight"),
  markerOnlyRes,
);

// Cell 11 (RED before contract-mismatch arm requires EP_UNDECLARED_ARG for checkOnly):
// a contract-mismatch without the checkOnly detail can come from any other digest skew
// and must read invalid spawn preflight arguments, not pre-rev-66.
const mismatchAgent = {} as conn.MeshAgent;
holdLogicPort(mismatchAgent, {
  call: {
    invokeService: async () => {
      throw new EpEnvelopeError(
        "contract-mismatch",
        "pinned digests do not match the served contract",
        undefined,
        "not-executed",
      );
    },
  },
} as unknown as LogicPort);
const mismatchRes = preflightSpec
  ? await preflightSpec.run(mismatchAgent, config, { action: "manager.spawn", instance: "m_skew", args: { name: "worker" } })
  : undefined;
suite.check(
  "contract-mismatch without EP_UNDECLARED_ARG checkOnly detail reads invalid arguments, not pre-rev-66",
  mismatchRes !== undefined
    && mismatchRes.isError !== true
    && mismatchRes.text.startsWith("no (perm=unknown, avail=unknown, compat=incompatible)")
    && mismatchRes.text.includes("reason: invalid spawn preflight arguments"),
  mismatchRes,
);

console.log(`PASS preflight-tool: cells=${suite.passed() + suite.failed()} passed=${suite.passed()} failed=${suite.failed()}`);
suite.finish();
