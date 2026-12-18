import type { Msg, NatsConnection } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AGENT_CLUSTER, AGENT_COMMANDS, AGENT_CONTRACTS, AGENT_ENDPOINT, AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA, nativeControlsContractFor } from "../src/agent-endpoint.js";
import { buildPrincipalRequest } from "../src/endpoint-call.js";
import { buildClusterDocument } from "../src/endpoint-cluster.js";
import { EpEnvelopeError, parseEndpointReply, type EndpointReply } from "../src/endpoint-envelope.js";
import { EndpointPrincipalServe } from "../src/endpoint-principal-serve.js";
import { servePrincipalRoute } from "../src/endpoint-serve.js";

const { check, finish } = createSuite();
const command = "native-controls";
const current = AGENT_CONTRACTS[command]!;
const legacy = nativeControlsContractFor();
const registered = AGENT_CLUSTER.commands.find(row => row.name === command)!;
const shippedInput = "sha256:db5901640d135e751eeae5123cac98a69d2873e5a7be7eae4d82f41fc329c0da";
check("the stock and revision 16 native-controls output pins match their expected digests",
  legacy.input.closureDigest === shippedInput && current.input.closureDigest === shippedInput && registered.inputDigest === shippedInput &&
  legacy.output.closureDigest === "sha256:cc06f5d1402d1f39cff87f4ce35fc5f568f6afb150c53b2f2ed582906b95b1d8" &&
  current.output.closureDigest === "sha256:b64e98099f5a01757da64291a9395bb678d77e361369d6af2b093d52f402d42a" &&
  registered.outputDigest === current.output.closureDigest);
const principal = { owner: "u_alice", actor: "coder", uid: "a".repeat(26), runtimeId: "runtime-fixture" };
const caller = { owner: principal.owner, actor: "web", uid: "b".repeat(26) };
const row = { id: "f".repeat(16), title: "Fixture server", scope: "profile", origin: "configured", transport: "http", connection: "disabled" };
const page = (actions: unknown[]) => ({ runtime: { id: principal.runtimeId, startedAt: 1 }, kind: "mcp", revision: "x".repeat(16), items: [{ ...row, actions }] });
const plain = { action: "mcp-remove", availability: "enabled" };
const annotated = { ...plain, persistence: "session" };
const plainEnable = { action: "mcp-enable", availability: "locked", reason: "Managed server" };
const saved = { ...plainEnable, persistence: "saved" };
check("the old closed schema rejects persistence and the new one accepts both values or omission",
  legacy.output.closureDigest !== current.output.closureDigest && legacy.output.validate(page([plain])) &&
  !legacy.output.validate(page([annotated])) && current.output.validate(page([plain])) &&
  current.output.validate(page([annotated, saved])));
check("the new closed schema refuses unknown metadata and persistence on another action",
  !current.output.validate(page([{ ...annotated, persistence: "unknown" }])) &&
  !current.output.validate(page([{ ...annotated, action: "mcp-reconnect" }])));

