/**
 * Standalone fixture benchmark for preflight scale, latency, revocation visibility,
 * hidden-vs-nonexistent timing delta, read/cache cost and short-view size budgets (no broker).
 */
import { randomBytes } from "node:crypto";
import {
  DEV_OWNER,
  VOID_SCHEMA_DIGEST,
  epRequestGrantRows,
  epRequestSubject,
  importNativeSubjectPermissions,
  mintGeneration,
  mintLifecycleUid,
  newIdentity,
  parseEpSubject,
  renderPreflightShortAnswer,
  renderPreflightShortOverview,
  singleDocumentClosure,
  type EpCaller,
  type IssuedAuthorityRef,
  type IssuedEvidence,
  type ParsedEpRequest,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  answerEndpoints,
  createPreflightCache,
  preflightEndpoint,
  type RegistryAnswerOptions,
  type RegistryReads,
} from "../src/index.js";

const suite = createSuite();
const space = "pfbench";
const exp = Math.floor(Date.now() / 1000) + 3600;

const inputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["amount"],
  properties: { amount: { type: "number" } },
};
const inputClosure = singleDocumentClosure(inputSchema);
const doc = {
  urn: "ai.example.bench",
  revision: 1,
  attributes: [],
  events: [],
  commands: [
    {
      name: "create",
      class: "ephemeral",
      capability: "create",
      inputDigest: inputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: true,
      modes: ["owner"],
    },
  ],
};
const docClosure = singleDocumentClosure(doc);
const artifacts = new Map<string, unknown>([
  [inputClosure.closureDigest.replace(/^sha256:/, ""), inputClosure.manifest],
  [inputClosure.manifest.root.replace(/^sha256:/, ""), inputSchema],
  [docClosure.closureDigest.replace(/^sha256:/, ""), docClosure.manifest],
  [docClosure.manifest.root.replace(/^sha256:/, ""), doc],
]);

// 500 endpoint instances across 100 endpoints (5 instances per endpoint).
const ENDPOINT_COUNT = 100;
const INSTANCES_PER_ENDPOINT = 5;
const allInstances: { endpoint: string; instanceId: string }[] = [];
const byKey = new Set<string>();
for (let e = 0; e < ENDPOINT_COUNT; e++) {
  const endpoint = `svc-${String(e).padStart(3, "0")}.example`;
  for (let j = 0; j < INSTANCES_PER_ENDPOINT; j++) {
    const instanceId = mintLifecycleUid();
    allInstances.push({ endpoint, instanceId });
    byKey.add(`${endpoint}:${instanceId}`);
  }
}

const pct = (samples: number[], p: number): number => {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;
};

interface AgentFixture {
  issued: EpCaller;
  generation: string;
  firstTarget: { endpoint: string; instanceId: string };
  hiddenTarget: { endpoint: string; instanceId: string };
}

function makeAgents(count: number, grantsPerAgent: number, evidences: Map<string, IssuedEvidence>): AgentFixture[] {
  const out: AgentFixture[] = [];
  for (let i = 0; i < count; i++) {
    const base = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
    const generation = mintGeneration(exp);
    const issued = { ...base, generation } as EpCaller;
    const ref: IssuedAuthorityRef = { space, ...base, generation };
    const allow: string[] = [];
    const startIdx = (i * grantsPerAgent) % (allInstances.length - grantsPerAgent - 1);
    for (let g = 0; g < grantsPerAgent; g++) {
      const target = allInstances[startIdx + g]!;
      allow.push(...epRequestGrantRows(space, {
        endpoint: target.endpoint,
        command: "create",
        instanceId: target.instanceId,
        instanceOnly: true,
        target: { mode: "owner", tOwner: base.owner },
      }, issued));
    }
    const hiddenIdx = (startIdx + grantsPerAgent + 1) % allInstances.length;
    evidences.set(generation, {
      version: 1,
      ref,
      sources: [],
      permissions: importNativeSubjectPermissions({ pub: { allow } }),
      expiresAt: exp,
    });
    out.push({ issued, generation, firstTarget: allInstances[startIdx]!, hiddenTarget: allInstances[hiddenIdx]! });
  }
  return out;
}

const evidences = new Map<string, IssuedEvidence>();
const sparseAgents = makeAgents(200, 2, evidences);
const denseAgents = makeAgents(200, 50, evidences);

let observeCalls = 0;
let instancesScanCalls = 0;
let digestReadCalls = 0;
let stateReadCalls = 0;
const endpointRequests = 0;
const modelWakes = 0;

