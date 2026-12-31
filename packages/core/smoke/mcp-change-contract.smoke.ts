/**
 * The MCP change contract, revision 17 (SPEC 13.22), and the sealed refusal of `mcp-change`, with no
 * broker. Every case runs with its control in the same run. Secret-shaped values are canaries, and no
 * refusal may carry one.
 *
 * Run: pnpm smoke:mcp-change-contract
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { AGENT_CLUSTER, AGENT_CONTRACTS, AGENT_MCP_CHANGE_DETAIL, AGENT_MCP_CHANGE_REASONS, mcpDefinitionDefect } from "../src/agent-endpoint.js";
import { jsonRepeatsKey, sealReply, sealedBodyFault, sealedCommand } from "../src/endpoint-sealed.js";

const { check, finish } = createSuite();
const RID = "r".repeat(36);
const RT = { id: RID, startedAt: 1 };
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const defn = (over: Record<string, unknown> = {}) => ({
  name: "docs", server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } }, ...over,
});
const leaks = (v: unknown) => JSON.stringify(v ?? null).includes(CANARY);

// ── contract ──
console.log("\ncontract");
{
  const names = AGENT_CLUSTER.commands.map((c) => c.name);
  check("the cluster is revision 18 and ends with the three MCP commands", AGENT_CLUSTER.revision === 18 && names.slice(-3).join() === "mcp-templates,mcp-change,mcp-change-state", names);
  check("the three MCP commands admit owner authority only", AGENT_CLUSTER.commands.filter((c) => c.name.startsWith("mcp-")).every((c) => c.authorities?.join() === "owner"));
  const inOk = (v: unknown) => AGENT_CONTRACTS["mcp-change"].input.validate(v);
  const base = { runtimeId: RID, key: key(1), templates: "t".repeat(16), op: "create", persistence: "session" };
  check("a create with a header value validates; an extra field anywhere is refused",
    inOk({ ...base, definition: defn() }) && !inOk({ ...base, definition: defn(), extra: 1 })
    && !inOk({ ...base, definition: { ...defn(), server: { ...defn().server, extra: 1 } } }));
  check("a value with CR or LF is refused by the schema; the same value without it validates",
    !inOk({ ...base, definition: defn({ server: { transport: "http", url: "https://a.test", headers: { X: { value: `a\r\n${CANARY}` } } } }) })
    && inOk({ ...base, definition: defn({ server: { transport: "http", url: "https://a.test", headers: { X: { value: `a ${CANARY}` } } } }) }));
  check("a ref names a variable; a ref with a space is refused",
    inOk({ ...base, definition: defn({ server: { transport: "stdio", command: "srv", env: { TOKEN: { ref: "MY_TOKEN" } } } }) })
    && !inOk({ ...base, definition: defn({ server: { transport: "stdio", command: "srv", env: { TOKEN: { ref: "MY TOKEN" } } } }) }));
  const urlDefect = (url: string) => mcpDefinitionDefect({ name: "docs", server: { transport: "http", url } });
  check("a URL with user info is a definition defect; an @ in a path or query without user info is accepted by schema and rules",
    urlDefect("https://u:p@a.test/x") !== undefined
    && inOk({ ...base, definition: defn({ server: { transport: "http", url: "https://a.test/u@b?q=a@b" } }) }) && urlDefect("https://a.test/u@b?q=a@b") === undefined);
  check("an http URL is refused unless it names this computer; https anywhere and http to loopback are accepted",
    urlDefect("http://mcp.example.test/x") === "an http URL must name this computer; use https"
    && urlDefect("http://127.0.0.1:8080/x") === undefined && urlDefect("http://localhost:8080") === undefined && urlDefect("http://[::1]:8080") === undefined
    && urlDefect("https://mcp.example.test/x") === undefined);
  check("a blank command is a defect; a real one is not",
    mcpDefinitionDefect({ name: "fs", server: { transport: "stdio", command: "   " } }) === "the command is blank"
    && mcpDefinitionDefect({ name: "fs", server: { transport: "stdio", command: "srv" } }) === undefined);
  const header = (v: string) => mcpDefinitionDefect({ name: "docs", server: { transport: "http", url: "https://a.test", headers: { X: { value: v } } } });
  check("a header value HTTP cannot carry (a non-Latin-1 character, a control character) is a defect; a tab and Latin-1 are not",
    header("caf\u00e9 \u2603") !== undefined && header("a\u0001b") !== undefined && header("a\tb caf\u00e9") === undefined);
  check("names follow one rule: a letter or digit first, then _ and -; a leading _ or - is refused",
    inOk({ ...base, definition: defn({ name: "a_b-c" }) }) && !inOk({ ...base, definition: defn({ name: "_ab" }) }) && !inOk({ ...base, definition: defn({ name: "-ab" }) }));
  const tpl = (ref: unknown) => AGENT_CONTRACTS["mcp-templates"].output.validate({ runtime: RT, revision: "r".repeat(16), consent: "allowed",
    templates: [{ transport: "http", persistence: [{ value: "saved", effect: "next-start" }], fields: { cwd: false, env: false, headers: true, ref }, availability: "enabled" }], changes: [] });
  check("fields.ref is a list of persistence values: [], [saved] and [session, saved] validate; a boolean and an unknown value do not",
    tpl([]) && tpl(["saved"]) && tpl(["session", "saved"]) && !tpl(true) && !tpl(["forever"]) && !tpl(["saved", "saved"]));
  const consentTpl = (o: Record<string, unknown>) => AGENT_CONTRACTS["mcp-templates"].output.validate({ runtime: RT, revision: "r".repeat(16), templates: [], changes: [], ...o });
  check("mcp-templates says consent allowed or off; the account field and its values are gone (control: consent off validates)",
    consentTpl({ consent: "allowed" }) && consentTpl({ consent: "off" }) && !consentTpl({ consent: "single-owner" }) && !consentTpl({ hostAccount: "single-owner" })
    && AGENT_MCP_CHANGE_REASONS.includes("consent") && !(AGENT_MCP_CHANGE_REASONS as readonly string[]).includes("shared-account"));
  check("the refusal reason full is in the closed list and validates in a refused state; an unlisted reason does not",
    AGENT_MCP_CHANGE_REASONS.includes("full")
    && AGENT_CONTRACTS["mcp-change"].output.validate({ runtime: RT, key: key(1), state: { status: "refused", reason: "full", executed: false } })
    && !AGENT_CONTRACTS["mcp-change"].output.validate({ runtime: RT, key: key(1), state: { status: "refused", reason: "overflow", executed: false } }));
  check("evidence may carry the native connection; another value is refused",
    AGENT_CONTRACTS["mcp-change"].output.validate({ runtime: RT, key: key(1), state: { status: "applied" }, evidence: { durable: "not-applicable", live: "proved", connection: "needs-auth" } })
    && !AGENT_CONTRACTS["mcp-change"].output.validate({ runtime: RT, key: key(1), state: { status: "applied" }, evidence: { durable: "not-applicable", live: "proved", connection: "maybe" } }));
  const outOk = (v: unknown) => AGENT_CONTRACTS["mcp-change"].output.validate(v);
  check("no output field can carry a definition: an echoed URL is refused, the closed reply validates",
    outOk({ runtime: RT, key: key(1), state: { status: "unknown", final: true }, evidence: { durable: "not-applicable", live: "proved" } })
    && !outOk({ runtime: RT, key: key(1), state: { status: "applied" }, url: "https://a.test" }));
}

// ── sealed refusals ──
console.log("\nsealed refusals");
{
  const seal = sealedCommand("agent", "mcp-change")!;
  check("only mcp-change is sealed", seal !== undefined && sealedCommand("agent", "native-action") === undefined && sealedCommand("agent", "mcp-templates") === undefined);
  const body = (s: string) => new TextEncoder().encode(s);
  check("a body over 24 KiB is refused before parsing; one under passes", sealedBodyFault(seal, new Uint8Array(24 * 1024 + 1)) === "envelope" && sealedBodyFault(seal, body("{}")) === undefined);
  check("malformed UTF-8 is refused; well-formed passes", sealedBodyFault(seal, Uint8Array.of(0x7b, 0xff, 0x7d)) === "envelope" && sealedBodyFault(seal, body('{"a":"é"}')) === undefined);
  check("a repeated key is refused, also behind an escape; distinct keys and repeats in sibling objects pass",
    jsonRepeatsKey('{"a":1,"a":2}') && jsonRepeatsKey('{"a":1,"\\u0061":2}') && jsonRepeatsKey('{"x":{"b":1,"b":2}}')
    && !jsonRepeatsKey('{"a":1,"b":2}') && !jsonRepeatsKey('[{"a":1},{"a":2}]') && !jsonRepeatsKey('{"a":"\\"a\\":"}'));
  const sealed = sealReply(seal, { v: 1, id: "x", ok: false, error: { code: "bad-request", message: `args do not validate: /definition/server/headers/${CANARY}`, outcome: "not-executed" } });
  check("a schema refusal is replaced by the fixed one, and the canary is gone",
    !leaks(sealed) && sealed.error?.message === "refused (schema)" && sealed.error.details?.[0]?.kind === AGENT_MCP_CHANGE_DETAIL && sealed.error.outcome === "not-executed", sealed);
  const internal = sealReply(seal, { v: 1, id: "x", ok: false, error: { code: "internal", message: `boom ${CANARY}` } });
  check("an internal error is replaced too; a success passes through unchanged",
    !leaks(internal) && internal.error?.details?.[0]?.reason === "internal" && sealReply(seal, { v: 1, id: "x", ok: true, data: { a: 1 } }).ok);
}

finish();
