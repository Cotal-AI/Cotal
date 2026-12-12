import type { createHostedManagers } from "../../daemon/manager.js";

type Managers = ReturnType<typeof createHostedManagers>;

/** The space's Manager starts and then answers one status read. */
export async function startsAndAnswers(managers: Managers, space: string): Promise<{ ok: boolean; detail: unknown }> {
  try {
    const started = await managers.start(space);
    if (started.state !== "answering") return { ok: false, detail: started };
    const read = await managers.refresh(space);
    return { ok: read.state === "answering", detail: read };
  } catch (error) {
    return { ok: false, detail: { code: (error as { code?: string }).code, message: (error as Error).message } };
  }
}

/** Retries {@link startsAndAnswers} until it holds or the time runs out. */
export async function startsAndAnswersWithin(managers: Managers, space: string, ms: number): Promise<{ ok: boolean; detail: unknown }> {
  const end = performance.now() + ms;
  let last = await startsAndAnswers(managers, space);
  while (!last.ok && performance.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 500));
    last = await startsAndAnswers(managers, space);
  }
  return last;
}

/** The start is refused as a pending transition, and as nothing else. */
export function refusedAsPending(managers: Managers, space: string): Promise<boolean> {
  return managers.start(space).then(() => false, (error: { code?: string }) => error.code === "GENERATION_PENDING");
}
