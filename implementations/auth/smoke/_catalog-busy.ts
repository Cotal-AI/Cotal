import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";

/** Exercise a brief hold and a persistent one on the real preparation path. All other renames proceed. */
export async function checkBusyCatalog(cache: string, prepare: () => Promise<unknown>, requests: () => number, applies: () => number): Promise<void> {
  const original = fs.renameSync;
  for (const phase of ["brief", "before-apply", "after-apply"] as const) {
    // Force a new snapshot so the same refresh must save twice: before and after the consumer runs.
    const prior = JSON.parse(fs.readFileSync(cache, "utf8"));
    const account = Object.values(prior.accounts)[0] as { etag?: string };
    delete account.etag;
    const before = JSON.stringify(prior);
    fs.writeFileSync(cache, before);
    const fetched = requests(), applied = applies();
    let attempts = 0;
    const fault = mock.method(fs, "renameSync", (src: string, dst: string) => {
      if (dst === cache) {
        attempts++;
        if (phase === "before-apply" || (phase === "brief" ? attempts === 1 : attempts > 1))
          throw Object.assign(new Error("fixture cache busy"), { code: "EBUSY", syscall: "rename", dest: dst });
      }
      return original(src, dst);
    });
    syncBuiltinESMExports();
    try {
      if (phase === "brief") await prepare();
      else await assert.rejects(prepare, { code: "OPERATION_FAILED", native: { code: "EBUSY" } });
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(requests() - fetched, 1);
    assert.equal(applies() - applied, phase === "before-apply" ? 0 : 1);
    assert.equal(attempts, phase === "before-apply" ? 2 : 3);
    if (phase === "before-apply") assert.equal(fs.readFileSync(cache, "utf8"), before);
    else {
      const saved = JSON.parse(fs.readFileSync(cache, "utf8"));
      assert.equal((Object.values(saved.accounts)[0] as { applied: boolean }).applied, phase === "brief");
    }
  }
}
