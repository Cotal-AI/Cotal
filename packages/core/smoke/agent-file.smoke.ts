/** Round-trip + safety proof for the yaml-backed agent-file parser (launchOptions map support). */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertValidKind, composeWirePersona, loadAgentFile, parseAgentFileSource, saveAgentFile, takesStarterFiles, withCapabilities, type AgentDef } from "../src/agent-file.js";
import { heldFileCapability } from "../src/endpoint-grants.js";
import { CotalEndpoint } from "../src/endpoint.js";
import { lowerPersonaEndpoints, parsePersonaEndpoints } from "../src/persona-endpoints.js";
import type { EndpointKind } from "../src/types.js";

// Every cell runs and the suite reports at the end. Throwing on the first failure stopped the run
// before the summary line, which reads as "stopped early" rather than "this cell is red" — the
// mutation proof cannot tell a named failure from a crash, and the cells after the first are never
// exercised at all, so one mutation could only ever be graded against one assertion.
let pass = 0;
let fail = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) {
    fail++;
    console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
    return;
  }
  pass++;
  console.log(`  ✓ ${name}`);
};
const dir = mkdtempSync(join(tmpdir(), "agentfile-yaml-"));

// 1) Full round-trip incl. a nested launchOptions map and tricky scalar values.
const def: AgentDef = {
  name: "builder",
  role: "builder",
  agent: "jcode",                                          // #869: the harness pin round-trips like model/variant
  description: "handles: config, deploy # careful",      // colon + hash — the old parser would misread
  tags: ["edit", "test"],
  subscribe: ["general", "ops"],
  allowSubscribe: ["general", "ops"],
  allowPublish: ["ops"],
  model: "opus",
  variant: "high",
  launchOptions: { temperature: "0.2", reasoning: "high", verbose: true, retries: 3 },
  capabilities: ["spawn"],
  meta: { theme: "dark" },
  persona: "You build things.",
};
const p = join(dir, "builder.md");
saveAgentFile(p, def);
const back = loadAgentFile(p);
ok("round-trips name/role/model/variant", back.name === "builder" && back.role === "builder" && back.model === "opus" && back.variant === "high");
ok("round-trips the agent harness pin (#869)", back.agent === "jcode", back.agent);
ok("round-trips tricky description with : and #", back.description === "handles: config, deploy # careful", back.description);
ok("round-trips list fields", JSON.stringify(back.subscribe) === JSON.stringify(["general", "ops"]) && JSON.stringify(back.allowPublish) === JSON.stringify(["ops"]));
ok("round-trips launchOptions map (typed values preserved)", JSON.stringify(back.launchOptions) === JSON.stringify({ temperature: "0.2", reasoning: "high", verbose: true, retries: 3 }), back.launchOptions);
ok("round-trips meta + persona + capabilities", back.meta?.theme === "dark" && back.persona === "You build things." && JSON.stringify(back.capabilities) === JSON.stringify(["spawn"]));

// 2) Block-style lists + nested launchOptions parse (impossible for the old subset parser).
writeFileSync(join(dir, "blk.md"), [
  "---",
  "name: blocky",
  "subscribe:",
  "  - general",
  "  - team",
  "launchOptions:",
  "  model-args: --fast",
  "  depth: 4",
  "---",
  "body",
].join("\n"));
const blk = loadAgentFile(join(dir, "blk.md"));
ok("block-style list parses", JSON.stringify(blk.subscribe) === JSON.stringify(["general", "team"]), blk.subscribe);
ok("block-style launchOptions map parses", JSON.stringify(blk.launchOptions) === JSON.stringify({ "model-args": "--fast", depth: 4 }), blk.launchOptions);

// 3) The channel-policy fields survive a save unchanged, EMPTY INCLUDED — an empty read set is a
//    declaration ("no channels"), and a writer that drops it turns a persona that declined every
//    channel into one that never named the field. `cotal_persona` redefine is load-then-save, so a
//    dropped field is not cosmetic: it rewrites the stored policy of a live agent.
const reread = (file: string, d: AgentDef): AgentDef => { saveAgentFile(file, d); return loadAgentFile(file); };
for (const [label, value] of [
  ["empty", [] as string[]],
  ["one channel", ["ops"]],
  ["several", ["general", "ops"]],
] as const) {
  const back = reread(join(dir, `policy-${label.replace(/ /g, "-")}.md`), {
    name: "policy", subscribe: [...value], allowSubscribe: [...value], allowPublish: [...value],
  });
  ok(`a ${label} subscribe survives a save`, JSON.stringify(back.subscribe) === JSON.stringify(value), back.subscribe);
  ok(`a ${label} allowSubscribe survives a save`, JSON.stringify(back.allowSubscribe) === JSON.stringify(value), back.allowSubscribe);
  ok(`a ${label} allowPublish survives a save`, JSON.stringify(back.allowPublish) === JSON.stringify(value), back.allowPublish);
}
// An UNSET field stays unset: emitting on "is set" must not invent a field the author never wrote,
// or every persona grows keys and omitted stops being distinguishable from declared-empty.
//
// Only `subscribe` is required. The other two have defaults that are answers rather than guesses:
// allowSubscribe omitted means "exactly what it subscribes to", and allowPublish omitted means deny.
// Neither can silently widen access, so neither needs to be spelled out. The read set had no such
// answer, which is why it is the one field a saver must state.
const bare = reread(join(dir, "policy-unset.md"), { name: "policy", subscribe: [] });
ok("an unset allowSubscribe stays unset", bare.allowSubscribe === undefined, bare.allowSubscribe);
ok("an unset allowPublish stays unset", bare.allowPublish === undefined, bare.allowPublish);

