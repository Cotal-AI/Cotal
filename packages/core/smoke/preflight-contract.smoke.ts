/** Fixture-only smoke for the preflight contract, R2 endpoints preflight mode, Choice B checkOnly spawn schema, verdict rules and short-view rules (no broker). */
import { createSuite } from "@cotal-ai/smoke-kit";
import * as core from "../src/index.js";

const suite = createSuite();
const space = "pfcore";
const instanceId = core.mintLifecycleUid();
const lifecycleUid = core.mintLifecycleUid();

// Cell 1 (R2): registry cluster keeps a single command (`endpoints`), no separate `preflight` command or permission row.
const cluster = core.registryClusterDocument();
const commandNames = cluster.commands.map((c) => c.name);
suite.check(
  "registry cluster declares only endpoints without adding a separate preflight command",
  commandNames.length === 1 && commandNames[0] === "endpoints",
  commandNames,
);

// Cell 2 (R2, RED before product): registry advances to revision 2 with optional closed `preflight` mode on `endpoints`.
const regInput = core.REGISTRY_CONTRACTS.endpoints!.input;
const regOutput = core.REGISTRY_CONTRACTS.endpoints!.output;
const sampleRegPreflight = {
  v: 1,
  advisory: true,
  observedAt: 1797200000000,
  generation: { caller: "g_1", source: "recorded-ceiling" },
  action: "endpoint.invoke",
  target: { endpoint: "orders.example", instanceId: "i_1", command: "create" },
  verdict: "unknown",
  permission: "unknown",
  availability: "accepting",
  compatibility: "compatible",
  scope: "orders.example/i_1:create",
  reason: "server-side check past ceiling",
  nextStep: "call cotal_invoke to verify server-side authorization",
};
suite.check(
  "registry endpoints advances to revision 2 with closed optional preflight mode and preserves plain listing",
  cluster.revision === 2
    && regInput.validate({ limit: 10 }) === true
    && regInput.validate({ preflight: { endpoint: "orders.example", command: "create" } }) === true
    && regInput.validate({ preflight: { endpoint: "orders.example", command: "create", undeclared: 1 } }) === false
    && regOutput.validate({ rows: [], source: "recorded-ceiling" }) === true
    && regOutput.validate(sampleRegPreflight) === true,
  {
    revision: cluster.revision,
    preflightInputOk: regInput.validate({ preflight: { endpoint: "orders.example", command: "create" } }),
    preflightOutputOk: regOutput.validate(sampleRegPreflight),
  },
);

// Cell 3 (R2): credential without listing grant carries no registry endpoints grant (same broker refusal as plain listing).
const noListingPerms = core.permissionsFor("agent", space, {
  owner: core.DEV_OWNER,
  actor: "worker0",
  connId: "conn12345670",
  lifecycleUid: core.mintLifecycleUid(),
}, {
  capabilities: [],
}) as { pub?: { allow?: string[] } };
const noListingAllow = noListingPerms.pub?.allow ?? [];
suite.check(
  "credential without listing grant carries no registry endpoints or preflight grant",
  !noListingAllow.some((row) => row.includes(".registry.endpoints."))
    && !noListingAllow.some((row) => row.includes(".registry.preflight.")),
  noListingAllow.length,
);

// Cell 4 (Choice B): spawn manager-caller keeps exact 6 SPAWN_VIEW_READS without expanding permission rows.
const perms = core.permissionsFor("manager-caller", space, {
  owner: core.DEV_OWNER,
  actor: "worker1",
  connId: "conn12345678",
  lifecycleUid,
}, {
  capabilities: ["spawn"],
  managerInstanceId: instanceId,
}) as { pub?: { allow?: string[] } };
const pubAllow = perms.pub?.allow ?? [];
suite.check(
  "spawn manager-caller profile grants spawn and status on the pinned instance without expanding SPAWN_VIEW_READS",
  pubAllow.some((row) => row.includes(`.inst.manager.${instanceId}.spawn.`))
    && pubAllow.some((row) => row.includes(`.inst.manager.${instanceId}.status.`))
    && !pubAllow.some((row) => row.includes(".preflight-spawn.")),
  pubAllow.length,
);

// Cell 5 (Choice B): manager-caller without spawn carries no spawn grant.
const noSpawnPerms = core.permissionsFor("manager-caller", space, {
  owner: core.DEV_OWNER,
  actor: "worker2",
  connId: "conn12345679",
  lifecycleUid: core.mintLifecycleUid(),
}, {
  capabilities: [],
  managerInstanceId: instanceId,
}) as { pub?: { allow?: string[] } };
const noSpawnAllow = noSpawnPerms.pub?.allow ?? [];
suite.check(
  "manager-caller without spawn carries no spawn grant",
  !noSpawnAllow.some((row) => row.includes(`.inst.manager.${instanceId}.spawn.`))
    && !noSpawnAllow.some((row) => row.includes(".preflight-spawn.")),
  noSpawnAllow.length,
);

// Cell 6 (Choice B, RED before product): SPAWN_INPUT_SCHEMA declares optional boolean checkOnly while staying closed.
const compiledSpawnInput = core.compileContract({ root: core.SPAWN_INPUT_SCHEMA });
const spawnProps = core.SPAWN_INPUT_SCHEMA.properties as Record<string, unknown>;
suite.check(
  "SPAWN_INPUT_SCHEMA declares optional boolean checkOnly while remaining closed",
  "checkOnly" in spawnProps
    && core.SPAWN_INPUT_SCHEMA.additionalProperties === false
    && compiledSpawnInput.validate({ name: "worker", checkOnly: true }) === true
    && compiledSpawnInput.validate({ name: "worker", checkOnly: true, unknownExtra: 1 }) === false,
  { hasCheckOnly: "checkOnly" in spawnProps, errors: compiledSpawnInput.validate.errors },
);

