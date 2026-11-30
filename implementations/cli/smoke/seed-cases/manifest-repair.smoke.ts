import { closeSync, fstatSync, openSync } from "node:fs";
import { chmodSync, dirname, join, readFileSync, readdirSync, statSync, writeFileSync, check, cotal, freshCfg, manifestPath, listNames, track, finishScenario } from "./harness.js";

try {
  if (process.getuid && process.getuid() !== 0) {
    const cfg = track(freshCfg());
    listNames(cfg);
    const path = manifestPath(cfg), original = readFileSync(path), stat = statSync(path);
    chmodSync(path, 0);
    try {
      const version = cotal(cfg, ["version", "--json"]);
      const report = JSON.parse(version.stdout);
      check("version preserves the partial read and explains how to restore access", version.status === 4 &&
        report.error?.remedy?.includes("read access") && report.result.reconciliation.instruction === report.error.remedy, version.stdout);
      for (const flag of ["--repair", "--reset"]) {
        const r = cotal(cfg, ["ext", "seed", flag]);
        check(`${flag} leaves the inaccessible inventory in place`, r.status !== 0 && statSync(path).ino === stat.ino &&
          !readdirSync(dirname(path)).some(name => name.startsWith("extensions.json.corrupt.")), r.stderr);
      }
    } finally { chmodSync(path, stat.mode & 0o777); }
    check("restoring read access recovers the intact inventory", original.equals(readFileSync(path)) && cotal(cfg, ["version", "--json"]).status === 0);
  }
  // ── 4. corrupt manifest with connectors still on disk → --repair rebuilds (not "kept removed") ────
  for (const { args, damaged } of [
    { args: ["ext", "seed", "--repair"], damaged: "{ broken" },
    { args: ["ext", "--repair", "seed"], damaged: JSON.stringify({ extensions: [{ pkg: "example-extension", commands: [] }] }) },
    { args: ["ext", "seed", "--repair"], damaged: Buffer.from('{"extensions":[{"pkg":"damaged-\xff","version":"1.0.0","commands":[]}]}', "latin1") },
  ]) {
    const cfg = track(freshCfg());
    listNames(cfg);
    const bytes = typeof damaged === "string" ? Buffer.from(damaged) : damaged;
    writeFileSync(manifestPath(cfg), bytes);
    for (const refused of [["ext", "list", "--plain"], ["ext", "add", "@cotal-ai/tmux"]]) {
      const result = cotal(cfg, refused);
      check(`${refused.join(" ")} names the preserving repair command`, result.status === 1 && result.stdout === "" &&
        result.stderr.includes(manifestPath(cfg)) && /run `cotal ext seed --repair` to preserve the damaged file/.test(result.stderr) &&
        readFileSync(manifestPath(cfg)).equals(bytes), result.stderr);
    }
    const label = Buffer.isBuffer(damaged) ? "repair of invalid UTF-8" : args.join(" ");
    const claude = join(dirname(manifestPath(cfg)), "node_modules", "@cotal-ai", "connector-claude-code", "dist", "index.js");
    const factory = join(dirname(claude), "factory.js");
    const held = openSync(claude, "r");
    const heldFactory = openSync(factory, "r");
    try {
      const rep = cotal(cfg, args);
      check(`on-disk rebuild: ${label} exits 0 over a corrupt manifest`, rep.status === 0, rep.stderr);
      check(`on-disk rebuild: ${label} leaves the open connector entry in place`, fstatSync(held).ino === statSync(claude).ino, rep);
      check(`on-disk rebuild: ${label} leaves the open private factory in place`, fstatSync(heldFactory).ino === statSync(factory).ino, rep);
    } finally { closeSync(heldFactory); closeSync(held); }
    check(`on-disk rebuild: ${label} rebuilds connectors still on disk, not reported removed`, listNames(cfg).length === 6);
    const entries = JSON.parse(readFileSync(manifestPath(cfg), "utf8")).extensions;
    check(`on-disk rebuild: ${label} restores six declared install identities`, entries.length === 6 && entries.every((entry: { installId?: string }) => typeof entry.installId === "string" && entry.installId.length > 0));
    const dir = dirname(manifestPath(cfg));
    const quarantined = readdirSync(dir).filter((name) => name.startsWith("extensions.json.corrupt."));
    check(`on-disk rebuild: ${label} preserves the corrupt manifest in quarantine`, quarantined.length === 1 && readFileSync(join(dir, quarantined[0]!)).equals(bytes));
  }
} finally {
  finishScenario();
}
