import { existsSync, join, check, cotal, freshCfg, seedDir, manifestPath, readJson, listNames, track, finishScenario } from "./harness.js";

try {
  // ── 2. COTAL_EXT_SEEDING, which older releases set for their seed child, has no effect on an add ──
  {
    const cfg = track(freshCfg());
    listNames(cfg);
    const gen = readJson(join(seedDir(cfg), "stamp.json")).generation;
    cotal(cfg, ["ext", "remove", "@cotal-ai/connector-opencode"]);
    const store = join(seedDir(cfg), "store", gen, "opencode");
    if (existsSync(store)) {
      const added = cotal(cfg, ["ext", "add", store], { COTAL_EXT_SEEDING: "1", COTAL_EXT_SEEDING_PARENT: "1" });
      const entry = readJson(manifestPath(cfg)).extensions.find((e: { pkg: string }) => e.pkg === "@cotal-ai/connector-opencode");
      check("forged env: a forged marker yields a normal operator add (no source:seeded)", added.status === 0 && entry !== undefined && entry.source === undefined, { added, entry });
    } else {
      check("forged env: store payload present", false, store);
    }
  }
} finally {
  finishScenario();
}
