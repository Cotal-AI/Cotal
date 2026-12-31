import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshAgent } from "@cotal-ai/connector-core";

/** A folder with more records than this is not read. Jcode keeps them for finished commands as well. */
const MOST_RECORDS = 2_000;

/** Whether Jcode goes on with a command of this session after its turn. Jcode writes a record of each background command
 *  below the temporary folder, and all Jcode agents of a user share it. A record whose Jcode server is gone says nothing. */
export const jcodeCommandRuns = (sessionId: string): boolean => commandRuns(sessionId, () => true);

/** Whether Jcode begins another turn by itself when such a command ends. The model asks for that with `wake`. */
const jcodeCommandWakes = (sessionId: string): boolean => commandRuns(sessionId, (record) => record.wake === true);

/** What a turn that ends now means for the run turns it was shown: `kept` when Jcode begins another by itself. */
export const jcodeTurnEnd = (agent: Pick<MeshAgent, "shownTurns">, sessionId: string | undefined): "kept" | undefined =>
  sessionId !== undefined && agent.shownTurns().length > 0 && jcodeCommandWakes(sessionId) ? "kept" : undefined;

function commandRuns(sessionId: string, counts: (record: { wake?: unknown }) => boolean): boolean {
  const folder = join(tmpdir(), "jcode-bg-tasks");
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(".status.json")); } catch { return false; }
  return names.length <= MOST_RECORDS && names.some((name) => {
    try {
      const record = JSON.parse(readFileSync(join(folder, name), "utf8")) as { session_id?: unknown; status?: unknown; owner_pid?: unknown; wake?: unknown } | null;
      return record?.session_id === sessionId && record.status === "running" && typeof record.owner_pid === "number" && counts(record) && process.kill(record.owner_pid, 0);
    } catch { return false; }
  });
}
