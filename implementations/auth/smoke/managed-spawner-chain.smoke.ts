/**
 * The start chain recorded on a managed row (SPEC 15.3): cells D1 to D16 and their near misses.
 * Every inner check prints its own PASS or FAIL line. The cells drive the shipped ledger writer, reader and
 * census; they restate no rule of theirs.
 *
 * Run: pnpm smoke:managed-spawner-chain
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid, parseAgentStartChain } from "@cotal-ai/core";
import { GrantUnreadable } from "../src/grant-unreadable.js";
import { actorLedgerDir, findInteractiveActor, findManagedActor, grantActor, grantManagedActor, loadActorLedger, managedActorLedgerDir, revokeManagedActor } from "../src/ledger.js";

const owner = `u_${"a".repeat(26)}`;
const agentId = (letter: string) => `ag_${letter.repeat(26)}`;
const A = agentId("a"), B = agentId("b"), C = agentId("c"), D = agentId("d"), E = agentId("e");
const principal = (actor: string) => `${owner}.${actor}`;
const owner2 = `u_${"b".repeat(26)}`;
const agent = (id: string) => ({ kind: "agent", id });
const person = (id: string) => ({ kind: "person", id });
const entryKey = (entry: unknown) => `${String(field(entry, "kind"))}:${String(field(entry, "id"))}`;
const keysOf = (value: unknown): string[] => (typeof value === "object" && value !== null ? Object.keys(value).sort() : []);

let passed = 0, failed = 0;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n", 1).join("");
function check(name: string, run: () => void): void {
  try { run(); passed++; console.log(`PASS: ${name}`); }
  catch (error) { failed++; console.log(`FAIL: ${name}: ${message(error)}`); }
}
function same(actual: unknown, expected: unknown): void {
  assert.deepEqual(actual, expected, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

const censusSpecifier: string = "../src/spawner-chain-census.js";
let censusFn: ((dir: string) => unknown) | undefined;
let censusUnavailable = "";
try {
  const mod: unknown = await import(censusSpecifier);
  const fn = typeof mod === "object" && mod !== null ? Reflect.get(mod, "spawnerChainCensus") : undefined;
  if (typeof fn !== "function") throw new Error("the module has no spawnerChainCensus export");
  censusFn = (dir) => Reflect.apply(fn, undefined, [dir]);
} catch (error) { censusUnavailable = message(error); }
function census(dir: string): unknown {
  if (censusFn === undefined) throw new Error(`census unavailable: ${censusUnavailable}`);
  return censusFn(dir);
}
function field(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

const rowFile = (dir: string, actor: string) => join(managedActorLedgerDir(dir), `${owner}.${actor}.json`);
const bytes = (dir: string, actor: string) => readFileSync(rowFile(dir, actor), "utf8");
function fileRow(dir: string, actor: string): Record<string, unknown> { return JSON.parse(bytes(dir, actor)); }
function putFileRow(dir: string, actor: string, row: Record<string, unknown>): void {
  writeFileSync(rowFile(dir, actor), JSON.stringify(row), { mode: 0o600 });
}
const chainOf = (dir: string, actor: string): unknown => Reflect.get(findManagedActor(dir, owner, actor) ?? {}, "startChain");
const fileChainOf = (dir: string, actor: string): unknown => fileRow(dir, actor).startChain;

/** What the permanent-agent link does to a row: version 2 with the agent ID, everything else kept. */
function link(dir: string, actor: string, agentUid: string): void {
  putFileRow(dir, actor, { ...fileRow(dir, actor), ver: 2, agentUid, linkOperationId: "c".repeat(32) });
}
/** A row written before the authority recorded any chain. */
function strip(dir: string, actor: string): void {
  const { spawnerChain: _legacy, startChain: _chain, ...bare } = fileRow(dir, actor);
  putFileRow(dir, actor, bare);
}
function setChain(dir: string, actor: string, chain: unknown): void {
  putFileRow(dir, actor, { ...fileRow(dir, actor), startChain: chain });
}
/** A row that still carries the field this one replaced, and no start chain. */
function setLegacyChain(dir: string, actor: string, chain: unknown): void {
  const { startChain: _chain, ...rest } = fileRow(dir, actor);
  putFileRow(dir, actor, { ...rest, spawnerChain: chain });
}
function leaksIdentity(text: unknown, dir: string, actor: string): boolean {
  if (typeof text !== "string") throw new Error(`no message: ${JSON.stringify(text)}`);
  const lifecycle = String(fileRow(dir, actor).lifecycleUid);
  return text.includes(owner) || text.includes(lifecycle) || text.includes(actor);
}

