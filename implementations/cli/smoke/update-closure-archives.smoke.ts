import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert } from "@cotal-ai/smoke-kit";
import { checkInstalledClosure, ReleaseCheckStopUnconfirmed } from "../src/commands/update-release.js";
import { updateRuntime, type UpdateRuntime } from "../src/commands/update.js";

const counted = countedAssert(assert);
const check: typeof assert = counted.assert;
const name = "@cotal-ai/fixture", version = "2.0.0";
const scoped = "@acme-node_modules/pkg";
const bytes = (pkg: string) => Buffer.from(`fixture archive ${pkg}`);
const sha512 = (body: Buffer) => `sha512-${createHash("sha512").update(body).digest("base64")}`;
const registry = (pkg: string) => ({ version, resolved: `https://registry.example.invalid/${pkg}/-/${version}.tgz`, integrity: sha512(bytes(pkg)) });
const packages = {
  [`node_modules/${name}`]: { ...registry(name), peerDependencies: { peer: "*" }, optionalDependencies: { foreign: "*" } },
  "node_modules/peer": registry("peer"),
  "node_modules/foreign": { ...registry("foreign"), optional: true, os: [process.platform === "linux" ? "darwin" : "linux"] },
  [`node_modules/${scoped}`]: registry(scoped),
};

function saveCachedArchive(project: string, pkg: string, body: Buffer, url = registry(pkg).resolved): void {
  const cache = join(project, ".npm-cache", "_cacache");
  const key = `make-fetch-happen:request-cache:${url}`;
  const integrity = sha512(body);
  const digest = Buffer.from(integrity.slice(7), "base64").toString("hex");
  const bucket = createHash("sha256").update(key).digest("hex");
  const content = join(cache, "content-v2", "sha512", digest.slice(0, 2), digest.slice(2, 4));
  const index = join(cache, "index-v5", bucket.slice(0, 2), bucket.slice(2, 4));
  mkdirSync(content, { recursive: true });
  mkdirSync(index, { recursive: true });
  writeFileSync(join(content, digest.slice(4)), body);
  const entry = JSON.stringify({ key, integrity });
  writeFileSync(join(index, bucket.slice(4)), `\n${createHash("sha1").update(entry).digest("hex")}\t${entry}`);
}

async function exercise(platform: NodeJS.Platform, mode: "pass" | "no-lock" | "link" | "alias" | "alias-wrong-digest" | "wrong-digest" | "wrong-url" | "E404" | "EINTEGRITY" | "optional" | "timeout" | "platform" | "engine" | "unconfirmed") {
  const calls: string[] = [];
  const alias = mode === "alias" || mode === "alias-wrong-digest";
  const peer = alias ? "other-peer" : "peer";
  let project = "", original = "";
  const rt: UpdateRuntime = {
    ...updateRuntime,
    archiveCacheLimitMs: mode === "timeout" ? 50 : undefined,
    extensions: () => [{ pkg: name, version: "1.0.0", provides: [], commands: [] }],
    npmAsync: async (args, _cache, _stopOnSignal, stop) => {
      if (args[0] === "config") return { status: 0, stdout: mode === "engine" ? "true\n" : "false\n", stderr: "" };
      check.ok(args.includes("--ignore-scripts"));
      if (args[0] === "cache") {
        calls.push("archives");
        if (mode === "unconfirmed") return args.includes(`${name}@${version}`)
          ? { status: null, signal: "SIGINT", stdout: "", stderr: "" }
          : { status: null, stopped: true, stopUnconfirmed: true, stdout: "", stderr: "" };
        check.deepEqual(args.slice(2, args.indexOf("--cache")), [`${name}@${version}`, `${peer}@${version}`, `${scoped}@${version}`]);
        check.equal(args[args.indexOf("--cache") + 1], join(project, ".npm-cache"));
        if (mode === "timeout") {
          await new Promise<void>(resolve => stop!.addEventListener("abort", () => resolve(), { once: true }));
          return { status: null, signal: "SIGTERM", stopped: true, stdout: "", stderr: "" };
        }
        const code = mode === "optional" ? "E404" : mode;
        if (code !== "E404" && code !== "EINTEGRITY") for (const pkg of [name, peer, scoped]) {
          const cached = (mode === "wrong-digest" || mode === "alias-wrong-digest") && pkg === peer ? bytes("different peer") : bytes(pkg);
          saveCachedArchive(project, pkg, cached, mode === "wrong-url" && pkg === "peer" ? `${registry(pkg).resolved}.other` : undefined);
        }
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
          ...(mode === "unconfirmed" ? Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`node_modules/extra-${i}`, registry(`extra-${i}`)])) : {}),
          ...(mode === "optional" ? { [`node_modules/${name}`]: { ...registry(name), optionalDependencies: { peer: "*", foreign: "*" } } } : {}),
          "node_modules/peer": mode === "link" ? { link: true, resolved: "../peer" }
            : alias ? { ...registry(peer), name: peer }
            : mode === "platform" ? { ...registry("peer"), os: [process.platform === "linux" ? "darwin" : "linux"] }
            : mode === "optional" ? { ...registry("peer"), optional: true } : packages["node_modules/peer"],
          ...(alias ? { [`node_modules/${peer}`]: registry(peer) } : {}),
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
  if (mode === "unconfirmed") {
    try {
      await check.rejects(run, ReleaseCheckStopUnconfirmed);
      check.deepEqual(calls, ["lock", "archives", "archives"]);
      check.ok(existsSync(project), "the later unconfirmed stop keeps the cache despite the first group's signal");
    } finally { if (project) rmSync(project, { recursive: true, force: true }); }
    return;
  }
  if (mode === "E404" || mode === "EINTEGRITY")
    await check.rejects(run, new RegExp(`installed extension dependency closure is unavailable:.*${mode}.*full install: peer@2\\.0\\.0`, "s"));
  else await run();
  check.deepEqual(calls, platform !== "win32" || mode === "engine" ? ["full install"] : mode === "no-lock" || mode === "link" || mode === "platform"
    ? ["lock", "full install"] : mode === "pass" || mode === "alias" ? ["lock", "archives"] : ["lock", "archives", "full install"], `${platform} ${mode}`);
  check.ok(project && !existsSync(project), "closure scratch was removed");
  console.log(`  ✓ ${platform} ${mode}: ${calls.join(", ")}`);
}