// 4) Saving is idempotent from the second application. The FIRST save of a hand-written file may
//    canonicalize key ORDER (the writer emits a fixed read order), so a mass redefine shows a
//    reorder-only diff once per file; what must never happen is two saves disagreeing, which would
//    make every redefine churn the tree forever and hide real edits in the noise.
const hand = join(dir, "hand-ordered.md");
writeFileSync(hand, [
  "---",
  "name: handy",
  "model: opus",                 // deliberately BEFORE the policy fields, unlike the writer's order
  "subscribe:",
  "  - review.one",
  "allowPublish:",
  "  - review.one",
  "---",
  "body",
].join("\n"));
saveAgentFile(hand, loadAgentFile(hand));
const once = readFileSync(hand, "utf8");
saveAgentFile(hand, loadAgentFile(hand));
const twice = readFileSync(hand, "utf8");
ok("a second save changes nothing (fixpoint in one save)", once === twice, { once, twice });
const handBack = loadAgentFile(hand);
ok("canonicalizing key order preserves every value",
  handBack.model === "opus" && JSON.stringify(handBack.subscribe) === JSON.stringify(["review.one"])
  && JSON.stringify(handBack.allowPublish) === JSON.stringify(["review.one"]), handBack);

// 5) The redefine path itself, not just the writer under it. The mutation table proves the suite
//    depends on saveAgentFile; it cannot show a real caller reaches it. This replays what the
//    manager does on `cotal_persona` against an existing name (load, patch content only, save) and
//    asserts the channel policy comes through untouched — that sequence is the whole reason the
//    dropped field mattered, since it edits prose and must not edit access.
const live = join(dir, "live-agent.md");
writeFileSync(live, [
  "---",
  "name: liveagent",
  "subscribe: []",              // this agent deliberately reads NO channels
  "allowSubscribe: []",
  "allowPublish: []",
  "model: opus",
  "---",
  "The original persona text.",
].join("\n"));
const redefine = (file: string, persona: string, model?: string) => {
  // The manager's sequence, verbatim: load the stored file, patch model only when one was given,
  // overwrite the content, write it back.
  const d0 = loadAgentFile(file);
  if (model !== undefined) d0.model = model;
  d0.persona = persona;
  saveAgentFile(file, d0);
};
redefine(live, "Rewritten persona text.");
const afterRedefine = loadAgentFile(live);
ok("a redefine keeps the declared-empty read set", JSON.stringify(afterRedefine.subscribe) === JSON.stringify([]), afterRedefine.subscribe);
ok("a redefine keeps the declared-empty read ACL", JSON.stringify(afterRedefine.allowSubscribe) === JSON.stringify([]), afterRedefine.allowSubscribe);
ok("a redefine keeps the declared-empty post ACL", JSON.stringify(afterRedefine.allowPublish) === JSON.stringify([]), afterRedefine.allowPublish);
ok("a redefine still rewrites the content it was asked to", afterRedefine.persona === "Rewritten persona text.", afterRedefine.persona);
ok("a redefine without a model keeps the stored one", afterRedefine.model === "opus", afterRedefine.model);

// A non-empty policy must survive the same path: the bug's mirror image is a redefine that widens
// or narrows a real read set, which would be an access change made by a content edit.
const live2 = join(dir, "live-agent-2.md");
writeFileSync(live2, "---\nname: liveagent2\nsubscribe: [ops]\nallowPublish: [ops]\n---\nbefore\n");
redefine(live2, "after", "sonnet");
const after2 = loadAgentFile(live2);
ok("a redefine keeps a non-empty read set exactly", JSON.stringify(after2.subscribe) === JSON.stringify(["ops"]), after2.subscribe);
ok("a redefine keeps a non-empty post ACL exactly", JSON.stringify(after2.allowPublish) === JSON.stringify(["ops"]), after2.allowPublish);
ok("a redefine applies an explicit model override", after2.model === "sonnet", after2.model);

