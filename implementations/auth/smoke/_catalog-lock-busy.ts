import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import { acquireLock } from "@cotal-ai/workspace";

/** A transient busy link must still acquire the real lock, including waiting for an existing owner. */
export async function checkBusyCatalogLock(dir: string, prepare: () => Promise<unknown>, requests: () => number): Promise<void> {
  const path = join(dir, "space-catalogs.lock"), link = fs.linkSync;
  for (const mode of ["persistent", "brief", "denied"] as const) {
    const before = requests();
    const held = mode === "brief" ? acquireLock(path) : undefined;
    let attempts = 0, sawHolder = false;
    const fault = mock.method(fs, "linkSync", (src: string, dst: string) => {
      if (dst === path) {
        attempts++;
        if (mode === "denied" || mode === "persistent" || attempts === 1)
          throw Object.assign(new Error("fixture"), { code: mode === "denied" ? "EACCES" : "EBUSY", syscall: "link", dest: dst });
        if (held && !sawHolder) {
          sawHolder = fs.existsSync(path) && requests() === before;
          setImmediate(() => held.release()); // this attempt still gets EEXIST
        }
      }
      return link(src, dst);
    });
    syncBuiltinESMExports();
    try {
      if (mode === "brief") {
        await prepare();
        assert.ok(sawHolder && attempts >= 3);
        assert.equal(requests(), before + 1);
      } else {
        await assert.rejects(prepare, mode === "persistent" ? { code: "DEPENDENCY_UNAVAILABLE", native: { code: "EBUSY" } } : { code: "EACCES" });
        assert.equal(attempts, mode === "persistent" ? 2 : 1);
        assert.equal(requests(), before);
      }
    } finally { fault.mock.restore(); syncBuiltinESMExports(); held?.release(); }
    assert.ok(!fs.existsSync(path));
  }
}
