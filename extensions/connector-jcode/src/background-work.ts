import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A folder with more records than this is not read. Jcode keeps them for finished commands as well. */
const MOST_RECORDS = 2_000;

/** Whether Jcode goes on with a command of this session after its turn. Jcode writes a record of each background command
 *  below the temporary folder, and all Jcode agents of a user share it. A record whose Jcode server is gone says nothing. */
export function jcodeCommandRuns(sessionId: string, folder = join(tmpdir(), "jcode-bg-tasks")): boolean {
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(".status.json")); } catch { return false; }
  return names.length <= MOST_RECORDS && names.some((name) => {
    try {
      const record = JSON.parse(readFileSync(join(folder, name), "utf8")) as { session_id?: unknown; status?: unknown; owner_pid?: unknown } | null;
      return record?.session_id === sessionId && record.status === "running" && typeof record.owner_pid === "number" && process.kill(record.owner_pid, 0);
    } catch { return false; }
  });
}
