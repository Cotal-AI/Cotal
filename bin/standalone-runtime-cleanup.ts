import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, assertCotalHomeWriteProtection, connectorHolderDead, homeCotalDir, readLocalRecordSource, type ConnectorHolder } from "@cotal-ai/workspace";
import { checkDir, ensureDir } from "./daemon/endpoint.js";

export function standaloneRuntimeStore(home: string): string {
  checkDir(home);
  const daemon = join(home, "daemon"), store = join(daemon, "app-manager-runtimes");
  ensureDir(daemon);
  ensureDir(store);
  return store;
}

/** Caller holds the standalone preparation lock. A living Manager holds the root while reserving seats. */
export function cleanStandaloneCopies(store: string): void {
  try {
    checkDir(store);
    for (const name of readdirSync(store)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const root = join(store, name);
      try {
        checkDir(root);
        if (readLocalRecordSource(join(root, "standalone.json"), 128, true)?.toString() !== '{"v":1}\n') continue;
        const holders = readdirSync(root).filter(file => file.startsWith("standalone-hold-"));
        if (holders.some(name => {
          const bytes = readLocalRecordSource(join(root, name), 8192, true);
          if (!bytes) return true;
          const holder: ConnectorHolder = JSON.parse(bytes.toString());
          return holder.v !== 1 || holder.manager !== "standalone" || !connectorHolderDead(holder);
        })) continue;
        rmSync(root, { recursive: true });
      } catch { /* An unreadable holder or copy is retained. */ }
    }
  } catch { /* Collection is optional. */ }
}

export function collectStandaloneRuntimes(): void {
  if (process.platform !== "linux") return;
  try {
    assertCotalHomeWriteProtection();
    const home = realpathSync(homeCotalDir());
    const store = join(home, "daemon", "app-manager-runtimes");
    if (!lstatSync(store, { throwIfNoEntry: false })) return;
    checkDir(home);
    checkDir(join(home, "daemon"));
    checkDir(store);
    const lock = acquireLock(join(store, ".standalone.lock"), { waitMs: 0 });
    try { cleanStandaloneCopies(store); } finally { lock.release(); }
  } catch { /* Do not delay an update for runtime collection. */ }
}
