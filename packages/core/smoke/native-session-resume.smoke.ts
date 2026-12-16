/**
 * `session-resume` joins revision 14 of the `agent` endpoint (SPEC 13.22). The revision 13 schemas
 * are read from a verbatim copy of `agent-native-schema.ts` as it was at revision 13
 * (`fixtures/agent-native-schema-r13.ts`), so a pinned digest is compared with the bytes an older
 * caller embedded, not with a second copy of today's code.
 *
 * Cells: the revision 13 `native-action` input and `native-controls` output this revision still
 * serves equal the revision 13 bytes; the other native digests are unchanged; the current input takes
 * `session-resume` with `{}` only and the revision 13 input refuses it; the row rule refuses it on the
 * current or an archived row; on a served route, a revision 13 pin of `native-controls` gets the
 * sessions page without the offer, a revision 13 pin of `native-action` naming `session-resume` is
 * refused `bad-request` before the handler, and naming another action reaches the handler.
 *
 * Run: pnpm smoke:native-session-resume
 */
import type { Msg, NatsConnection } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  AGENT_CLUSTER, AGENT_CONTRACTS, AGENT_ENDPOINT, AGENT_NATIVE_ACTION_LEGACY_INPUT_SCHEMA, AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA, nativeRowDefect,
} from "../src/agent-endpoint.js";
import { buildPrincipalRequest } from "../src/endpoint-call.js";
import { parseEndpointReply, type EndpointReply } from "../src/endpoint-envelope.js";
import { servePrincipalRoute } from "../src/endpoint-serve.js";
import { compileContract, singleDocumentClosure } from "../src/schema-profile.js";
import * as r13 from "./fixtures/agent-native-schema-r13.js";

const { check, finish } = createSuite();
const digest = (schema: unknown) => singleDocumentClosure(schema).closureDigest;
const RID = "runtime-fixture";

check("the revision 13 native-action input served beside revision 14 equals the revision 13 bytes",
  digest(AGENT_NATIVE_ACTION_LEGACY_INPUT_SCHEMA) === digest(r13.AGENT_NATIVE_ACTION_INPUT_SCHEMA)
  && digest(AGENT_NATIVE_ACTION_LEGACY_INPUT_SCHEMA) !== AGENT_CONTRACTS["native-action"]!.input.closureDigest);
check("the revision 13 native-controls output served beside revision 14 equals the revision 13 bytes",
  digest(AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA) === digest(r13.AGENT_NATIVE_CONTROLS_OUTPUT_SCHEMA)
  && digest(AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA) !== AGENT_CONTRACTS["native-controls"]!.output.closureDigest);
const r13Digests: Record<string, string> = {
  "native-controls.input": digest(r13.AGENT_NATIVE_CONTROLS_INPUT_SCHEMA),
  "native-action.output": digest(r13.AGENT_NATIVE_ACTION_OUTPUT_SCHEMA),
  "native-action-state.input": digest(r13.AGENT_NATIVE_ACTION_STATE_INPUT_SCHEMA),
  "native-action-state.output": digest(r13.AGENT_NATIVE_ACTION_STATE_OUTPUT_SCHEMA),
};
const changed = Object.entries(r13Digests).filter(([at, was]) => {
  const [command, side] = at.split(".") as [string, "input" | "output"];
  return AGENT_CONTRACTS[command]![side].closureDigest !== was;
});
check("the other native digests are the revision 13 ones", changed.length === 0, changed);

const action = (name: string, args: Record<string, unknown> = {}) =>
  ({ runtimeId: RID, revision: "v".repeat(16), key: "k".repeat(16), action: name, resourceId: "s".repeat(16), args });
const current = AGENT_CONTRACTS["native-action"]!.input;
const legacyIn = compileContract({ root: AGENT_NATIVE_ACTION_LEGACY_INPUT_SCHEMA });
check("revision 14 takes session-resume with empty args only, and revision 13 refuses it",
  current.validate(action("session-resume")) && !current.validate(action("session-resume", { id: "x" }))
  && !legacyIn.validate(action("session-resume")) && legacyIn.validate(action("session-archive")));

const row = (extra: Record<string, unknown>) => ({ id: "s".repeat(16), title: "Saved", scope: "project", state: "saved", actions: [{ action: "session-resume", availability: "enabled" }], ...extra });
check("a saved row may offer session-resume; the current or an archived row may not",
  nativeRowDefect("sessions", row({})) === undefined
  && nativeRowDefect("sessions", row({ current: true, state: "active" })) !== undefined
  && nativeRowDefect("sessions", row({ state: "archived" })) !== undefined);

