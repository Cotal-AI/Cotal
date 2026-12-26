/**
 * An agent started from a file is listed by its name. The manager and its start are the shipped ones; the host
 * only records the enrollment it is sent and refuses it. Run with: pnpm smoke:agent-file-label
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnrollmentLabel, EpEnvelopeError, mintLifecycleUid, principalKey, registry, type Connector } from "@cotal-ai/core";
import { Manager } from "../src/manager.js";

const root = mkdtempSync(join(tmpdir(), "agent-file-label-")), agents = join(root, ".cotal", "agents"), outside = join(root, "elsewhere");
for (const dir of [agents, outside]) mkdirSync(dir, { recursive: true });
const persona = (path: string, name: string) => writeFileSync(path, `---\nname: ${name}\nsubscribe: [general]\nallowSubscribe: [general]\n---\nbody\n`);
persona(join(outside, "notes.md"), "ada");
persona(join(agents, "critic.md"), "socrates");
persona(join(agents, "review.md.md"), "grace");

const connector: Connector = { kind: "connector", name: "label-smoke", requires: ["node"], buildLaunch: () => ({ command: "true", args: [], env: {} }) };
registry.register(connector);
registry.register({ kind: "auth-provider", name: "label-smoke", agentBearerCommand: "bearer" } as never);
const owner = "u_smokeownersmokeownersmokeo";
type Sent = { target: { actor: string; label?: string }; requestId?: string };
const sent: Sent[] = [];
const manager = new Manager({ space: "labels", runtime: "pty", workspaceRoot: root });
const inner = manager as unknown as { userMode: boolean; managerInstanceId: string; ep: unknown; runtime: unknown; config: { remoteAuthority?: unknown } };
Object.assign(inner, { userMode: true, managerInstanceId: mintLifecycleUid(),
  runtime: { kind: "pty", supportsWorkClosure: true, spawn: () => { throw new Error("no seat may start"); } },
  ep: { ref: () => ({ id: `${owner}.manager` }), on: () => {}, off: () => {}, waitForPresenceSnapshot: async () => {}, getRoster: () => [] } });
inner.config.remoteAuthority = { owner, lifecycleUid: mintLifecycleUid(), enrollManagedAgent: async (request: Sent) => { sent.push(structuredClone(request)); throw new EpEnvelopeError("unavailable", "the smoke host enrolls nobody", undefined, "not-executed"); } };
const start = (name: string, config?: string) => manager.startAgent({ name, agent: "label-smoke", events: false, ...(config !== undefined ? { config } : {}) }, principalKey(owner, "cli").key);

let cells = 0, failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => { cells++; console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
try {
  const file = join(outside, "notes.md");
  const byPath = await start(file, file);
  assert.equal(sent.length, 1, JSON.stringify(byPath));
  check("an agent started from a file is enrolled under its name", sent[0]!.target.actor === "ada" && sent[0]!.target.label === "ada", sent[0]);
  check("and the enrollment names the agent only", !/elsewhere|notes/.test(JSON.stringify(sent[0])), sent[0]);
  const labelled = async (name: string, config?: string) => { sent.length = 0; await start(name, config); return `${sent[0]?.target.actor} ${sent[0]?.target.label}`; };
  // The file that was read decides, however the start is named.
  const cases = { "a file under another name": [await labelled("helper", file), "ada ada"], "a catalog persona": [await labelled("critic"), "socrates critic"],
    "a catalog persona whose own name ends in .md": [await labelled("review.md"), "grace review.md"], "a catalog persona under a name like a file's": [await labelled("notes.md", "critic"), "socrates critic"],
    "a catalog persona given by its path": [await labelled("helper", join(agents, "critic.md")), "socrates critic"], "a catalog persona with an empty config": [await labelled("critic", ""), "socrates critic"] };
  for (const [name, [got, wanted]] of Object.entries(cases)) check(`${name} is enrolled as ${wanted}`, got === wanted, got);
  // The foreground start reads the same two sources: a file, and a catalog entry.
  check("a file and a catalog entry of one name are told apart", agentEnrollmentLabel(root, join(root, "review.md"), "grace") === "grace"
    && agentEnrollmentLabel(root, join(agents, "review.md.md"), "grace") === "review.md", root);
  // The same catalog folder, written another way or reached through a link.
  const cwd = process.cwd(), linked = join(root, "linked");
  symlinkSync(root, linked, "junction");
  process.chdir(root);
  const spellings = { "a dot": [root, `${agents}/./critic.md`], "two slashes": [root, `${root}//.cotal/agents/critic.md`], "a way back": [root, `${agents}/../agents/critic.md`],
    "a relative root": [".", join(".cotal", "agents", "critic.md")], "a relative root and a full path": [".", join(agents, "critic.md")],
    "a linked root": [linked, join(agents, "critic.md")], "a link in the path": [root, join(linked, ".cotal", "agents", "critic.md")] };
  const read = Object.fromEntries(Object.entries(spellings).map(([name, [from, path]]) => [name, agentEnrollmentLabel(from!, path!, "socrates")]));
  process.chdir(join(linked, ".cotal", "agents"));
  read["the bare name, from inside the linked catalog"] = agentEnrollmentLabel(root, "critic.md", "socrates");
  process.chdir(root);
  const outsiders = [join(outside, "critic.md"), join("elsewhere", "critic.md"), join(linked, "elsewhere", "critic.md")].flatMap((path) => [root, ".", linked].map((from) => agentEnrollmentLabel(from, path, "ada")));
  process.chdir(cwd);
  check("a catalog persona is found however its path is written", Object.values(read).every((label) => label === "critic"), read);
  check("a file of the same name outside the catalog never is", outsiders.every((label) => label === "ada"), outsiders);
  symlinkSync(join(outside, "notes.md"), join(agents, "pointer.md"));
  check("a link in the catalog is an entry of it, wherever it points", await labelled("pointer") === "ada pointer", sent[0]);
  check("a catalog persona given by a path with a dot is enrolled as socrates critic", await labelled("helper", `${agents}/./critic.md`) === "socrates critic", sent[0]);
  // Windows drops `no-such-folder/..` before it opens a path, so there that path is the catalog file.
  const missing = join(root, "no-such-root");
  check("a folder that isn't there is not the catalog", agentEnrollmentLabel(missing, join(missing, ".cotal", "agents", "critic.md"), "ada") === "ada", missing);
  const others = [join(agents, "sub", "critic.md"), ...(process.platform === "win32" ? [] : [`${agents}/no-such-folder/../critic.md`]), join(root, ".cotal", "critic.md"), join(agents, "critic"), join(agents, ".md"), join(agents, "   .md")].map((path) => agentEnrollmentLabel(root, path, "ada"));
  check("a file that is no catalog entry never names the agent", others.every((label) => label === "ada"), others);
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells - failed} failed=${failed}`);
process.exit(failed ? 1 : 0);
