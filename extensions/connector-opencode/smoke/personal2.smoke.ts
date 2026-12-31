/** A personal OpenCode chat binds to the session OpenCode names to the tool's executor, never to a
 *  tool argument; each session is its own conversation; and nothing a peer wrote reaches a session. */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONVERSATION_BASELINE } from "@cotal-ai/core";
import { ApprovalRequired } from "@cotal-ai/connector-core";
import { setupCotal } from "../src/plugin2.js";
import { approvalNotice, createOpenCodePersonalHost, NOTICE, openCodeSessionOf, personalModeOn, setupPersonal, wakeNotice } from "../src/personal2.js";
import { configEntry, entryPresent } from "../src/setup.js";
import type { OpenCode2Context, OpenCode2SessionCalls, OpenCode2ToolEditor } from "../src/opencode2-types.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

let pass = 0;
function check(name: string, ok: unknown): void { assert.ok(ok, name); pass++; console.log(`ok ${name}`); }

const A = "ses_personal_a";
const B = "ses_personal_b";
const ID = "b".repeat(26);
const pending = { ok: false, pending: true, requestId: "request-approval-012345678901234567", proposed: null,
  approval: { id: ID, url: `https://authority.example/approve/${ID}`, expiresAt: "2099-01-01T00:00:00.000Z" } };

const root = mkdtempSync(join(tmpdir(), "cotal-opencode-personal-"));
const cli = join(root, "identity-fixture.cjs");
const log = join(root, "calls.jsonl");
writeFileSync(cli, `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify(${JSON.stringify(pending)}));
process.exitCode = 1;
`);
const calls = (): string[][] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : [];

const prompted: Array<{ sessionID: string; text: string; delivery?: string }> = [];
const sessions: OpenCode2SessionCalls = {
  async get({ sessionID }) { return sessionID === A || sessionID === B ? { id: sessionID, location: { directory: root } } : { id: undefined }; },
  async prompt(input) { prompted.push(input); return {}; },
  async context() { return []; },
};

try {
  check("only an explicit personal option turns the mode on",
    personalModeOn({ personal: true }) && !personalModeOn({ personal: "true" }) && !personalModeOn(undefined) && !personalModeOn({}));
  for (const meta of [undefined, {}, { sessionID: 42 }, { sessionID: "../x" }, { sessionID: "" }])
    assert.throws(() => openCodeSessionOf(meta), /no OpenCode session identity/);
  check("a call without OpenCode's session names no account", true);

  const host = createOpenCodePersonalHost({ session: sessions, cotal: () => [process.execPath, cli], env: {} });
  check("the session OpenCode names is the account", host.account(undefined, { sessionID: A }) === A);
  check("one server serves every session, each as its own account", host.account(undefined, { sessionID: B }) === B);
  await assert.rejects(host.open("ses_unknown", "oc_chat"), /no record of this session/);
  check("connect refuses a session OpenCode has no record of, before any identity request", calls().length === 0);
  await assert.rejects(host.open(A, "oc_chat"), ApprovalRequired);
  const provision = calls().find((c) => c[1] === "provision");
  check("connect asks for an approved identity bound to the exact session",
    !!provision && provision.includes("--require-approval") && provision[provision.indexOf("--session") + 1] === A);
  check("an unknown connection is no connection", await host.find(A, "missing") === undefined && !(await host.close(B, "missing")));
  await host.closeAll();

  const added: Array<Parameters<OpenCode2ToolEditor["add"]>[0]> = [];
  const ctx = {
    session: { ...sessions, async hook() {} },
    tool: { async hook() {}, async transform(fn: (ed: OpenCode2ToolEditor) => void) { fn({ add: (d) => added.push(d), list: () => added.map((t) => ({ id: t.name })) }); } },
    event: { subscribe: async function* () {} },
  } as unknown as Parameters<typeof setupPersonal>[0];
  const stop = await setupPersonal(ctx, { env: {}, cotal: () => [process.execPath, cli] });
  const connect = added.find((t) => t.name === "cotal_connect");
  check("the personal tools are registered in process", !!connect && added.some((t) => t.name === "cotal_inbox") && added.some((t) => t.name === "cotal_disconnect"));
  check("the file tools are registered with them", ["cotal_artifact_fetch", "cotal_artifact_send"].every((name) => added.some((t) => t.name === name)));
  // A tool OpenCode's `execute` can reach has its result stored inside `execute`'s payload, under a
  // name the `cotal_*` withholding does not match. `options.codemode: false` keeps it out of that
  // catalog, and the personal gateway serves the same tools as every other path.
  // `every` over an empty array is true, so the count is asserted beside it.
  check("every personal cotal_* tool is withheld from Code Mode",
    added.length > 0 && added.every((t) => t.name.startsWith("cotal_") && t.options?.codemode === false));
  const before = calls().length;
  const bare = await connect!.execute({ name: "oc_chat", sessionID: A });
  check("a model-supplied session argument is refused and reaches no identity operation", bare.content.startsWith("⚠") && calls().length === before);
  const none = await connect!.execute({ name: "oc_chat" }, {});
  check("a call without OpenCode's session context reaches no identity operation", none.content.includes("no OpenCode session identity") && calls().length === before);
  const asked = await connect!.execute({ name: "oc_chat" }, { sessionID: B });
  const last = calls().at(-1)!;
  check("a call in a session connects that session only", asked.content.includes(ID) && last[last.indexOf("--session") + 1] === B);
  const provisions = (): string[][] => calls().filter((c) => c[1] === "provision");
  const plain = provisions().at(-1)!;
  check("a plain connect in a personal OpenCode chat asks the authority to suggest spawn and run", plain.includes("--suggest") && !plain.includes("--selection"));
  await connect!.execute({ name: "oc_chat", capabilities: [] }, { sessionID: B });
  const baseline = provisions().at(-1)!;
  check("an empty capabilities list alone asks for neither: the baseline request and no suggestion",
    !baseline.includes("--suggest") && baseline[baseline.indexOf("--selection") + 1] === JSON.stringify(CONVERSATION_BASELINE));
  await stop();

  const wake = wakeNotice("conn-1");
  check("the wake notice is labelled, names the connection and points at cotal_inbox", wake.startsWith(NOTICE) && wake.includes("conn-1") && wake.includes("cotal_inbox"));
  check("decision notices are labelled and carry no authority text",
    (["approved", "denied", "expired", "refused"] as const).every((status) => approvalNotice({ name: "n", status, id: ID }).startsWith(NOTICE)));

  const entry = JSON.parse(configEntry("/abs/opencode-plugin")) as { package?: unknown; options?: { personal?: unknown } };
  check("setup's config entry names the folder and turns on only the personal option",
    entry.package === "/abs/opencode-plugin" && entry.options?.personal === true && personalModeOn(entry.options));

  const dir = "/home/you/.cotal/opencode-plugin";
  check("status finds the entry in a config with comments",
    entryPresent(`{\n  // mine\n  "plugins": [\n    { "package": "${dir}", "options": { "personal": true } }\n  ]\n}\n`, dir));
  check("status reports the entry missing when the folder or the option is absent",
    !entryPresent(`{ "plugins": [] }`, dir) && !entryPresent(`{ "plugins": [{ "package": "${dir}" }] }`, dir));

  const inert = await setupCotal({ session: { async hook() {} }, tool: { async hook() {}, async transform() {} }, event: { subscribe: async function* () {} } } as unknown as OpenCode2Context);
  check("a plain OpenCode without the personal option stays inert", inert === undefined);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`personal2: ${pass} checks passed`);
