/**
 * THE CODEX CONNECTOR RENDERS THE TOOL SURFACE ITSELF, SO IT CAN DRIFT BY ITSELF.
 *
 * `startCotalMcp` builds its own `McpServer` and registers the shared specs with its own copy of
 * the registration loop — it does not go through connector-core's renderer. That is a deliberate
 * split (Codex needs a bearer-guarded HTTP endpoint and its own `cotal_inbox` override), and it is
 * exactly why the closure has to be graded here too: a suite that proved the shared renderer closes
 * would say nothing about this one, while reading as if the surface were covered.
 *
 * WHAT THIS FILE ASSERTS, against the real endpoint over real HTTP with the real bearer token:
 *   1. tools with arguments are served                            <- the control
 *   2. every one of them advertises `additionalProperties: false`
 *   3. a call carrying identity-shaped extras is REFUSED TO THE CALLER, naming the keys
 *   4. ...and the tool's `run` never executes
 *
 * Run: pnpm smoke:codex-tool-closed
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { configFromEnv, cotalToolSpecs, type MeshAgent } from "@cotal-ai/connector-core";
import { startCotalMcp } from "../src/mcp.js";

// WHATEVER RUNS THIS SUITE MAY BE A MANAGED AGENT SESSION, and `configFromEnv` below reads the
// AMBIENT environment, so that session's live identity becomes an input this suite never chose.
// The whole COTAL_ prefix goes here, at module scope, before the first read: a scrub of one
// variable leaves the twelve beside it, and a scrub inside a function is a promise that the
// function runs first. Graded by `pnpm smoke:suite-ambient-env-self`.
const inheritedBroker = process.env.COTAL_SERVERS !== undefined;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

process.env.COTAL_SPACE ||= "toolclosed";
process.env.COTAL_NAME ||= "codex-1";
// After that scrub this `||=` always takes the default, so the line below discloses the value the
// suite RESOLVED plus whether an ambient one was discarded on the way in. The second half is only
// knowable BEFORE the scrub, which is why it is captured above. Measured, and true today: this
// suite opens no TCP connection to the value at all (verified against a listener that counted
// zero accepts), so the line discloses a CONFIG input, not traffic. If that ever stops being
// true, this line is already where a reader would look.
process.env.COTAL_SERVERS ||= "nats://127.0.0.1:4222";
console.log(`• broker: ${process.env.COTAL_SERVERS} (suite default; an inherited COTAL_SERVERS was ${inheritedBroker ? "DISCARDED by the ambient scrub" : "absent"})`);

let failures = 0;
const check = (label: string, ok: boolean, extra?: unknown): void => {
  if (ok) { console.log(`  ok    ${label}`); return; }
  failures++;
  console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
};

const config = configFromEnv();
const reached: string[] = [];
const agent = new Proxy({} as MeshAgent, {
  get(_t, prop) {
    return () => { reached.push(String(prop)); };
  },
});

const TOOL = "cotal_status"; // optional args only: the extras are the ONLY reason a call can fail
const spec = cotalToolSpecs(config, "codex").find((s) => s.name === TOOL);
if (!spec?.schema) throw new Error(`${TOOL} is no longer a schema-bearing tool — repoint this suite`);

const IDENTITY_EXTRA = { owner: "u_attacker", actor: "someone-else" };
/** The refusal in the words the agent reads. The sentence ends the text, so a serialized list of issues that holds it doesn't match. */
const NAMES_THE_KEYS = `: Unrecognized keys: ${Object.keys(IDENTITY_EXTRA).map((k) => `"${k}"`).join(", ")}`;
const textOf = (r: Record<string, unknown>) => (r.content as { text?: string }[])[0]?.text;
const endpoint = await startCotalMcp(agent, config, () => { /* quiet */ }, () => "bound-thread");
const client = new Client({ name: "codex-tool-closed", version: "0.0.0" });

