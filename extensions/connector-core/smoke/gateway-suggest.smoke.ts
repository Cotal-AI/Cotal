/** `cotal_connect` suggests spawn and run only for a host that opted in, only when `capabilities` is
 *  left out, and an explicit empty list alone is the baseline request. The tool and field text are the approved wording. */
import assert from "node:assert/strict";
import { CONVERSATION_BASELINE } from "@cotal-ai/core";
import { alreadyConnected, ApprovalRequired, type GatewayConnection, type GatewayHost, type GatewayOptions } from "../src/gateway.js";
import { inProcessGatewayTools } from "../src/gateway-inproc.js";

const ID = "a".repeat(26);
const PENDING = { requestId: "fixture-request", proposed: null, approval: { id: ID, url: "https://fixture.example/approve/a", expiresAt: "2099-01-01T00:00:00.000Z" } };
const opened: Array<{ selection: unknown; approvalId: string | undefined; suggest: boolean | undefined }> = [];
const host: GatewayHost = {
  account: () => "acct",
  async open(_account, _name, _context, selection, approvalId, _space, suggest) {
    opened.push({ selection, approvalId, suggest });
    throw new ApprovalRequired(PENDING);
  },
  async find() { return undefined; },
  async close() { return false; },
};
const connectOf = (options: GatewayOptions) => inProcessGatewayTools(host, "fixture", options).find((t) => t.name === "cotal_connect")!;
const call = async (options: GatewayOptions, args: Record<string, unknown>) => {
  opened.length = 0;
  await connectOf(options).call({ name: "probe", ...args }, {});
  assert.equal(opened.length, 1);
  return opened[0]!;
};
const stock: GatewayOptions = { selection: true, suggest: true, space: true, approvalResume: true };

const AFTER = "On a signed-in mesh, the person then approves one request instead of a second one later.";
const TOOL = "On a signed-in mesh, if you leave capabilities out of a new request, the person sees spawn and run already ticked " +
  "(only the ones they can grant) and can untick either before approving. Pass an empty capabilities list to ask for neither.";
const FIELD_OLD = "spawn: start and stop agents through a manager. run: start and manage workflow runs. artifacts: put, fetch and list artifacts on the channels you may read.";
const FIELD_NEW = " Leave it out to have spawn and run ticked when the person reviews a new request, or pass an empty list for neither.";
const fieldOf = (options: GatewayOptions): string => {
  const shape = connectOf(options).input.shape as Record<string, { description?: string }>;
  return shape.capabilities!.description!;
};

let count = 0;
const check = (name: string, ok: unknown) => { assert.ok(ok, name); count++; console.log(`  ✓ ${name}`); };

check("a stock host that leaves capabilities out asks to suggest", (await call(stock, {})).suggest === true);
check("channels or a role alone still leave capabilities out", (await call(stock, { role: "worker" })).suggest === true);
const empty = await call(stock, { channels: [{ channel: "team", access: "read" }], capabilities: [] });
check("an explicit empty capabilities list beside a channel suggests nothing", empty.suggest === false);
const named = await call(stock, { capabilities: ["spawn"] });
check("named capabilities suggest nothing and stay the selection", named.suggest === false && JSON.stringify(named.selection).includes('"spawn"'));
const bare = await call(stock, {});
check("a suggestion is never part of the selection", bare.selection === undefined);
check("a resume handle carries the call's own suggestion for the host to compare", (await call(stock, { approval_id: ID })).suggest === true);
check("a gateway that was not opted in suggests nothing by default", (await call({ selection: true }, {})).suggest === false);
check("a gateway with suggest but no selection suggests nothing", (await call({ suggest: true }, {})).suggest === false);

const baselineOf = (value: unknown) => JSON.stringify(value) === JSON.stringify(CONVERSATION_BASELINE);
const alone = await call(stock, { capabilities: [] });
check("on an opted-in host an empty capabilities list alone is the baseline request with no suggestion", baselineOf(alone.selection) && alone.suggest === false);
const refused = async (options: GatewayOptions, args: Record<string, unknown>, savedApproval?: () => Promise<string | undefined>) => {
  opened.length = 0;
  const tool = inProcessGatewayTools(savedApproval ? { ...host, savedApproval } : host, "fixture", options).find((t) => t.name === "cotal_connect")!;
  const result = await tool.call({ name: "probe", ...args }, {});
  return { opened: opened.length, text: JSON.stringify(result) };
};
const bareEmpty = await refused({ selection: true }, { capabilities: [] });
check("a host that did not opt in still refuses an empty capabilities list alone", bareEmpty.opened === 0 && bareEmpty.text.includes("it selects nothing"));
const saved = await refused({ ...stock }, { capabilities: [] }, async () => "Saved approval: name probe.");
check("a saved approval is not resumed by an empty capabilities list", saved.opened === 0 && saved.text.includes("an explicit empty selection selects no permissions"));
const unreadable = await refused({ ...stock }, { capabilities: [] }, async () => { throw new Error("unreadable"); });
check("a saved approval that cannot be read keeps the refusal", unreadable.opened === 0);
const withRole = await refused({ ...stock }, { capabilities: [], role: "worker" });
check("an empty capabilities list with a role is not the baseline request", withRole.opened === 1);

const description = (options: GatewayOptions) => connectOf(options).description;
check("the tool text carries the approved sentence right after the one-request sentence",
  description(stock).includes(`${AFTER} ${TOOL} `));
check("the field text keeps the old sentence word for word and appends the approved one",
  fieldOf(stock) === FIELD_OLD + FIELD_NEW);
check("without the opt-in neither text changes",
  !description({ selection: true }).includes("already ticked") && fieldOf({ selection: true }) === FIELD_OLD);

// An agent that is not told the price disconnects as a clean-up step, and the person has to approve it again.
const leave = (savedApproval?: GatewayHost["savedApproval"]) => inProcessGatewayTools(savedApproval ? { ...host, savedApproval } : host, "fixture", stock)
  .find((t) => t.name === "cotal_disconnect")!.description;
const native = leave(async () => undefined);
check("a native disconnect says that the next connect needs the person's approval again", native.includes("its next cotal_connect there needs their approval again"));
check("a native disconnect says that a restart keeps the approval and names the tool for a hung connection",
  native.includes("Do not call it before a restart or as a clean-up step") && native.includes("keeps its approval") && native.includes("call cotal_reconnect instead"));
check("a gateway without saved approvals promises and threatens none", !leave().includes("approval"));
const second = alreadyConnected("this conversation", { id: "held", agent: { displayName: "probe" }, config: { space: "demo" } } as unknown as GatewayConnection).message;
check("a second connect names the connection to use and what a disconnect gives up",
  second.includes("with connection_id held. Use that connection_id.") && second.includes("that gives up any approval the person gave for it"));
console.log(`gateway-suggest: ${count} checks passed`);