// 6) Fail-loud cases.
const throws = (name: string, body: string) => {
  writeFileSync(join(dir, "bad.md"), body);
  let threw = false;
  try { loadAgentFile(join(dir, "bad.md")); } catch { threw = true; }
  ok(name, threw);
};
throws("launchOptions as scalar throws", "---\nname: x\nlaunchOptions: nope\n---\n");
throws("launchOptions as sequence throws", "---\nname: x\nlaunchOptions:\n  - a\n---\n");
throws("launchOptions with an empty YAML value throws", "---\nname: x\nlaunchOptions:\n---\n");
const emptyOptions = join(dir, "empty-options.md");
writeFileSync(emptyOptions, "---\nname: x\nrole: worker_1-a\nlaunchOptions: {}\n---\n");
const empty = loadAgentFile(emptyOptions);
ok("an empty launchOptions mapping and a valid role are retained", JSON.stringify(empty.launchOptions) === "{}" && empty.role === "worker_1-a");
ok("omitting launchOptions leaves it unset", bare.launchOptions === undefined);
throws("renamed field 'channels' still fails loud", "---\nname: x\nchannels: [general]\n---\n");
throws("malformed YAML fails loud", "---\nname: x\n  bad: : indent\n\t- weird\n---\n");

for (const key of ["name", "role", "description", "model", "variant", "agent", "owner", "kind"]) {
  for (const [value, type] of [["42", "number"], ["false", "boolean"], ["{}", "mapping"], ["[]", "array"], ["null", "null"]]) {
    const file = join(dir, "wrong-type.md");
    writeFileSync(file, `---\n${key === "name" ? "" : "name: typed\n"}${key}: ${value}\n---\n`);
    let error = "";
    try { loadAgentFile(file); } catch (e) { error = (e as Error).message; }
    ok(`${key} refuses YAML ${type} with file and expected type`, error.includes(file) && error.includes(`"${key}" must be a string`) && error.includes(`got ${type}`), error);
  }
}
for (const key of ["subscribe", "allowSubscribe", "allowPublish", "quiet", "muted", "tags", "capabilities"]) {
  for (const [value, type] of [["42", "number"], ["true", "boolean"], ["general", "string"], ["{}", "mapping"], ["null", "null"], ["[42]", "number"], ["[false]", "boolean"], ["[{}]", "mapping"], ["[[]]", "array"], ["[null]", "null"]]) {
    const file = join(dir, "wrong-list.md");
    writeFileSync(file, `---\nname: typed\n${key}: ${value}\n---\n`);
    let error = "";
    try { loadAgentFile(file); } catch (e) { error = (e as Error).message; }
    ok(`${key} refuses ${value} with file and expected type`, error.includes(file) && error.includes(`"${key}"`) && error.includes("array of strings") && error.includes(`got ${type}`), error);
  }
}
writeFileSync(join(dir, "quoted.md"), '---\nname: "42"\nmodel: "false"\nsubscribe: ["true"]\nallowPublish: ["true"]\ntags: ["42", "false"]\n---\n');
const quoted = loadAgentFile(join(dir, "quoted.md"));
ok("quoted scalar-like strings retain their declared types", quoted.name === "42" && quoted.model === "false" && quoted.subscribe?.[0] === "true" && quoted.tags?.join() === "42,false", quoted);

// 6b) #869: a HAND-WRITTEN `agent:` pin parses as a modelled field, not meta. Half this fleet's
//     personas already carry the key; before the fix it swept into the verbatim meta bag and no
//     spawn path ever consulted it. An unset one stays unset (omitted is a real state).
writeFileSync(join(dir, "pinned.md"), "---\nname: pinned\nagent: jcode\nsubscribe: []\n---\nbody\n");
const pinned = loadAgentFile(join(dir, "pinned.md"));
ok("a hand-written agent: parses as the modelled harness pin", pinned.agent === "jcode", pinned.agent);
ok("a modelled agent: no longer lands in meta", pinned.meta?.agent === undefined, pinned.meta);
ok("a persona without agent: has none (omitted is a state)", loadAgentFile(join(dir, "policy-unset.md")).agent === undefined);

// 7) Saving refuses a persona with no declared read set. The channels an agent reads must be said,
//    because the two available defaults are both wrong: inheriting a channel grants one nobody
//    chose, and filling in an empty list turns forgetting into a declaration and destroys the
//    difference between them permanently. Refusing costs the caller one field and keeps the file
//    honest about what its author meant.
let refused = false;
try { saveAgentFile(join(dir, "scopeless.md"), { name: "scopeless", persona: "x" }); } catch { refused = true; }
ok("saving a persona with no read set is refused", refused);
ok("the refusal writes no file", !existsSync(join(dir, "scopeless.md")));
let emptyOk = true;
try { saveAgentFile(join(dir, "declared-none.md"), { name: "declarednone", persona: "x", subscribe: [] }); } catch { emptyOk = false; }
ok("declaring an empty read set is accepted", emptyOk);

