/** Keep the latest completed ownership observation for this window. A failed or superseded read
 * cannot replace it, and daemon status replies never supply it. */
export function desktopOwnershipReader(read: () => Promise<Record<string, unknown>>, changed: () => void) {
  let generation = 0;
  let anotherInstallation: boolean | undefined;
  let pending = false;
  async function refresh(): Promise<void> {
    const current = ++generation;
    pending = true;
    try {
      const result = await read().catch(() => undefined);
      if (current !== generation || !result) return;
      const state = (result.ownership as { state?: unknown } | undefined)?.state;
      if (state !== "another-installation" && state !== "same-installation" && state !== "not-recorded") return;
      const other = state === "another-installation";
      if (anotherInstallation === other) return;
      anotherInstallation = other;
      changed();
    } finally { if (current === generation) pending = false; }
  }
  return Object.assign(refresh, { anotherInstallation: () => anotherInstallation, pending: () => pending });
}