for (const mode of ["pass", "no-lock", "link", "alias", "alias-wrong-digest", "wrong-digest", "wrong-url", "E404", "EINTEGRITY", "optional", "timeout", "platform", "engine", "unconfirmed"] as const) await exercise("win32", mode);
await exercise("linux", "pass");
await exercise("darwin", "pass");

if (["linux", "darwin", "win32"].includes(process.platform)) {
  const tmp = mkdtempSync(join(tmpdir(), "cotal-closure-signal-"));
  try {
    for (const throws of [false, true]) {
      const source = `
        import { syncBuiltinESMExports, createRequire } from 'node:module';
        const fs = createRequire(import.meta.url)('node:fs');
        const original = fs.rmSync;
        fs.rmSync = (path, ...args) => {
          if (${throws} && String(path).includes('cotal-closure-check-')) {
            process.stdout.write('discard threw\\n');
            throw Object.assign(new Error('fixture discard refused'), {code:'EBUSY'});
          }
          return original(path, ...args);
        };
        syncBuiltinESMExports();
        const { checkInstalledClosure } = await import(${JSON.stringify(new URL("../dist/commands/update-release.js", import.meta.url).href)});
        // On Windows the raised signal and an escaped error both end with 1, so an error gets a code of its own.
        try {
          await checkInstalledClosure('2.0.0', new Set(), {
            extensions: () => [{pkg:'@cotal-ai/fixture',version:'1.0.0'}],
            npmAsync: async () => {
              process.emit('SIGINT','SIGINT');
              return {status:null,stopped:true,stdout:'',stderr:''};
            },
          }, 'win32');
          process.exitCode = 77;
        } catch (error) {
          console.error(error);
          process.exitCode = 3;
        }
      `;
      const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], { env: { ...ambient, TMPDIR: tmp, TMP: tmp, TEMP: tmp }, encoding: "utf8", timeout: 15_000 });
      if (throws) check.match(result.stdout, /discard threw/, "the discard error was reached");
      check.equal(result.stderr, "", "no error escaped");
      check.ok(process.platform === "win32" ? result.status === 1 || result.status === 130 : result.signal === "SIGINT" || result.status === 130, result.error?.message ?? result.stderr);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
console.log(`COTAL_SMOKE_SENTINEL cells=${counted.cells()} passed=${counted.cells()} failed=0`);