function admit(dir: string, actor: string, parent?: string, lifecycleUid = mintLifecycleUid(), tokenHash = "a".repeat(64)) {
  const input = { owner, actor, scope: [], allowSubscribe: [], allowPublish: [], tokenHash, lifecycleUid,
    custody: { kind: "foreground" as const }, ...(parent === undefined ? {} : { parent }) };
  grantManagedActor(dir, input);
  return input;
}
function linkedAgent(dir: string, actor: string, agentUid: string, parent?: string): void {
  admit(dir, actor, parent);
  link(dir, actor, agentUid);
}

function cell(name: string, body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "cotal-spawner-chain-"));
  try { body(dir); }
  catch (error) { failed++; console.log(`FAIL: ${name}: setup: ${message(error)}`); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

const refusalCodes: unknown[] = [];
const refusalCode = (reply: unknown): unknown => { const code = field(reply, "error", "code"); refusalCodes.push(code); return code; };

cell("D1", (dir) => {
  linkedAgent(dir, "root", A);
  admit(dir, "kid", principal("root"));
  check("D1 a child launched by an agent records the spawner as an agent entry", () => same(chainOf(dir, "kid"), [agent(A)]));
  check("D1 the chain is stored in the row file", () => same(fileChainOf(dir, "kid"), [agent(A)]));
  link(dir, "kid", B);
  admit(dir, "grand", principal("kid"));
  check("D1 near miss: a grandchild records [child, spawner]", () => same(chainOf(dir, "grand"), [agent(B), agent(A)]));
  check("D1 near miss: the grandchild's chain is two long, not the spawner alone", () => same(field(chainOf(dir, "grand"), "length"), 2));
  check("D1 the nearest spawner comes first", () => same(field(chainOf(dir, "grand"), "0"), agent(B)));
});

cell("D2", (dir) => {
  grantActor(dir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  linkedAgent(dir, "root", A);
  admit(dir, "kid", principal("cli"));
  check("D2 a launch by a person's interactive row records the person", () => same(chainOf(dir, "kid"), [person(owner)]));
  check("D2 the person entry is stored in the row file", () => same(fileChainOf(dir, "kid"), [person(owner)]));
  admit(dir, "solo");
  check("D2 a launch with no parent still records an empty chain", () => same(chainOf(dir, "solo"), []));
  check("D2 the empty chain is stored as an empty list", () => same(fileChainOf(dir, "solo"), []));
  revokeManagedActor(dir, owner, "kid");
  admit(dir, "kid", principal("root"));
  check("D2 near miss: the same launch by an agent records the agent, not a person", () => same(chainOf(dir, "kid"), [agent(A)]));
  linkedAgent(dir, "mid", B, principal("cli"));
  check("D2 an agent launched by a person records that person", () => same(chainOf(dir, "mid"), [person(owner)]));
  admit(dir, "leaf", principal("mid"));
  check("D2 near miss: the same launch by that agent records the agent, then its chain", () => same(chainOf(dir, "leaf"), [agent(B), person(owner)]));
});

cell("D3", (dir) => {
  linkedAgent(dir, "root", A);
  linkedAgent(dir, "other", B);
  const first = admit(dir, "kid", principal("root"));
  check("D3 a restart under the same lifecycle leaves the chain unchanged", () => {
    admit(dir, "kid", principal("root"), first.lifecycleUid);
    same(chainOf(dir, "kid"), [agent(A)]);
  });
  check("D3 a re-admission with a rotated token leaves the chain unchanged", () => {
    admit(dir, "kid", principal("root"), first.lifecycleUid, "b".repeat(64));
    same(chainOf(dir, "kid"), [agent(A)]);
  });
  const reused = admit(dir, "kid", principal("root"));
  check("D3 a reused alias under the same spawner keeps the chain", () => same(chainOf(dir, "kid"), [agent(A)]));
  const before = bytes(dir, "kid");
  const forged = { ...reused, startChain: [agent(E)] };
  check("D3 a write that carries its own chain is refused", () => assert.throws(() => grantManagedActor(dir, forged), /startChain/));
  check("D3 the refused write leaves the recorded chain as it was", () => same(chainOf(dir, "kid"), [agent(A)]));
  check("D3 a write that would change the chain of a lifecycle is refused", () =>
    assert.throws(() => grantManagedActor(dir, { ...reused, parent: principal("other") }), /startChain/));
  check("D3 the refused writes leave the row file byte for byte", () => assert.equal(bytes(dir, "kid"), before));
  admit(dir, "kid", principal("other"));
  check("D3 near miss: a new child under the same alias from another spawner records its own chain", () => same(chainOf(dir, "kid"), [agent(B)]));
});

cell("D4", (dir) => {
  linkedAgent(dir, "root", A);
  linkedAgent(dir, "kid", B, principal("root"));
  admit(dir, "grand", principal("kid"));
  const kidBefore = bytes(dir, "kid");
  revokeManagedActor(dir, owner, "root");
  check("D4 the child's chain is unchanged after its spawner's row is revoked", () => same(chainOf(dir, "kid"), [agent(A)]));
  check("D4 the child's row is readable after the revoke", () =>
    assert.ok(loadActorLedger(dir).some((row) => row.actor === "kid" && row.kind === "managed-agent")));
  check("D4 the child's row file is untouched by the revoke", () => assert.equal(bytes(dir, "kid"), kidBefore));
  revokeManagedActor(dir, owner, "kid");
  check("D4 the grandchild's chain is unchanged after both spawners are revoked", () => same(chainOf(dir, "grand"), [agent(B), agent(A)]));
});

cell("D5", (dir) => {
  linkedAgent(dir, "root", A);
  linkedAgent(dir, "x", B, principal("root"));
  linkedAgent(dir, "y", C, principal("x"));
  linkedAgent(dir, "z", D, principal("y"));
  linkedAgent(dir, "w", E, principal("z"));
  const agentOf = (actor: string) => Reflect.get(findManagedActor(dir, owner, actor) ?? {}, "agentUid");
  check("D5 a four-deep chain is recorded nearest spawner first", () => same(chainOf(dir, "w"), [agent(D), agent(C), agent(B), agent(A)]));
  for (const [actor, parent] of [["x", "root"], ["y", "x"], ["z", "y"], ["w", "z"]] as const) {
    check(`D5 ${actor}: the first entry is its parent's agent entry`, () => same(field(chainOf(dir, actor), "0"), agent(String(agentOf(parent)))));
    check(`D5 ${actor}: the rest is its parent's own recorded chain`, () => {
      const chain = chainOf(dir, actor);
      assert.ok(Array.isArray(chain), "no recorded chain");
      same(chain.slice(1), chainOf(dir, parent));
    });
  }
  check("D5 no entry repeats, compared by kind and id", () => {
    const chain = chainOf(dir, "w");
    assert.ok(Array.isArray(chain) && new Set(chain.map(entryKey)).size === chain.length, "repeat or no chain");
  });
  check("D5 an agent is never in its own chain", () => {
    const chain = chainOf(dir, "w");
    assert.ok(Array.isArray(chain) && !chain.some((entry) => entryKey(entry) === entryKey(agent(E))), "the agent names itself or has no chain");
  });
  setChain(dir, "w", [agent(D), agent(E)]);
  check("D5 a stored chain that names the row's own agent is refused with the row", () =>
    assert.throws(() => findManagedActor(dir, owner, "w"), /unreadable actor grant/));
});

const refusal = {
  kind: "ai.cotal.access.enable-refused", step: 1, incompatible: null,
};

cell("D6 a live row without a chain", (dir) => {
  admit(dir, "stale7");
  strip(dir, "stale7");
  const reply = () => census(dir);
  check("D6 the census refuses", () => same(field(reply(), "ok"), false));
  check("D6 the outcome is not-executed", () => same(field(reply(), "error", "outcome"), "not-executed"));
  check("D6 the details are exactly the enable-refused entry for step 1 with incompatible null", () => same(field(reply(), "error", "details"), [refusal]));
  check("D6 the message names the cause, a row with no recorded startChain", () =>
    assert.match(String(field(reply(), "error", "message")), /no recorded startChain/));
  check("D6 the message carries no actor, owner or lifecycle id", () => same(leaksIdentity(field(reply(), "error", "message"), dir, "stale7"), false));
  check("D6 the refusal carries a code", () => assert.equal(typeof refusalCode(reply()), "string"));
  const snapshot = bytes(dir, "stale7");
  check("D6 the census writes nothing", () => { reply(); assert.equal(bytes(dir, "stale7"), snapshot); });
  setChain(dir, "stale7", []);
  check("D6 near miss: the same row recorded passes", () => same(field(reply(), "ok"), true));
  strip(dir, "stale7");
  revokeManagedActor(dir, owner, "stale7");
  check("D6 near miss: the same row retired passes", () => same(field(reply(), "ok"), true));
});

cell("D6 other spaces", (dir) => {
  check("D6 an empty ledger passes", () => same(field(census(dir), "ok"), true));
  grantActor(dir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  check("D6 an interactive row alone passes", () => same(field(census(dir), "ok"), true));
  admit(dir, "fresh");
  check("D6 a row written with its chain passes", () => same(field(census(dir), "ok"), true));
  admit(dir, "old");
  strip(dir, "old");
  check("D6 one row without a chain among recorded rows refuses", () => same(field(census(dir), "ok"), false));
  setChain(dir, "old", "ag_notalist");
  check("D6 a row whose chain is not readable fails the census closed", () => assert.throws(() => census(dir), /unreadable actor grant/));
});

cell("D7", (dir) => {
  admit(dir, "kid");
  const row = fileRow(dir, "kid");
  setChain(dir, "kid", [agent(A)]);
  check("D7 a version 1 row with a chain field is read, not refused: answer (a), no new version", () => {
    assert.equal(findManagedActor(dir, owner, "kid")?.lifecycleUid, row.lifecycleUid);
    assert.equal(loadActorLedger(dir).length, 1);
  });
  putFileRow(dir, "kid", { ...row, futureField: 1 });
  check("D7 an unknown field of another name is ignored the same way", () =>
    assert.equal(findManagedActor(dir, owner, "kid")?.lifecycleUid, row.lifecycleUid));
  putFileRow(dir, "kid", { ...row, ver: 999 });
  check("D7 an unknown version is refused, the whole row", () => assert.throws(() => findManagedActor(dir, owner, "kid"), /unknown actor-grant version 999 - refusing to guess/));
  rmSync(rowFile(dir, "kid"));
  admit(dir, "kid");
  check("D7 the writer still writes version 1", () => assert.equal(fileRow(dir, "kid").ver, 1));
  check("D7 the version 1 row's field is startChain", () => same(Object.hasOwn(fileRow(dir, "kid"), "startChain"), true));
  for (const [label, chain] of [["not a list", "ag_notalist"], ["with an entry that is not an entity", ["nope"]], ["with a repeated agent", [agent(A), agent(A)]]] as const) {
    setChain(dir, "kid", chain);
    check(`D7 a chain ${label} is refused with the row`, () => assert.throws(() => findManagedActor(dir, owner, "kid"), /unreadable actor grant/));
  }
});

cell("D8", (dir) => {
  grantActor(dir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] });
  linkedAgent(dir, "root", A);
  const rootBefore = bytes(dir, "root");
  const interactive = () => JSON.stringify(loadActorLedger(dir).filter((row) => row.kind === "interactive"));
  const interactiveBefore = interactive();
  const input = admit(dir, "kid", principal("root"));
  check("D8 the child row adds startChain and no other field", () => same(Object.keys(fileRow(dir, "kid")).sort(),
    ["actor", "allowPublish", "allowSubscribe", "custody", "grantedAt", "lifecycleUid", "owner", "parent", "scope", "startChain", "tokenHash", "ver"]));
  check("D8 the child's scope and channel lists are what its launch asked for", () => {
    const row = findManagedActor(dir, owner, "kid");
    same([row?.scope, row?.allowSubscribe, row?.allowPublish, row?.role, row?.parent], [input.scope, input.allowSubscribe, input.allowPublish, undefined, input.parent]);
  });
  check("D8 the spawner's row is untouched by the launch", () => assert.equal(bytes(dir, "root"), rootBefore));
  check("D8 no interactive row is added or widened", () => same(interactive(), interactiveBefore));
  check("D8 two managed rows exist, the spawner and its child", () => same(loadActorLedger(dir).filter((row) => row.kind === "managed-agent").length, 2));
  const kidBefore = bytes(dir, "kid");
  check("D8 the census writes no row", () => { census(dir); assert.equal(bytes(dir, "kid"), kidBefore); assert.equal(bytes(dir, "root"), rootBefore); });
});

cell("D9 a spawner with no permanent agent ID", (dir) => {
  admit(dir, "plain");
  admit(dir, "kid", principal("plain"));
  check("D9 the child of a spawner with no agent ID records no chain", () => same(Object.hasOwn(fileRow(dir, "kid"), "startChain"), false));
  check("D9 never a partial chain: no chain is not the spawner alone", () => same(chainOf(dir, "kid"), undefined));
  check("D9 the census refuses while that child is live", () => same(field(census(dir), "ok"), false));
  check("D9 the refusal is the step 1 shape with incompatible null", () => same(field(census(dir), "error", "details"), [refusal]));
  check("D9 the refusal carries a code", () => assert.equal(typeof refusalCode(census(dir)), "string"));
  revokeManagedActor(dir, owner, "kid");
  check("D9 near miss: the census passes once that child is retired", () => same(field(census(dir), "ok"), true));
});

cell("D9 a spawner with an agent ID and no recorded chain", (dir) => {
  linkedAgent(dir, "old", A);
  strip(dir, "old");
  admit(dir, "kid", principal("old"));
  check("D9 the child of a chainless agent records no chain, not [spawner]", () => same(chainOf(dir, "kid"), undefined));
  link(dir, "kid", B);
  admit(dir, "grand", principal("kid"));
  check("D9 a chainless child that is itself an agent passes no chain on to its own child", () => same(chainOf(dir, "grand"), undefined));
  check("D9 the census refuses while those rows are live", () => same(field(census(dir), "ok"), false));
});

cell("D10 a Manager's own spawn and a person's launch", (dir) => {
  admit(dir, "own");
  check("D10 a Manager's own spawn with no caller records an empty chain", () => same(chainOf(dir, "own"), []));
  check("D10 the empty chain is stored, not left absent", () => same(Object.hasOwn(fileRow(dir, "own"), "startChain"), true));
  check("D10 the census passes with only that row live", () => same(field(census(dir), "ok"), true));
  grantActor(dir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  admit(dir, "mine", principal("cli"));
  check("D10 a person's interactive launch records exactly one entry", () => same(field(chainOf(dir, "mine"), "length"), 1));
  check("D10 that entry is the person", () => same(field(chainOf(dir, "mine"), "0", "kind"), "person"));
  check("D10 the person's id is the person key, not the actor name", () => same(field(chainOf(dir, "mine"), "0", "id"), owner));
  check("D10 the entry holds kind and id and nothing else", () => same(keysOf(field(chainOf(dir, "mine"), "0")), ["id", "kind"]));
  check("D10 near miss: the Manager's own spawn is not a person entry", () => same(chainOf(dir, "own"), []));
});

cell("D11 a run's spawn", (dir) => {
  grantActor(dir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  linkedAgent(dir, "starter", B, principal("cli"));
  linkedAgent(dir, "plain_starter", A);
  admit(dir, "helper", principal("starter"));
  check("D11 a run started by an agent records [starter agent, ...its chain]", () => same(chainOf(dir, "helper"), [agent(B), person(owner)]));
  admit(dir, "person_helper", principal("cli"));
  check("D11 a run started by a person records [starter person]", () => same(chainOf(dir, "person_helper"), [person(owner)]));
  admit(dir, "rootless_helper", principal("plain_starter"));
  check("D11 near miss: a starter agent whose own chain is empty gives [starter agent]", () => same(chainOf(dir, "rootless_helper"), [agent(A)]));
});

const accepts = (run: () => unknown): boolean => { try { run(); return true; } catch { return false; } };
/** The refusal of a stored chain: the ledger's own error, naming the row's repair. */
const refusedRow = (error: unknown): boolean => error instanceof GrantUnreadable && /unreadable actor grant \(startChain .+\) - fix or remove the row/.test(error.message);

/** One chain on a stored row, read as an admission and a listing read it, first without a permanent agent ID and then with one. Core's parser gets the chain from the same file and gives the same answer. */
const entityCell = (name: string, chain: unknown, readable: boolean): void => {
  check(`D12 ${name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "cotal-spawner-chain-"));
    try {
      admit(dir, "kid");
      setChain(dir, "kid", chain);
      for (const agentUid of [undefined, E]) {
        if (agentUid !== undefined) link(dir, "kid", agentUid);
        if (readable) {
          same(fileChainOf(dir, "kid"), chain);
          same(chainOf(dir, "kid"), chain);
          assert.equal(loadActorLedger(dir).length, 1);
        } else {
          assert.throws(() => findManagedActor(dir, owner, "kid"), refusedRow);
          assert.throws(() => loadActorLedger(dir), refusedRow);
        }
        assert.equal(accepts(() => parseAgentStartChain(fileChainOf(dir, "kid"), agentUid)), readable, `core's parser with ${agentUid ?? "no agent ID"}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
};

entityCell("an agent entry is read", [agent(A)], true);
entityCell("a person entry alone is read", [person(owner)], true);
entityCell("agents then one person last are read", [agent(A), agent(B), person(owner)], true);
entityCell("an empty chain is read", [], true);
for (const kind of ["endpoint", "software", "channel", "template", "Agent", ""]) {
  entityCell(`kind ${JSON.stringify(kind)} is refused whole`, [{ kind, id: A }], false);
}
entityCell("an entry with an extra field is refused whole", [{ kind: "agent", id: A, extra: 1 }], false);
entityCell("a person entry with an agent ID field is refused whole", [{ kind: "person", id: owner, agentUid: A }], false);
entityCell("an entry with no id is refused whole", [{ kind: "agent" }], false);
entityCell("an entry with no kind is refused whole", [{ id: A }], false);
entityCell("an agent entry with a short id is refused whole", [agent("ag_short")], false);
entityCell("an agent entry with a person key is refused whole", [agent(owner)], false);
entityCell("a person entry with an agent ID is refused whole", [person(A)], false);
entityCell("a person entry with an actor name is refused whole", [person("cli")], false);
entityCell("an entry whose id is not a string is refused whole", [{ kind: "agent", id: 5 }], false);
entityCell("an entry that is a bare agent ID is refused whole", [A], false);
entityCell("a null entry is refused whole", [null], false);
entityCell("an entry that is a list is refused whole", [["agent", A]], false);
entityCell("a chain that is not a list is refused whole", { 0: agent(A) }, false);
entityCell("a repeated agent before a last person is refused whole", [agent(A), agent(A), person(owner)], false);
entityCell("a person first with an agent after is refused whole", [person(owner), agent(A)], false);
entityCell("a person in the middle is refused whole", [agent(A), person(owner), agent(B)], false);
entityCell("two person entries are refused whole", [person(owner), person(owner2)], false);

cell("D13 a row that still carries spawnerChain", (dir) => {
  admit(dir, "stale7");
  setLegacyChain(dir, "stale7", [A]);
  const reply = () => census(dir);
  check("D13 the census refuses a row with spawnerChain and no startChain", () => same(field(reply(), "ok"), false));
  check("D13 the outcome is not-executed", () => same(field(reply(), "error", "outcome"), "not-executed"));
  check("D13 the details are exactly the enable-refused entry for step 1 with incompatible null", () => same(field(reply(), "error", "details"), [refusal]));
  check("D13 the message names the cause, a row with no recorded startChain", () =>
    assert.match(String(field(reply(), "error", "message")), /no recorded startChain/));
  check("D13 the message carries no actor, owner or lifecycle id", () => same(leaksIdentity(field(reply(), "error", "message"), dir, "stale7"), false));
  check("D13 the refusal carries a code", () => assert.equal(typeof refusalCode(reply()), "string"));
  const snapshot = bytes(dir, "stale7");
  check("D13 the census writes nothing", () => { reply(); assert.equal(bytes(dir, "stale7"), snapshot); });
  setLegacyChain(dir, "stale7", []);
  check("D13 an empty spawnerChain is no start chain either", () => same(field(reply(), "ok"), false));
  strip(dir, "stale7");
  setChain(dir, "stale7", []);
  check("D13 near miss: the same row with a startChain passes", () => same(field(reply(), "ok"), true));
});

const unreadable = (reason: RegExp): RegExp => new RegExp(`unreadable actor grant \\(startChain ${reason.source}`);

cell("D14 a stored chain that names the row's own agent", (dir) => {
  admit(dir, "fine");
  linkedAgent(dir, "kid", B);
  setChain(dir, "kid", [agent(B)]);
  const own = unreadable(/names the agent itself/);
  check("D14 a chain holding only the row's own agent is refused through the ledger listing", () => assert.throws(() => loadActorLedger(dir), own));
  check("D14 the census refuses that chain by reading the ledger", () => assert.throws(() => census(dir), own));
  setChain(dir, "kid", [agent(A), agent(B)]);
  check("D14 the row's own agent after another entry is refused through the ledger listing", () => assert.throws(() => loadActorLedger(dir), own));
  check("D14 the census refuses that chain by reading the ledger", () => assert.throws(() => census(dir), own));
  setChain(dir, "kid", [agent(A)]);
  check("D14 near miss: the same row with another agent as its chain is listed with its sibling", () => same(loadActorLedger(dir).length, 2));
  check("D14 near miss: the census passes over that chain", () => same(field(census(dir), "ok"), true));
});

cell("D14 a stored chain that repeats an entity", (dir) => {
  admit(dir, "fine");
  admit(dir, "kid");
  setChain(dir, "kid", [agent(A), agent(A)]);
  const repeat = unreadable(/repeats an entity/);
  check("D14 a chain with the same agent twice in a row is refused through the ledger listing", () => assert.throws(() => loadActorLedger(dir), repeat));
  check("D14 the census refuses that chain by reading the ledger", () => assert.throws(() => census(dir), repeat));
  setChain(dir, "kid", [agent(A), agent(B), agent(A)]);
  check("D14 a chain repeating an agent with another between is refused through the ledger listing", () => assert.throws(() => loadActorLedger(dir), repeat));
  check("D14 the census refuses that chain by reading the ledger", () => assert.throws(() => census(dir), repeat));
  setChain(dir, "kid", [agent(A), agent(B)]);
  check("D14 near miss: two different agents are listed with the sibling row", () => same(loadActorLedger(dir).length, 2));
  check("D14 near miss: the census passes over two different agents", () => same(field(census(dir), "ok"), true));
});

cell("D15 one chain on a row with and without a permanent agent ID", (dir) => {
  admit(dir, "kid");
  setChain(dir, "kid", [agent(B), person(owner)]);
  check("D15 a row that records no permanent agent ID is read, since it has no agent of its own to name", () => same(chainOf(dir, "kid"), [agent(B), person(owner)]));
  link(dir, "kid", B);
  check("D15 the same row with that agent as its own is refused", () => assert.throws(() => findManagedActor(dir, owner, "kid"), unreadable(/names the agent itself/)));
  link(dir, "kid", C);
  check("D15 near miss: the same row with another agent as its own is read", () => same(chainOf(dir, "kid"), [agent(B), person(owner)]));
});

cell("D16 an interactive row that carries a start chain", (dir) => {
  grantActor(dir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  check("D16 near miss: the row without a chain is read", () => same(findInteractiveActor(dir, owner, "cli")?.actor, "cli"));
  const file = join(actorLedgerDir(dir), `${owner}.cli.json`);
  const row: Record<string, unknown> = JSON.parse(readFileSync(file, "utf8"));
  for (const chain of [[], [agent(A)]]) {
    writeFileSync(file, JSON.stringify({ ...row, startChain: chain }), { mode: 0o600 });
    const interactive = (error: unknown) => error instanceof GrantUnreadable && error.message.includes("unreadable actor grant (an interactive grant must not carry a start chain)");
    check(`D16 the row with the chain ${JSON.stringify(chain)} is refused for its kind, not for the chain`, () => {
      assert.throws(() => findInteractiveActor(dir, owner, "cli"), interactive);
      assert.throws(() => loadActorLedger(dir), interactive);
    });
  }
});

check("every step 1 refusal carries the same code", () => {
  assert.ok(refusalCodes.length >= 3, `only ${refusalCodes.length} refusals read`);
  assert.ok(refusalCodes.every((code) => typeof code === "string" && code === refusalCodes[0]), JSON.stringify(refusalCodes));
});

console.log(`cells=${passed + failed} passed=${passed} failed=${failed}`);
if (failed > 0) process.exit(1);