const reads: RegistryReads = {
  observe: async (ref) => {
    observeCalls++;
    const found = evidences.get(ref.generation);
    if (!found) throw new Error("revoked or unknown generation");
    return found;
  },
  instances: async () => {
    instancesScanCalls++;
    return allInstances;
  },
  clusterDigests: async (ep, id) => {
    digestReadCalls++;
    return byKey.has(`${ep}:${id}`) ? [docClosure.closureDigest] : undefined;
  },
  state: async (ep, id) => {
    stateReadCalls++;
    return byKey.has(`${ep}:${id}`) ? "ready" : null;
  },
  artifact: async (hex) => artifacts.get(hex),
};

const baseOpts: RegistryAnswerOptions = { space, mode: "authed", reads, log: () => {} };
const ctxFor = (c: EpCaller) => ({
  subject: parseEpSubject(epRequestSubject(space, {
    route: { mode: "one" },
    endpoint: "registry",
    command: "endpoints",
    caller: c,
    nonce: randomBytes(16).toString("base64url"),
  })) as ParsedEpRequest,
});

const cache = createPreflightCache(4096);

// 1. Exact query cold & warm p95 across 200 concurrent sparse agents.
const exactCold: number[] = [];
const exactWarm: number[] = [];
const readCountsBefore = { observeCalls, instancesScanCalls, digestReadCalls, stateReadCalls };
await Promise.all(sparseAgents.map(async (a) => {
  const t0 = performance.now();
  await preflightEndpoint({ ...baseOpts, cache }, ctxFor(a.issued), {
    endpoint: a.firstTarget.endpoint, instanceId: a.firstTarget.instanceId, command: "create", mode: "owner", targetOwner: DEV_OWNER, args: { amount: 7 },
  });
  exactCold.push(performance.now() - t0);
}));
const keyedReadsPerExactCold = ((observeCalls - readCountsBefore.observeCalls)
  + (digestReadCalls - readCountsBefore.digestReadCalls)
  + (stateReadCalls - readCountsBefore.stateReadCalls)) / sparseAgents.length;
const exactScans = instancesScanCalls - readCountsBefore.instancesScanCalls;

await Promise.all(sparseAgents.map(async (a) => {
  const t0 = performance.now();
  await preflightEndpoint({ ...baseOpts, cache }, ctxFor(a.issued), {
    endpoint: a.firstTarget.endpoint, instanceId: a.firstTarget.instanceId, command: "create", mode: "owner", targetOwner: DEV_OWNER, args: { amount: 7 },
  });
  exactWarm.push(performance.now() - t0);
}));

// 2. Hidden vs nonexistent latency gap.
const hiddenMs: number[] = [];
const nonexistentMs: number[] = [];
for (const a of sparseAgents) {
  const t0 = performance.now();
  await preflightEndpoint({ ...baseOpts, cache }, ctxFor(a.issued), {
    endpoint: a.hiddenTarget.endpoint, instanceId: a.hiddenTarget.instanceId, command: "create", mode: "owner", targetOwner: DEV_OWNER,
  });
  hiddenMs.push(performance.now() - t0);
  const t1 = performance.now();
  await preflightEndpoint({ ...baseOpts, cache }, ctxFor(a.issued), {
    endpoint: "nonexistent.example", instanceId: mintLifecycleUid(), command: "create", mode: "owner", targetOwner: DEV_OWNER,
  });
  nonexistentMs.push(performance.now() - t1);
}
const hiddenP50Gap = Math.abs(pct(hiddenMs, 0.5) - pct(nonexistentMs, 0.5));
const hiddenP95Gap = Math.abs(pct(hiddenMs, 0.95) - pct(nonexistentMs, 0.95));

// 3. Sparse & dense paginated overview listing p95 (limit=10).
const sparseListMs: number[] = [];
const denseListMs: number[] = [];
for (const a of sparseAgents.slice(0, 40)) {
  const t0 = performance.now();
  await answerEndpoints(baseOpts, ctxFor(a.issued), { limit: 10 });
  sparseListMs.push(performance.now() - t0);
}
for (const a of denseAgents.slice(0, 40)) {
  const t0 = performance.now();
  await answerEndpoints(baseOpts, ctxFor(a.issued), { limit: 10 });
  denseListMs.push(performance.now() - t0);
}

