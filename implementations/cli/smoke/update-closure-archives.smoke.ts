import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countedAssert } from "@cotal-ai/smoke-kit";
import { checkInstalledClosure } from "../src/commands/update-release.js";
import { updateRuntime, type UpdateRuntime } from "../src/commands/update.js";

const counted = countedAssert(assert);
const check: typeof assert = counted.assert;
const name = "@cotal-ai/fixture", version = "2.0.0";
const registry = (pkg: string) => ({ version, resolved: `https://registry.example.invalid/${pkg}/-/${version}.tgz`, integrity: "sha512-AQ==" });
const packages = {
  [`node_modules/${name}`]: { ...registry(name), peerDependencies: { peer: "*" }, optionalDependencies: { foreign: "*" } },
  "node_modules/peer": registry("peer"),
  "node_modules/foreign": { ...registry("foreign"), optional: true, os: [process.platform === "linux" ? "darwin" : "linux"] },
  "node_modules/hoisted": registry("hoisted"),
};

async function exercise(platform: NodeJS.Platform, mode: "pass" | "no-lock" | "link" | "E404" | "EINTEGRITY" | "optional" | "timeout") {
  const calls: string[] = [];
  let project = "", original = "";
  const rt: UpdateRuntime = {
    ...updateRuntime,
    archiveCacheLimitMs: mode === "timeout" ? 50 : undefined,
    extensions: () => [{ pkg: name, version: "1.0.0", provides: [], commands: [] }],
    npmAsync: async (args, _cache, _stopOnSignal, stop) => {
      check.ok(args.includes("--ignore-scripts"));
      if (args[0] === "cache") {
        calls.push("archives");
        check.deepEqual(args.slice(2, args.indexOf("--cache")), [`${name}@${version}`, `peer@${version}`, `hoisted@${version}`]);
        check.equal(args[args.indexOf("--cache") + 1], join(project, ".npm-cache"));
        if (mode === "timeout") {
          await new Promise<void>(resolve => stop!.addEventListener("abort", () => resolve(), { once: true }));
          return { status: null, signal: "SIGTERM", stopped: true, stdout: "", stderr: "" };
        }
        const code = mode === "optional" ? "E404" : mode;
        return code === "E404" || code === "EINTEGRITY"
          ? { status: 1, stdout: JSON.stringify({ error: { code } }), stderr: `npm error code ${code}` }
          : { status: 0, stdout: "", stderr: "" };
      }
      project = args[args.indexOf("--prefix") + 1]!;
      if (args.includes("--package-lock-only")) {
        calls.push("lock");
        const manifest = join(project, "package.json");
        original = readFileSync(manifest, "utf8");
        writeFileSync(manifest, "{}");
        if (mode !== "no-lock") writeFileSync(join(project, "package-lock.json"), JSON.stringify({ packages: {
          ...packages,
          ...(mode === "optional" ? { [`node_modules/${name}`]: { ...registry(name), optionalDependencies: { peer: "*", foreign: "*" } } } : {}),
          "node_modules/peer": mode === "link" ? { link: true, resolved: "../peer" }
            : mode === "optional" ? { ...registry("peer"), optional: true } : packages["node_modules/peer"],
        } }));
      } else {
        calls.push("full install");
        check.ok(args.includes("--package-lock=false"));
        check.ok(!existsSync(join(project, "package-lock.json")));
        if (original) check.equal(readFileSync(join(project, "package.json"), "utf8"), original);
        if (mode === "E404" || mode === "EINTEGRITY") return {
          status: 1, stdout: JSON.stringify({ error: { code: mode } }), stderr: `npm error code ${mode}\nnpm error full install: peer@${version}`,
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  const run = () => checkInstalledClosure(version, new Set(["cotal-ai"]), rt, platform);
  if (mode === "E404" || mode === "EINTEGRITY")
    await check.rejects(run, new RegExp(`installed extension dependency closure is unavailable:.*${mode}.*full install: peer@2\\.0\\.0`, "s"));
  else await run();
  check.deepEqual(calls, platform !== "win32" ? ["full install"] : mode === "no-lock" || mode === "link"
    ? ["lock", "full install"] : mode === "pass" ? ["lock", "archives"] : ["lock", "archives", "full install"], `${platform} ${mode}`);
  check.ok(project && !existsSync(project), "closure scratch was removed");
  console.log(`  ✓ ${platform} ${mode}: ${calls.join(", ")}`);
}

for (const mode of ["pass", "no-lock", "link", "E404", "EINTEGRITY", "optional", "timeout"] as const) await exercise("win32", mode);
await exercise("linux", "pass");
await exercise("darwin", "pass");
console.log(`COTAL_SMOKE_SENTINEL cells=${counted.cells()} passed=${counted.cells()} failed=0`);