// 8) An unmodelled frontmatter key survives a round trip. Callers record provenance this way (the
//    manager marks a persona it created with no read set, because that path cannot offer its caller
//    the choice), and nothing in those callers can tell whether the key still survives: they hand it
//    to the writer and never see it again. If the meta sweep were ever narrowed to an allowlist,
//    every such record would vanish silently and the file would go back to being ambiguous with no
//    test anywhere going red. This is that test.
const provenance = join(dir, "provenance.md");
saveAgentFile(provenance, { name: "prov", persona: "x", subscribe: [], meta: { scope_source: "wire-default" } });
const provBack = loadAgentFile(provenance);
ok("an unmodelled key survives a save and reload", provBack.meta?.scope_source === "wire-default", provBack.meta);
saveAgentFile(provenance, provBack);
ok("and survives a second cycle, so a redefine cannot erode it", loadAgentFile(provenance).meta?.scope_source === "wire-default");

// 9) A meta key that names a modeled field is refused before anything is written. The writer used
//    to lay meta over the frontmatter it had just validated, so a hint could rebind the name, owner
//    or capabilities, or write a blank model or a renamed key that the loader then refuses.
for (const [k, v] of [["model", "   "], ["name", "bob"], ["owner", "mallory-id"], ["capabilities", "spawn"], ["channels", "general"]]) {
  const target = join(dir, `collide-${k}`, "a.md");
  let collided = false;
  try { saveAgentFile(target, { name: "boundary", subscribe: [], model: "valid", meta: { [k]: v } }); } catch { collided = true; }
  ok(`a meta "${k}" that collides with a modeled field is refused`, collided);
  ok(`the "${k}" collision creates no directory`, !existsSync(join(dir, `collide-${k}`)));
}
const hinted = reread(join(dir, "hinted.md"), { name: "hinted", subscribe: [], model: "valid", meta: { theme: "dark", retries: "3" } });
ok("unknown scalar hints round-trip beside a modeled model", hinted.model === "valid" && JSON.stringify(hinted.meta) === JSON.stringify({ theme: "dark", retries: "3" }), hinted);

// Directory selection belongs to the spawn request, regardless of the frontmatter value's type.
for (const key of ["cwd", "worktree"]) {
  const reason = `"${key}" is not supported in frontmatter; the working directory comes from the spawn request (use --cwd)`;
  for (const [index, value] of ["../other-tree", '""', "null", "false", "0", "[]", "{}"].entries()) {
    const file = join(dir, `directory-${key}-${index}.md`);
    writeFileSync(file, `---\nname: worker\nsubscribe: []\n${key}: ${value}\n---\nbody\n`);
    let error = "";
    try { loadAgentFile(file); } catch (e) { error = (e as Error).message; }
    ok(`load refuses ${key}: ${value} with launch guidance`, error === `agent file ${file}: ${reason}`, error);
  }

  const prompt = `---\n${key}: ../other-tree\n---\nbody`;
  let promptError = "";
  try { composeWirePersona({ name: "worker", prompt }); } catch (e) { promptError = (e as Error).message; }
  ok(`wire persona frontmatter refuses ${key}`, promptError === `prompt-frontmatter: agent file <prompt>: ${reason}`, promptError);

  const target = join(dir, `save-directory-${key}`, "worker.md");
  const definition: AgentDef = { name: "worker", subscribe: [], meta: { [key]: "../other-tree" } };
  let saveError = "";
  try { saveAgentFile(target, definition); } catch (e) { saveError = (e as Error).message; }
  ok(`saving meta.${key} is refused before creating its directory`,
    saveError === `it would not load: ${reason}` && !existsSync(join(dir, `save-directory-${key}`)), saveError);
  const before = readFileSync(p, "utf8");
  try { saveAgentFile(p, definition); } catch { /* the refused save must preserve the existing file */ }
  ok(`saving meta.${key} leaves an existing file unchanged`, readFileSync(p, "utf8") === before);
}

// 10) A file saved with CRLF line endings or a UTF-8 BOM, as Windows editors and git's autocrlf
//     write it, reads as the LF file does. Both used to fail the frontmatter fence.
const lf = "---\nname: crlf\nrole: reviewer\nsubscribe: [general]\n---\nReviews code.\nSecond line.\n";
writeFileSync(join(dir, "lf.md"), lf);
const plain = loadAgentFile(join(dir, "lf.md"));
for (const [label, text] of [["CRLF", lf.replaceAll("\n", "\r\n")], ["a BOM", "\uFEFF" + lf], ["a BOM and CRLF", "\uFEFF" + lf.replaceAll("\n", "\r\n")]]) {
  const file = join(dir, `${label.replaceAll(" ", "-")}.md`);
  writeFileSync(file, text);
  let read: AgentDef | undefined;
  try { read = loadAgentFile(file); } catch { read = undefined; }
  ok(`a file with ${label} reads as the LF file`, JSON.stringify(read) === JSON.stringify(plain), read);
}

