import type { AppUpdate, AutomaticUpdatePreference } from "./app-update";

/**
 * While an update waits and the last read of the automatic update preference failed, read it again, one read at
 * a time. An unreadable preference never counts as on: an automatic attempt follows only a read that just
 * answered on, through the page's own guards.
 */
export function preferenceRetry(host: {
  preference: () => AutomaticUpdatePreference;
  update: () => AppUpdate | undefined;
  occupied: () => boolean;
  read: () => Promise<void>;
  apply: () => Promise<void>;
}): () => Promise<void> {
  let reading = false;
  return async () => {
    const update = host.update();
    if (reading || host.preference() !== "unreadable" || host.occupied()) return;
    if (!update?.version || update.moveRequired || !["available", "ready"].includes(update.phase)) return;
    reading = true;
    try { await host.read(); } finally { reading = false; }
    if (host.preference() === true) await host.apply();
  };
}
