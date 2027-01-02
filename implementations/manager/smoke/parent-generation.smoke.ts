/**
 * The background service asks its Manager to prepare a restart, and takes the attempt back when the Manager
 * refuses. A refused attempt must not stay behind: while the Manager holds one, it refuses every other. The
 * Manager and the parent channel's handler are the shipped ones. No broker. Run with: pnpm smoke:parent-generation
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Manager } from "../src/manager.js";
import { parentGenerationHandler } from "../src/parent-generation.js";

const root = mkdtempSync(join(tmpdir(), "parent-generation-"));
let cells = 0, failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => { cells++; console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
type Reply = { attemptId: string; op: string; ok: boolean; person?: unknown };

try {
  const manager = new Manager({ space: "parent", runtime: "pty", workspaceRoot: root });
  // More agents than an ordinary preparation takes on: it is refused before the Manager closes its fence.
  for (let i = 0; i < 51; i++) manager["agents"].set(`a${i}`, { name: `a${i}`, handle: { status: () => "running" } } as never);
  const replies: Reply[] = [];
  let person: { account: string; owner: string } | undefined = { account: "a", owner: "b" };
  const parent = parentGenerationHandler(manager, (frame) => replies.push(frame as Reply), () => person);
  const ask = async (attemptId: string, op: string) => { await parent({ kind: "machine-generation", attemptId, op }); return replies.at(-1)!; };
  const refused = await ask("first", "prepare");
  const held = manager.preservationAttemptId;
  check("a Manager with more than 50 agents refuses the preparation before it closes its fence", !refused.ok && refused.op === "prepare" && held === undefined, { refused, held });
  const taken = await ask("first", "abort");
  check("the service can take the refused attempt back", taken.ok && taken.op === "abort", taken);
  const next = await ask("second", "hold-workflows");
  check("and a later attempt is not refused for the first one's sake", next.ok && next.op === "hold-workflows", next);
  const known = await ask("third", "inspect");
  person = undefined;
  const unknown = await ask("fourth", "inspect");
  check("a look says who the Manager runs for, and nothing where that isn't known any more", JSON.stringify(known.person) === '{"account":"a","owner":"b"}' && !("person" in unknown), { known, unknown });
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells - failed} failed=${failed}`);
process.exit(failed ? 1 : 0);