for (const trailing of [" ", "\t", " \t"]) {
  const file = join(dir, "closing-fence.md");
  writeFileSync(file, lf.replace("\n---\n", `\n---${trailing}\n`));
  const read = loadAgentFile(file);
  ok(`closing fence accepts ${JSON.stringify(trailing)} without changing the body`, read.persona === plain.persona, read);
  writeFileSync(file, lf.replace(/^---\n/, `---${trailing}\n`));
  let error = "";
  try { loadAgentFile(file); } catch (e) { error = (e as Error).message; }
  ok(`opening fence rejects ${JSON.stringify(trailing)}`, error === `agent file ${file}: missing "---" frontmatter block`, error);
}
{
  const file = join(dir, "malformed-closing-fence.md");
  writeFileSync(file, lf.replace("\n---\n", "\n---oops\n"));
  let error = "";
  try { loadAgentFile(file); } catch (e) { error = (e as Error).message; }
  ok("a malformed closing fence names the missing closing delimiter",
    error === `agent file ${file}: missing closing "---" frontmatter fence on its own line`, error);
}

// 11) A file saved as UTF-16, as Windows PowerShell 5.1 writes it, is refused by its encoding, with
//     or without the byte-order mark, instead of as a missing frontmatter fence.
for (const [label, bytes] of [["UTF-16LE", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lf, "utf16le")])], ["UTF-16BE", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(lf, "utf16le").swap16()])], ["UTF-16LE with no BOM", Buffer.from(lf, "utf16le")]] as const) {
  const file = join(dir, `${label.replaceAll(" ", "-")}.md`);
  writeFileSync(file, bytes);
  let error = "";
  try { loadAgentFile(file); } catch (e) { error = (e as Error).message; }
  ok(`a ${label} file is refused by its encoding`, error === `agent file ${file}: it is saved as UTF-16, and Cotal reads only UTF-8; save it as UTF-8`, error);
}

// 12) #3243: endpoint kind is validated across loadAgentFile, saveAgentFile, and CotalEndpoint.
for (const valid of ["agent", "endpoint"] as const) {
  const kindFile = join(dir, `kind-${valid}.md`);
  saveAgentFile(kindFile, { name: "kind-probe", kind: valid, subscribe: [] });
  ok(`saveAgentFile and loadAgentFile accept kind "${valid}"`, loadAgentFile(kindFile).kind === valid);
  const ep = new CotalEndpoint({ space: "main", servers: "nats://127.0.0.1:1", card: { name: "kind-probe", kind: valid } });
  ok(`CotalEndpoint accepts card.kind "${valid}"`, ep.card.kind === valid && assertValidKind(valid) === valid);
}
for (const bad of ["agnet", "Agent", "service", ""] as const) {
  const badLoad = join(dir, `kind-bad-${bad || "empty"}.md`);
  writeFileSync(badLoad, `---\nname: kind-probe\nkind: ${JSON.stringify(bad)}\nsubscribe: []\n---\nbody\n`);
  let loadErr = "";
  try { loadAgentFile(badLoad); } catch (e) { loadErr = (e as Error).message; }
  ok(`loadAgentFile refuses kind ${JSON.stringify(bad)}`, loadErr === `agent file ${badLoad}: "kind" must be "agent" or "endpoint"`, loadErr);

  const badSave = join(dir, `kind-save-${bad || "empty"}.md`);
  let saveErr = "";
  try { saveAgentFile(badSave, { name: "kind-probe", kind: bad as EndpointKind, subscribe: [] }); } catch (e) { saveErr = (e as Error).message; }
  ok(`saveAgentFile refuses kind ${JSON.stringify(bad)} without writing`, saveErr === 'saveAgentFile: "kind" must be "agent" or "endpoint"' && !existsSync(badSave), saveErr);

  let ctorErr = "";
  try { new CotalEndpoint({ space: "main", servers: "nats://127.0.0.1:1", card: { name: "kind-probe", kind: bad as EndpointKind } }); } catch (e) { ctorErr = (e as Error).message; }
  ok(`CotalEndpoint refuses card.kind ${JSON.stringify(bad)}`, ctorErr === `invalid kind ${JSON.stringify(bad)}: "kind" must be "agent" or "endpoint"`, ctorErr);
}
let slashNameErr = "";
try { new CotalEndpoint({ space: "main", servers: "nats://127.0.0.1:1", card: { name: "a/b", kind: "agent" } }); } catch (e) { slashNameErr = (e as Error).message; }
ok("CotalEndpoint still refuses a reserved '/' in card.name", /invalid name "a\/b"/.test(slashNameErr), slashNameErr);

// 13) A persona that saves must load. The loader refuses a subscribe family that no single
//     allowSubscribe entry contains, such as perm.> under perm.*, which cannot read perm.a.b. The
//     writer used to save it anyway, and every later load, spawn and redefine of that name failed.
const wide = join(dir, "wide.md");
let wideErr = "";
try { saveAgentFile(wide, { name: "wide", persona: "x", subscribe: ["perm.>"], allowSubscribe: ["perm.*"] }); } catch (e) { wideErr = (e as Error).message; }
ok("saveAgentFile refuses a family wider than every read entry and writes no file",
  wideErr.includes('subscribe "perm.>" is not within allowSubscribe [perm.*]') && !existsSync(wide), wideErr);