let receive!: (err: null, msg: Pick<Msg, "subject" | "data">) => void;
let answer!: (value: EndpointReply) => void;
let receiveReply: typeof receive | undefined;
let reads = 0;
let describes = 0;
let offered = page([annotated, saved]);
let describeMode: "missing" | "refused" | "timeout" | undefined;
let describeReply = false;
let outputPins: string[] = [];
const broker = {
  subscribe(filter: string, opts: { callback: typeof receive }) {
    if (filter.includes(".ep.prin-reply.")) {
      receiveReply = opts.callback;
      return { unsubscribe() { receiveReply = undefined; } };
    }
    receive = opts.callback;
    return { async drain() {} };
  },
  status() { return { stop() {}, async *[Symbol.asyncIterator]() {} }; },
  async flush() {},
  async closed() {},
  publish(subject: string, data: Uint8Array) {
    if (subject.includes(".ep.prin.")) {
      if (subject.includes(".describe.")) {
        describes++;
        if (describeMode === "timeout") return;
        describeReply = true;
      } else {
        outputPins.push(JSON.parse(new TextDecoder().decode(data)).op.outputDigest);
      }
      receive(null, { subject, data });
    } else if (receiveReply) {
      if (describeReply && describeMode) {
        const reply = JSON.parse(new TextDecoder().decode(data));
        if (describeMode === "missing") delete reply.data.descriptor.clusters[0].document;
        data = new TextEncoder().encode(JSON.stringify(describeMode === "refused" ? {
          v: 1, id: reply.id, ok: false, error: { code: "permission-denied", message: "fixture refusal" },
        } : reply));
      }
      describeReply = false;
      receiveReply(null, { subject, data });
    }
    else answer(parseEndpointReply(JSON.parse(new TextDecoder().decode(data))));
  },
} as unknown as NatsConnection;
const serving = servePrincipalRoute(broker, "fixture", principal, { endpoint: AGENT_ENDPOINT, cluster: AGENT_CLUSTER,
  handlers: AGENT_CLUSTER.commands.map(({ name }) => ({ command: name, contract: AGENT_CONTRACTS[name]!, handler: () => { reads++; return offered; } })),
});
await serving.ready;
async function call(contract: typeof legacy, outputDigest?: string): Promise<EndpointReply> {
  const request = buildPrincipalRequest("fixture", { principal, authority: "owner" }, {
    endpoint: AGENT_ENDPOINT, command, contract, caller, name: "Web", args: { runtimeId: principal.runtimeId, kind: "mcp" },
  }, { deadlineMs: 2000 });
  const body = JSON.parse(new TextDecoder().decode(request.body));
  if (outputDigest !== undefined) body.op.outputDigest = outputDigest;
  return new Promise(resolve => {
    answer = resolve;
    receive(null, { subject: request.subject, data: new TextEncoder().encode(JSON.stringify(body)) });
  });
}
const oldReply = await call(legacy);
check("a legacy pin receives the same output bytes as the unannotated page on the old contract",
  oldReply.ok && legacy.output.validate(oldReply.data) && JSON.stringify(oldReply.data) === JSON.stringify(page([plain, plainEnable])));
const newReply = await call(current);
check("the current pin receives the annotated offers",
  newReply.ok && current.output.validate(newReply.data) && JSON.stringify(newReply.data).includes('"persistence":"saved"'));
const mismatch = await call(current, `sha256:${"c".repeat(64)}`);
check("an unknown output pin is refused before dispatch", !mismatch.ok && mismatch.error.code === "contract-mismatch" && reads === 2);
offered = page([{ ...annotated, persistence: "unknown" }]);
const invalidLegacy = await call(legacy);
check("legacy projection reports invalid connector data after dispatch",
  !invalidLegacy.ok && invalidLegacy.error.code === "internal" && invalidLegacy.error.outcome === "executed" && reads === 3);
offered = page([annotated, saved]);
const reader = (target: typeof principal, space = "fixture") => {
  const endpoint = new EndpointPrincipalServe(
    { space, owner: caller.owner, actor: caller.actor, card: { name: "Web" } } as ConstructorParameters<typeof EndpointPrincipalServe>[0],
    { nc: broker } as ConstructorParameters<typeof EndpointPrincipalServe>[1],
    {} as ConstructorParameters<typeof EndpointPrincipalServe>[2],
    { emitRecoverable() {}, requireLifecycleUid: () => caller.uid, notLiveMsg: () => "not connected" },
    {} as ConstructorParameters<typeof EndpointPrincipalServe>[4],
  );
  return (readerAccepts?: readonly string[], cursor?: string, addressed = target, deadlineMs = 2000) => endpoint.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: addressed,
    authority: "owner", command, args: { runtimeId: addressed.runtimeId, kind: "mcp", ...(cursor === undefined ? {} : { cursor }) },
    deadlineMs, readerAccepts });
};
const assertLegacy = (reply: EndpointReply) => reply.ok && legacy.output.validate(reply.data) &&
  JSON.stringify(reply.data) === JSON.stringify(page([plain, plainEnable]));
const accepts = [current.output.closureDigest, legacy.output.closureDigest];
const upgradedReader = reader(principal);
check("omitting opt-in selects legacy without sending describe", assertLegacy(await upgradedReader()) && describes === 0);
const capable = await upgradedReader(accepts);
check("an opted-in reader discovers the current pin and receives persistence",
  capable.ok && JSON.stringify(capable.data) === JSON.stringify(page([annotated, saved])) && describes === 1);