const principal = { owner: "u_alice", actor: "coder", uid: "a".repeat(26), runtimeId: RID };
const caller = { owner: principal.owner, actor: "web", uid: "b".repeat(26) };
const page = { runtime: { id: RID, startedAt: 1 }, kind: "sessions", revision: "x".repeat(16), items: [
  { ...row({}), actions: [{ action: "session-rename", availability: "enabled" }, { action: "session-resume", availability: "enabled" }] },
] };
const acted: string[] = [];
let receive!: (err: null, msg: Pick<Msg, "subject" | "data">) => void;
let answer!: (value: EndpointReply) => void;
const broker = {
  subscribe(_filter: string, opts: { callback: typeof receive }) { receive = opts.callback; return { async drain() {} }; },
  async flush() {},
  async closed() {},
  publish(_subject: string, bytes: Uint8Array) { answer(parseEndpointReply(JSON.parse(new TextDecoder().decode(bytes)))); },
} as unknown as NatsConnection;
const handlerOf = (name: string) => (ctx: { request: { args?: unknown } }) => {
  if (name === "native-controls") return page;
  if (name !== "native-action") throw new Error("not served in this suite");
  acted.push((ctx.request.args as { action: string }).action);
  return { runtime: { id: RID, startedAt: 1 }, key: "k".repeat(16), state: { status: "applied" } };
};
const serving = servePrincipalRoute(broker, "fixture", principal, { endpoint: AGENT_ENDPOINT, cluster: AGENT_CLUSTER,
  handlers: AGENT_CLUSTER.commands.map(({ name }) => ({ command: name, contract: AGENT_CONTRACTS[name]!, handler: handlerOf(name) })),
});
await serving.ready;
type Pins = { input: string; output: string };
async function call(command: string, pins: Pins, args: Record<string, unknown>): Promise<EndpointReply> {
  const request = buildPrincipalRequest("fixture", { principal, authority: "owner" }, {
    endpoint: AGENT_ENDPOINT, command, contract: AGENT_CONTRACTS[command]!, caller, name: "Web", args,
  }, { deadlineMs: 2000 });
  const body = JSON.parse(new TextDecoder().decode(request.body));
  body.op.inputDigest = pins.input;
  body.op.outputDigest = pins.output;
  return new Promise(resolve => {
    answer = resolve;
    receive(null, { subject: request.subject, data: new TextEncoder().encode(JSON.stringify(body)) });
  });
}
const pinsOf = (command: string): Pins => ({ input: AGENT_CONTRACTS[command]!.input.closureDigest, output: AGENT_CONTRACTS[command]!.output.closureDigest });
const offersOf = (reply: EndpointReply) => reply.ok ? (reply.data as typeof page).items[0]!.actions.map(o => o.action).join() : "refused";
const newRead = await call("native-controls", pinsOf("native-controls"), { runtimeId: RID, kind: "sessions" });
const oldRead = await call("native-controls", { ...pinsOf("native-controls"), output: digest(r13.AGENT_NATIVE_CONTROLS_OUTPUT_SCHEMA) }, { runtimeId: RID, kind: "sessions" });
check("a revision 14 pin sees the offer and a revision 13 pin sees the same row without it",
  offersOf(newRead) === "session-rename,session-resume" && offersOf(oldRead) === "session-rename", [offersOf(newRead), offersOf(oldRead)]);
const oldAct = { ...pinsOf("native-action"), input: digest(r13.AGENT_NATIVE_ACTION_INPUT_SCHEMA) };
const oldResume = await call("native-action", oldAct, action("session-resume"));
check("a revision 13 pin naming session-resume is refused bad-request before the handler",
  !oldResume.ok && oldResume.error.code === "bad-request" && acted.length === 0, [oldResume, acted]);
const oldRename = await call("native-action", oldAct, action("session-rename", { title: "New" }));
const newResume = await call("native-action", pinsOf("native-action"), action("session-resume"));
check("a revision 13 pin naming another action and a revision 14 pin naming session-resume reach the handler",
  oldRename.ok && newResume.ok && acted.join() === "session-rename,session-resume", acted);
await serving.stop();
finish();