// The refusal reaches an agent through cotal_persona as "Couldn't define <name>: <this>", so it states
// the rule once and names neither this function nor the path of a file that was never written.
ok("the refusal reads as the rule the file broke",
  wideErr === 'it would not load: subscribe "perm.>" is not within allowSubscribe [perm.*]', wideErr);

// 14) `endpoints` (SPEC 13.15): a closed list of { endpoint, commands, instanceId? }. It round-trips,
//     folds duplicates into one canonical entry, and refuses every other shape by name, so a list a
//     file names is never dropped the way an unmodeled array is.
{
  const epPath = join(dir, "ep.md");
  writeFileSync(epPath, "---\nname: ep\nsubscribe: []\nendpoints:\n  - endpoint: com.example.orders\n    commands: [list, create, list]\n  - endpoint: com.example.orders\n    commands: [refund]\n  - endpoint: com.example.billing\n    commands: [quote]\n---\nbody\n");
  const loaded = loadAgentFile(epPath);
  ok("an endpoints list loads into one canonical entry per endpoint, commands deduplicated and sorted",
    JSON.stringify(loaded.endpoints) === JSON.stringify([
      { endpoint: "com.example.billing", commands: ["quote"] },
      { endpoint: "com.example.orders", commands: ["create", "list", "refund"] },
    ]), loaded.endpoints);
  ok("endpoints never land in meta", loaded.meta?.endpoints === undefined, loaded.meta);
  const again = join(dir, "ep-again.md");
  saveAgentFile(again, loaded);
  ok("saveAgentFile writes endpoints back and they load the same", JSON.stringify(loadAgentFile(again).endpoints) === JSON.stringify(loaded.endpoints));
  const noneSaved = join(dir, "ep-none.md");
  saveAgentFile(noneSaved, { name: "epnone", subscribe: [], endpoints: [] });
  ok("an empty endpoints list is written as none", !readFileSync(noneSaved, "utf8").includes("endpoints") && loadAgentFile(noneSaved).endpoints === undefined);
  const pinned = join(dir, "ep-pin.md");
  writeFileSync(pinned, "---\nname: pin\nsubscribe: []\nendpoints:\n  - endpoint: com.example.orders\n    commands: [list]\n    instanceId: i0000000000000000000000000a\n---\n");
  ok("an instanceId is kept on its own entry", loadAgentFile(pinned).endpoints?.[0]?.instanceId === "i0000000000000000000000000a");
  // Entry order never changes the result: the same (endpoint, instanceId) folds, two instances of one
  // endpoint stay two entries, and a reordered list parses and lowers to the same set.
  const forward = [
    { endpoint: "com.example.orders", commands: ["list"] },
    { endpoint: "com.example.orders", commands: ["list"], instanceId: "i0000000000000000000000000a" },
    { endpoint: "com.example.orders", commands: ["create", "list"] },
    { endpoint: "com.example.orders", commands: ["list"], instanceId: "i0000000000000000000000000b" },
  ];
  const a = parsePersonaEndpoints(forward, "t");
  const b = parsePersonaEndpoints([...forward].reverse(), "t");
  ok("a reordered endpoints list parses to the same canonical list", JSON.stringify(a) === JSON.stringify(b), { a, b });
  ok("two instances of one endpoint stay two entries beside the class entry",
    a?.length === 3 && a.filter((e) => e.instanceId !== undefined).length === 2, a);
  ok("a reordered list, pinned entries included, lowers to the same capabilities",
    JSON.stringify(lowerPersonaEndpoints(a)) === JSON.stringify(lowerPersonaEndpoints(b)));
  ok("each pinned entry lowers to its instance rail alone plus that instance's describe",
    JSON.stringify(lowerPersonaEndpoints(a).filter((c) => c.instanceId !== undefined).map((c) => `${c.command}@${c.instanceId}:${c.instanceOnly}`)) ===
      JSON.stringify(["list@i0000000000000000000000000a:true", "describe@i0000000000000000000000000a:true", "list@i0000000000000000000000000b:true", "describe@i0000000000000000000000000b:true"]),
    lowerPersonaEndpoints(a));
  const refuse = (label: string, body: string, want: RegExp) => {
    const f = join(dir, `ep-bad-${label.replace(/\W+/g, "-")}.md`);
    writeFileSync(f, `---\nname: bad\nsubscribe: []\nendpoints: ${body}\n---\n`);
    let err = "";
    try { loadAgentFile(f); } catch (e) { err = (e as Error).message; }
    ok(`endpoints refuses ${label}`, want.test(err), err);
  };
  refuse("an explicit null", "null", /"endpoints" must be a list, not null/);
  refuse("a scalar", "com.example.orders", /must be a list/);
  refuse("an unknown entry key", "[{ endpoint: com.example.orders, commands: [list], target: self }]", /unknown key target/);
  refuse("a journal flag", "[{ endpoint: com.example.orders, commands: [list], journal: true }]", /unknown key journal/);
  refuse("a single-label endpoint", "[{ endpoint: manager, commands: [spawn] }]", /single-label endpoint/);
  refuse("the reserved describe", "[{ endpoint: com.example.orders, commands: [describe] }]", /reserved command "describe"/);
  refuse("the reserved cancel", "[{ endpoint: com.example.orders, commands: [cancel] }]", /reserved command "cancel"/);
  refuse("a wildcard command", "[{ endpoint: com.example.orders, commands: ['*'] }]", /not a valid command token/);
  refuse("an empty commands list", "[{ endpoint: com.example.orders, commands: [] }]", /non-empty commands/);
  refuse("a non-string command", "[{ endpoint: com.example.orders, commands: [[list]] }]", /commands must be strings/);
  refuse("a malformed instance", "[{ endpoint: com.example.orders, commands: [list], instanceId: X }]", /not a valid lifecycle token/);
}

