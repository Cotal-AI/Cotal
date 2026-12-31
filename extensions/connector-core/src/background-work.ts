/** Work that an agent left running outside a turn, as its harness reports it. It ends with the agent's process.
 *  `unknown` when the harness does not say. */
export type BackgroundWork = "none" | "command" | "task" | "unknown";

/** A harness that is slow to answer must not use up the time a caller gives the whole sleep. */
const ASK_MS = 2_000;

/** Ask a harness what the agent left running. An error, an unreadable answer and none in time all say nothing. */
export async function askBackgroundWork(ask: () => Promise<BackgroundWork>): Promise<BackgroundWork> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<BackgroundWork>((resolve) => { timer = setTimeout(() => resolve("unknown"), ASK_MS); });
  try { return await Promise.race([ask(), late]); }
  catch { return "unknown"; }
  finally { clearTimeout(timer); }
}

/** Why the agent does not sleep, in the words the Manager knows from every connector. */
export function backgroundWorkRefusal(work: BackgroundWork): string | undefined {
  return work === "command" || work === "task" ? `a background ${work} is running` : undefined;
}