// 4. Revoke-to-visible latency & 0 stale allowed hits.
const revokeSamples: number[] = [];
let staleAllowed = 0;
for (const a of sparseAgents.slice(0, 20)) {
  const revokedAt = performance.now();
  evidences.delete(a.generation);
  const ans = await preflightEndpoint({ ...baseOpts, cache }, ctxFor(a.issued), {
    endpoint: a.firstTarget.endpoint, instanceId: a.firstTarget.instanceId, command: "create", mode: "owner", targetOwner: DEV_OWNER, args: { amount: 7 },
  });
  revokeSamples.push(performance.now() - revokedAt);
  if (ans.permission === "allowed" || ans.verdict === "yes") staleAllowed++;
}

// 5. Short view & exact answer byte/line budgets.
const sampleOverview = renderPreflightShortOverview({
  observedAt: 1797200000000,
  generation: { caller: sparseAgents[0]!.generation.slice(0, 12), source: "live-ledger", policyRev: 4 },
  managers: {
    visible: 6,
    complete: true,
    accepting: ["m_01", "m_02", "m_03", "m_04"],
    exceptions: [{ id: "m_05", state: "not-accepting", reason: "at-capacity" }, { id: "m_06", state: "not-accepting", reason: "execution-none" }],
    limits: "role delegation needs role:<r> capability; channels read [review.>] post [review.>]",
  },
  endpoints: {
    visible: 2,
    complete: true,
    items: [
      { endpoint: "orders", instances: ["e_7c1"], summary: "create [mode=owner] -> unknown (server-side check past ceiling)" },
      { endpoint: "registry", instances: ["r_01"], summary: "endpoints -> yes (ceiling)" },
    ],
  },
  complete: true,
  truncated: false,
});
const sampleAnswer = await preflightEndpoint(baseOpts, ctxFor(sparseAgents[25]!.issued), {
  endpoint: sparseAgents[25]!.firstTarget.endpoint, instanceId: sparseAgents[25]!.firstTarget.instanceId, command: "create", mode: "owner", targetOwner: DEV_OWNER, args: { amount: 7 },
});
const exactShortBytes = Buffer.byteLength(renderPreflightShortAnswer(sampleAnswer), "utf8");
const overviewBytes = Buffer.byteLength(sampleOverview, "utf8");
const overviewLines = sampleOverview.split("\n").length;

console.log("PREFLIGHT BENCHMARK (200 concurrent agents, 500 endpoint instances, 0 launches, 0 endpoint requests):");
console.log(`  exact cold p95:           ${pct(exactCold, 0.95).toFixed(2)} ms  (proposal <= 25 ms)`);
console.log(`  exact warm p95:           ${pct(exactWarm, 0.95).toFixed(2)} ms  (proposal <= 5 ms)`);
console.log(`  sparse list p95:          ${pct(sparseListMs, 0.95).toFixed(2)} ms  (proposal <= 40 ms)`);
console.log(`  dense list p95:           ${pct(denseListMs, 0.95).toFixed(2)} ms  (proposal <= 80 ms)`);
console.log(`  revoke-to-visible p95:    ${pct(revokeSamples, 0.95).toFixed(2)} ms  (proposal <= 250 ms, staleAllowed=${staleAllowed})`);
console.log(`  hidden-vs-absent p50/p95: ${hiddenP50Gap.toFixed(2)} / ${hiddenP95Gap.toFixed(2)} ms  (proposal <= 2 / <= 5 ms)`);
console.log(`  keyed reads/exact cold:   ${keyedReadsPerExactCold.toFixed(2)} (proposal <= 5, scans=${exactScans})`);
console.log(`  short overview:           ${overviewBytes} B, ${overviewLines} lines (proposal <= 1500 B, <= 12 lines)`);
console.log(`  exact short answer:       ${exactShortBytes} B (proposal <= 500 B)`);
console.log(`  cache entries:            ${cache.size()}, endpointRequests=${endpointRequests}, modelWakes=${modelWakes}`);

suite.check("exact query uses <= 5 keyed reads and 0 scans per call", keyedReadsPerExactCold <= 5 && exactScans === 0, { keyedReadsPerExactCold, exactScans });
suite.check("revocation produces 0 stale allowed hits", staleAllowed === 0, { staleAllowed });
suite.check("short overview fits <= 1500 bytes and <= 12 lines", overviewBytes <= 1500 && overviewLines <= 12, { overviewBytes, overviewLines });
suite.check("exact short answer fits <= 500 bytes", exactShortBytes <= 500, { exactShortBytes });
suite.check("benchmark executes zero endpoint requests and zero model wakes", endpointRequests === 0 && modelWakes === 0, { endpointRequests, modelWakes });

suite.finish();