// 15) define-persona treats endpoints as policy, as it treats capabilities: only the explicit argument
//     sets it, a redefine that omits it keeps the stored list, and prompt frontmatter grants nothing.
{
  const ep = [{ endpoint: "com.example.orders", commands: ["list"] }];
  const fromPrompt = composeWirePersona({ name: "w", prompt: "---\nsubscribe: []\nendpoints:\n  - endpoint: com.example.orders\n    commands: [list]\n---\nbody" });
  ok("an endpoints block in the prompt's frontmatter grants nothing", fromPrompt.endpoints === undefined, fromPrompt.endpoints);
  const set = composeWirePersona({ name: "w", prompt: "body", endpoints: ep });
  ok("the explicit argument sets endpoints on create", JSON.stringify(set.endpoints) === JSON.stringify(ep));
  const kept = composeWirePersona({ name: "w", prompt: "new body" }, { ...set });
  ok("a redefine that omits endpoints keeps the stored list", JSON.stringify(kept.endpoints) === JSON.stringify(ep));
  const cleared = composeWirePersona({ name: "w", prompt: "new body", endpoints: [] }, { ...set });
  ok("a redefine with [] clears it", Array.isArray(cleared.endpoints) && cleared.endpoints.length === 0);
  const promptOnRedefine = composeWirePersona({ name: "w", prompt: "---\nsubscribe: []\nendpoints:\n  - endpoint: com.example.billing\n    commands: [quote]\n---\nbody" }, { ...set });
  ok("prompt frontmatter on a redefine does not replace the stored list", JSON.stringify(promptOnRedefine.endpoints) === JSON.stringify(ep));
}

// 16) `stacks`: the persona's launch profile. Core validates the shape and never the names, because
//     which stacks a build ships is the connector's business, not the wire contract's.
{
  const path = join(dir, "stacked.md");
  saveAgentFile(path, { name: "stacked", subscribe: [], stacks: ["coding"], persona: "body" });
  const back = loadAgentFile(path);
  ok("stacks round-trips through the writer and the parser", JSON.stringify(back.stacks) === JSON.stringify(["coding"]), back.stacks);
  const written = readFileSync(path, "utf8");
  ok("the writer emits it in the frontmatter block", /^stacks:/m.test(written) && written.split("\n---")[0].includes("coding"), written);

  const none = join(dir, "unstacked.md");
  saveAgentFile(none, { name: "unstacked", subscribe: [], persona: "body" });
  ok("a persona that does not ask has none", loadAgentFile(none).stacks === undefined, loadAgentFile(none).stacks);
  ok("and the writer emits no key for it", !readFileSync(none, "utf8").includes("stacks"), readFileSync(none, "utf8"));

  const notList = join(dir, "stacks-scalar.md");
  writeFileSync(notList, "---\nname: s\nsubscribe: []\nstacks: coding\n---\nbody\n");
  let scalarError = "";
  try { loadAgentFile(notList); } catch (e) { scalarError = (e as Error).message; }
  ok("a scalar stacks is refused as a list", /"stacks" must be an array of strings/.test(scalarError), scalarError);

  const blank = join(dir, "stacks-blank.md");
  writeFileSync(blank, '---\nname: s\nsubscribe: []\nstacks: ["coding", "  "]\n---\nbody\n');
  let blankError = "";
  try { loadAgentFile(blank); } catch (e) { blankError = (e as Error).message; }
  ok("a blank entry is refused, naming its position", /"stacks" item 1 must not be empty/.test(blankError), blankError);

  ok("core keeps no list of known stack names: an unknown one parses and the connector refuses it",
    JSON.stringify(composeWirePersona({ name: "s", prompt: "---\nsubscribe: []\nstacks: [later]\n---\nbody" }).stacks) === JSON.stringify(["later"]));

  // define-persona: the prompt's frontmatter is the only wire slot `stacks` has, so a fresh
  // definition keeps it and a redefine keeps what the stored file holds.
  const fresh = composeWirePersona({ name: "w", prompt: "---\nsubscribe: []\nstacks: [coding]\n---\nbody" });
  ok("a define-persona prompt's stacks reaches the written definition", JSON.stringify(fresh.stacks) === JSON.stringify(["coding"]), fresh.stacks);
  ok("a prompt without it defines none", composeWirePersona({ name: "w", prompt: "body" }).stacks === undefined);
  const redefined = composeWirePersona({ name: "w", prompt: "new body" }, { ...fresh });
  ok("a redefine that says nothing keeps the stored stacks", JSON.stringify(redefined.stacks) === JSON.stringify(["coding"]), redefined.stacks);
  const savedPath = join(dir, "defined.md");
  saveAgentFile(savedPath, fresh);
  ok("and the file definePersona writes loads with it, which is what a later spawn by name reads",
    JSON.stringify(loadAgentFile(savedPath).stacks) === JSON.stringify(["coding"]));
}