const surface = core as Record<string, unknown>;

type DeriveVerdict = (facets: {
  permission: "allowed" | "denied" | "unknown";
  availability: "accepting" | "not-accepting" | "stale" | "unknown";
  compatibility: "compatible" | "incompatible" | "unknown";
}) => "yes" | "no" | "unknown";

// Cell 7 (RED before product): derivePreflightVerdict never promotes unknown or stale to yes.
const deriveVerdict = surface.derivePreflightVerdict as DeriveVerdict | undefined;
let verdictOk = false;
if (typeof deriveVerdict === "function") {
  const permsList = ["allowed", "denied", "unknown"] as const;
  const availList = ["accepting", "not-accepting", "stale", "unknown"] as const;
  const compatList = ["compatible", "incompatible", "unknown"] as const;
  verdictOk = true;
  for (const permission of permsList) {
    for (const availability of availList) {
      for (const compatibility of compatList) {
        const v = deriveVerdict({ permission, availability, compatibility });
        const expected = permission === "allowed" && availability === "accepting" && compatibility === "compatible"
          ? "yes"
          : permission === "denied" || availability === "not-accepting" || compatibility === "incompatible"
            ? "no"
            : "unknown";
        if (v !== expected) verdictOk = false;
        if ((permission === "unknown" || availability === "unknown" || availability === "stale" || compatibility === "unknown") && v === "yes")
          verdictOk = false;
      }
    }
  }
}
suite.check(
  "derivePreflightVerdict never promotes unknown or stale to yes",
  verdictOk,
  typeof deriveVerdict === "function" ? "verdict mismatch" : "derivePreflightVerdict not exported",
);

type AssertNextStep = (text: string) => void;
type RenderOverview = (overview: {
  observedAt: number;
  generation: { caller: string; source: "live-ledger" | "recorded-ceiling" | "no-permission-system"; policyRev?: number };
  managers: { visible: number; complete: boolean; accepting: string[]; exceptions: { id: string; state: string; reason: string }[]; limits: string };
  endpoints: { visible: number; complete: boolean; items: { endpoint: string; instances: string[]; summary: string }[] };
  complete: boolean;
  truncated: boolean;
  next?: string;
}) => string;

// Cell 8 (RED before product): short view <= 12 lines, marks truncated answers incomplete, rejects owner tokens in nextStep.
const assertNextStep = surface.assertRoleOnlyNextStep as AssertNextStep | undefined;
const renderOverview = surface.renderPreflightShortOverview as RenderOverview | undefined;
let shortViewOk = false;
if (typeof assertNextStep === "function" && typeof renderOverview === "function") {
  let rejectedOwner = false;
  try { assertNextStep("ask u_aaaaaaaaaaaaaaaaaaaaaaaaaa to widen grant"); } catch { rejectedOwner = true; }
  let acceptedRole = true;
  try { assertNextStep('spawn without role "reader" or request role:reader'); } catch { acceptedRole = false; }
  const rendered = renderOverview({
    observedAt: 1797200000000,
    generation: { caller: "g_test1", source: "live-ledger", policyRev: 4 },
    managers: {
      visible: 6,
      complete: false,
      accepting: ["m_01", "m_02"],
      exceptions: [{ id: "m_05", state: "not-accepting", reason: "at capacity" }],
      limits: "role delegation needs role:<r> capability",
    },
    endpoints: {
      visible: 1,
      complete: true,
      items: [{ endpoint: "orders", instances: ["e_7c1"], summary: "create [mode=owner] -> unknown (server-side check past ceiling)" }],
    },
    complete: false,
    truncated: true,
    next: "m_02",
  });
  const lines = rendered.split("\n").filter((l) => l.length > 0);
  shortViewOk = rejectedOwner && acceptedRole && lines.length <= 12 && rendered.includes('after="m_02"') && rendered.includes("incomplete");
}
suite.check(
  "short view stays within 12 lines, marks truncated answers incomplete, and rejects owner tokens in nextStep",
  shortViewOk,
  typeof renderOverview === "function" ? "short view contract failed" : "short view helpers not exported",
);

type NotVisibleBuilder = (input: {
  observedAt: number;
  generation: { caller: string; source: "live-ledger" | "recorded-ceiling" | "no-permission-system" };
  action: string;
  target: { endpoint: string; instanceId?: string; command: string };
}) => {
  verdict: string;
  permission: string;
  availability: string;
  compatibility: string;
  reason: string;
  nextStep: string;
};

// Cell 9 (RED before product): preflightNotVisibleAnswer returns uniform opaque denial shape.
const notVisible = surface.preflightNotVisibleAnswer as NotVisibleBuilder | undefined;
let notVisibleOk = false;
if (typeof notVisible === "function") {
  const base = { observedAt: 1797200000000, generation: { caller: "g_1", source: "recorded-ceiling" as const }, action: "endpoint.invoke" };
  const a = notVisible({ ...base, target: { endpoint: "x.example", instanceId: "i1", command: "run" } });
  const b = notVisible({ ...base, target: { endpoint: "x.example", instanceId: "i1", command: "run" } });
  notVisibleOk = JSON.stringify(a) === JSON.stringify(b)
    && a.verdict === "no" && a.permission === "denied" && a.availability === "unknown" && a.compatibility === "unknown"
    && a.reason === "target not visible";
}
suite.check(
  "preflightNotVisibleAnswer returns uniform opaque denial shape",
  notVisibleOk,
  typeof notVisible === "function" ? "unexpected shape" : "preflightNotVisibleAnswer not exported",
);

console.log(`PASS preflight-contract: cells=${suite.passed() + suite.failed()} passed=${suite.passed()} failed=${suite.failed()}`);
suite.finish();