try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } },
  }));

  const listed = await client.listTools();
  const callsAfterList = reached.length;
  const overview = listed.tools.find((t) => t.name === "cotal_overview");
  check("Codex offers the read-only overview with its display-name filter", !!overview?.inputSchema.properties?.agent &&
    overview.annotations?.readOnlyHint === true && overview.annotations.destructiveHint === false && overview.annotations.openWorldHint === false,
    overview);
  const withArgs = listed.tools.filter((t) => Object.keys(t.inputSchema?.properties ?? {}).length > 0);
  const zeroArg = listed.tools.filter((t) => Object.keys(t.inputSchema?.properties ?? {}).length === 0);
  // Both subsets, both required non-empty. Grading only `withArgs` is what let the zero-argument
  // tools ship OPEN: this connector registered them with no `inputSchema` at all, so the host had
  // nothing to check and forwarded `{owner, actor}` to be dropped, with every cell here still green.
  check("tools with arguments AND zero-argument tools are both served, so neither closure case is ungraded",
    withArgs.length > 0 && zeroArg.length > 0, { tools: listed.tools.length, withArgs: withArgs.length, zeroArg: zeroArg.map((t) => t.name) });
  const open = listed.tools.filter((t) => (t.inputSchema as { additionalProperties?: unknown } | undefined)?.additionalProperties !== false);
  check(`EVERY Codex-served tool advertises additionalProperties:false (${listed.tools.length}, ${zeroArg.length} of them zero-argument)`,
    open.length === 0, { open: open.map((t) => t.name) });

  const refusedArgs = { status: "working", ...IDENTITY_EXTRA };
  let refusal: string | undefined;
  let succeeded = false;
  try {
    const r = await client.callTool({ name: TOOL, arguments: refusedArgs, _meta: { threadId: "bound-thread" } });
    succeeded = !r.isError;
    if (r.isError) refusal = textOf(r);
  } catch (e) {
    refusal = (e as Error).message;
  }
  check("a call carrying identity-shaped extras is REFUSED TO THE CALLER, naming the keys",
    !succeeded && !!refusal?.endsWith(NAMES_THE_KEYS),
    { refusal, succeeded });
  check("...and the refusal precedes the effect: the tool never reached the mesh agent",
    reached.length === callsAfterList, { callsAfterList, reached });

  // cotal_inbox is this connector's one override: it passes the arguments on and supplies `scope` itself.
  // Registered without an `inputSchema` that substitution silently ate whatever the caller sent, on
  // that tool alone — the seam open at exactly the point nobody looks.
  let inboxRefusal: string | undefined;
  let inboxSucceeded = false;
  try {
    const r = await client.callTool({ name: "cotal_inbox", arguments: { ...IDENTITY_EXTRA }, _meta: { threadId: "bound-thread" } });
    inboxSucceeded = !r.isError;
    if (r.isError) inboxRefusal = JSON.stringify(r.content);
  } catch (e) {
    inboxRefusal = (e as Error).message;
  }
  check("cotal_inbox, whose arguments this connector SUBSTITUTES, refuses the caller's extras rather than discarding them",
    !inboxSucceeded && !!inboxRefusal && Object.keys(IDENTITY_EXTRA).every((k) => inboxRefusal!.includes(k)) && reached.length === callsAfterList,
    { inboxRefusal, inboxSucceeded, callsAfterList, reached });

  // The scope this connector adds must not cost the caller an argument: the shared tool refuses these two together in its own words.
  const both = await client.callTool({ name: "cotal_inbox", arguments: { peek: true, discard: "history" }, _meta: { threadId: "bound-thread" } });
  check("cotal_inbox passes every argument it was given on to the shared tool", both.isError === true && JSON.stringify(both.content).includes("peek or discard, not both") && reached.length === callsAfterList, { both, callsAfterList, reached });

  // POSITIVE CONTROL. `reached` is the witness for all three assertions above, and a witness that
  // cannot fire is indistinguishable from a refusal that works.
  const callsBeforeControl = reached.length;
  await client.callTool({ name: TOOL, arguments: { status: "working" }, _meta: { threadId: "bound-thread" } }).catch(() => { /* the stub agent is inert */ });
  check("CONTROL: a well-formed call DOES reach the agent — the witness can fire",
    reached.length > callsBeforeControl, { callsBeforeControl, reached });
} finally {
  await client.close().catch(() => { /* already down */ });
  await endpoint.close();
}

console.log(`\n${failures === 0 ? "CODEX-TOOL-CLOSED SMOKE OK ✅" : "CODEX-TOOL-CLOSED SMOKE FAILED"}  (${failures} failed)`);
process.exit(failures === 0 ? 0 : 1);