{
  const none = join(dir, "none.md");
  writeFileSync(none, "---\nname: none\nsubscribe: [team]\ncapabilities: []\n---\nBody.\n");
  ok("an explicit empty capabilities list is still an explicit none after a save", JSON.stringify(reread(none, loadAgentFile(none)).capabilities) === "[]", loadAgentFile(none).capabilities);
  const unnamed = join(dir, "unnamed.md");
  writeFileSync(unnamed, "---\nname: unnamed\nsubscribe: [team]\n---\nBody.\n");
  ok("a persona that never named capabilities still names none after a save", reread(unnamed, loadAgentFile(unnamed)).capabilities === undefined);
  const text = "---\nname: unnamed # kept\nsubscribe: [team]\ntheme: dark\n---\n\nBody.\n", handed = withCapabilities(text, "unnamed.md", ["artifacts"]);
  const before = parseAgentFileSource(text, "unnamed.md"), after = parseAgentFileSource(handed, "unnamed.md");
  ok("a persona text handed on with a resolved list names that list, and nothing else in it changes", JSON.stringify(after.capabilities) === '["artifacts"]' && JSON.stringify({ ...after, capabilities: undefined }) === JSON.stringify({ ...before, capabilities: undefined }) && handed.includes("# kept") && handed.endsWith("\nBody.\n"), handed);
  const listed = "---\r\nname: listed\r\ncapabilities: [spawn]\r\n---\r\nBody.\r\n";
  ok("a list it names is replaced, and a text that names the same list stays as it is", JSON.stringify(parseAgentFileSource(withCapabilities(listed, "listed.md", ["spawn", "artifacts"]), "listed.md").capabilities) === '["spawn","artifacts"]' && withCapabilities(listed, "listed.md", ["spawn"]) === listed);
  const asks = join(dir, "asks.md");
  writeFileSync(asks, "---\nname: asks\nsubscribe: [team]\nfileAccess: starter\ncapabilities: [spawn]\n---\nBody.\n");
  const kept = reread(asks, loadAgentFile(asks));
  ok("fileAccess: starter stays beside the list after a save", kept.fileAccess === "starter" && JSON.stringify(kept.capabilities) === '["spawn"]', kept);
  ok("a persona takes its starter's files when it names no capabilities or asks for them, and never beside another list, an empty one included",
    takesStarterFiles({}) && takesStarterFiles(kept) && !takesStarterFiles({ capabilities: [] }) && !takesStarterFiles({ capabilities: ["spawn", "run"] }));
  ok("an empty list switches the starter's files off, also beside fileAccess: starter", !takesStarterFiles({ capabilities: [], fileAccess: "starter" }));
  const redefined = composeWirePersona({ name: "asks", prompt: "New.", capabilities: ["spawn"] }, kept), sameList = composeWirePersona({ name: "asks", prompt: "New." }, kept);
  ok("a redefinition that names capabilities stops asking for the starter's files (control: one that names none keeps it)", redefined.fileAccess === undefined && sameList.fileAccess === "starter");
  const refusal = (work: () => unknown): string => { try { work(); return ""; } catch (e) { return (e as Error).message; } };
  ok("a prompt cannot ask for the starter's files", /cannot set fileAccess: starter/.test(refusal(() => composeWirePersona({ name: "w", prompt: "---\nfileAccess: starter\n---\nbody" }))));
  writeFileSync(asks, "---\nname: asks\nfileAccess: all\n---\nBody.\n");
  ok("another value for fileAccess is refused", /"fileAccess" must be "starter"/.test(refusal(() => loadAgentFile(asks))));
  ok("a grant hands on sending, only opening, or no files", heldFileCapability(["spawn", "artifacts"]) === "artifacts" && heldFileCapability(["admin", "artifacts-read"]) === "artifacts-read"
    && heldFileCapability(["artifacts-read"]) === "artifacts-read" && heldFileCapability(["spawn", "run", "admin"]) === undefined);
}

console.log(`\nagent-file yaml smoke: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