const olderTab = await upgradedReader();
const olderTabNext = await upgradedReader(undefined, "c".repeat(24));
check("after the backend caches current discovery, an old tab still gets legacy first and continuation pages",
  assertLegacy(olderTab) && assertLegacy(olderTabNext) && describes === 1);
const cursor = "c".repeat(24);
const cachedPages = new Map([
  [JSON.stringify([cursor, legacy.output.closureDigest]), olderTabNext],
  [JSON.stringify([cursor, current.output.closureDigest]), capable],
]);
const oldTabPin = nativeControlsContractFor({ seatOutputDigest: current.output.closureDigest });
const cachedLegacy = cachedPages.get(JSON.stringify([cursor, oldTabPin.output.closureDigest]));
check("a cache partitioned by output pin serves legacy continuation bytes to an old tab after upgrade",
  cachedLegacy !== undefined && assertLegacy(cachedLegacy));
check("the stock selector requires both the seat pin and the reader opt-in",
  nativeControlsContractFor({ seatOutputDigest: current.output.closureDigest }).output.closureDigest === legacy.output.closureDigest &&
  nativeControlsContractFor({ seatOutputDigest: legacy.output.closureDigest, readerAccepts: accepts })?.output.closureDigest === legacy.output.closureDigest);
for (const [mode, reason] of [["missing", "unreadable"], ["refused", "refused"], ["timeout", "deadline"], [undefined, "no-common"]] as const) {
  const before = describes, pins = outputPins.length;
  describeMode = mode;
  const refused = await reader(principal)(mode ? accepts : [`sha256:${"f".repeat(64)}`], undefined, principal, 50).then(() => false, (err: unknown) =>
    err instanceof EpEnvelopeError && err.code === "unavailable" && err.outcome === "not-executed" && err.details?.[0]?.reason === reason);
  check(`describe ${reason} returns typed unavailable with no native read or retry`, refused && describes === before + 1 && outputPins.length === pins);
}
describeMode = undefined;
await serving.stop();
let addressed = { ...principal, runtimeId: "runtime-legacy" };
const oldCluster = buildClusterDocument(AGENT_CLUSTER.urn, 15, AGENT_COMMANDS.map(def => def.name === command
  ? { ...def, output: AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA } : def));
const oldSeatFor = (space: string, seat: typeof principal) => servePrincipalRoute(broker, space, seat, { endpoint: AGENT_ENDPOINT, cluster: oldCluster,
  handlers: AGENT_CLUSTER.commands.map(({ name }) => ({ command: name, contract: name === command ? legacy : AGENT_CONTRACTS[name]!,
    handler: () => ({ ...page([plain, plainEnable]), runtime: { id: seat.runtimeId, startedAt: 1 } }) })),
});
for (const [name, seat, space] of [
  ["runtime", addressed, "fixture"],
  ["lifecycle", { ...addressed, uid: "c".repeat(26) }, "fixture"],
  ["principal", { ...addressed, uid: "c".repeat(26), actor: "other" }, "fixture"],
  ["space", { ...addressed, uid: "c".repeat(26), actor: "other" }, "fixture2"],
] as const) {
  addressed = seat;
  const oldSeat = oldSeatFor(space, seat);
  await oldSeat.ready;
  const before = describes;
  const read = space === "fixture" ? upgradedReader : reader(seat, space);
  const onOldSeat = await read(accepts, undefined, seat);
  const onOldSeatAgain = await read(accepts, undefined, seat);
  check(`changing ${name} re-describes and then caches a verified legacy pin`,
    onOldSeat.ok && onOldSeatAgain.ok && legacy.output.validate(onOldSeat.data) && describes === before + 1 &&
    outputPins.slice(-2).every(pin => pin === legacy.output.closureDigest));
  await oldSeat.stop();
}
console.log(`native-controls output pins: legacy=${legacy.output.closureDigest} revision${AGENT_CLUSTER.revision}=${current.output.closureDigest}`);
finish();
