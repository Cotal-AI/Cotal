/** `cotal_connect` suggests spawn and run only for a host that opted in, only when `capabilities` is
 *  left out, and never on a resume handle. The tool and field text are the approved wording. */
import assert from "node:assert/strict";
import { ApprovalRequired, type GatewayHost, type GatewayOptions } from "../src/gateway.js";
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
// An empty list on its own selects nothing and is refused before `open` (see selectionOf), so it is
// paired with a channel here to reach the host.
const empty = await call(stock, { channels: [{ channel: "team", access: "read" }], capabilities: [] });
check("an explicit empty capabilities list suggests nothing", empty.suggest === false);
const named = await call(stock, { capabilities: ["spawn"] });
check("named capabilities suggest nothing and stay the selection", named.suggest === false && JSON.stringify(named.selection).includes('"spawn"'));
const bare = await call(stock, {});
check("a suggestion is never part of the selection", bare.selection === undefined);
check("a resume handle never suggests", (await call(stock, { approval_id: ID })).suggest === false);
check("a gateway that was not opted in suggests nothing by default", (await call({ selection: true }, {})).suggest === false);
check("a gateway with suggest but no selection suggests nothing", (await call({ suggest: true }, {})).suggest === false);

const description = (options: GatewayOptions) => connectOf(options).description;
check("the tool text carries the approved sentence right after the one-request sentence",
  description(stock).includes(`${AFTER} ${TOOL} `));
check("the field text keeps the old sentence word for word and appends the approved one",
  fieldOf(stock) === FIELD_OLD + FIELD_NEW);
check("without the opt-in neither text changes",
  !description({ selection: true }).includes("already ticked") && fieldOf({ selection: true }) === FIELD_OLD);
console.log(`gateway-suggest: ${count} checks passed`);
