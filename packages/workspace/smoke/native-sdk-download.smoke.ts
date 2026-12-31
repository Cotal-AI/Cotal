/**
 * The native build's Node SDK download: tried again only when no answer came back, at most three times, two seconds apart.
 *
 * Each row runs the unchanged scripts/build-native.mjs from a copy whose pinned headers digest is that of the fake bytes, so
 * the shipped pin and URL stay as they are. A preload makes the run a macOS one, which fetches the headers alone, replaces
 * `fetch` with a scripted answer that logs the URL, and logs the two-second retry wait instead of sleeping it. A fake `tar`
 * alone on PATH logs that the download finished and stops the build there. Predictions: native-sdk-download.predictions.md.
 *
 * Run: pnpm smoke:workspace-native-sdk-download
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") skipSuite("the fake tar is a POSIX shell script");

const { check, finish } = createSuite();
const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
const tree = mkdtempSync(join(tmpdir(), "cotal-workspace-sdk-"));
try {
  const source = join(tree, "workspace");
  cpSync(join(pkgRoot, "scripts"), join(source, "scripts"), { recursive: true });
  mkdirSync(join(source, "native"));
  const pin = JSON.parse(readFileSync(join(pkgRoot, "native", "node-sdk.json"), "utf8"));
  writeFileSync(join(source, "native", "node-sdk.json"), JSON.stringify({ ...pin, headers: createHash("sha256").update("headers").digest("hex") }));
  const bin = join(tree, "bin");
  mkdirSync(bin);
  const log = join(tree, "log");
  writeFileSync(join(bin, "tar"), `#!/bin/sh\necho tar >> ${JSON.stringify(log)}\nexit 3\n`);
  chmodSync(join(bin, "tar"), 0o755);
  const preload = join(tree, "preload.mjs");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
Object.defineProperty(process, "platform", { value: "darwin" });
const log = process.env.SDK_LOG;
const plan = JSON.parse(process.env.SDK_FETCH_PLAN);
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
let calls = 0;
globalThis.fetch = async (url) => {
  appendFileSync(log, "fetch " + url + "\\n");
  const step = plan[calls++];
  if (step === "refused") throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }) });
  if (step === "timeout") throw timeout();
  if (step === "body-timeout") return new Response(new ReadableStream({ start(controller) { controller.error(timeout()); } }));
  if (step === "404") return new Response("not found", { status: 404 });
  if (step === "wrong") return new Response("other bytes");
  return new Response("headers");
};
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 2000) return realSetTimeout(fn, ms, ...args);
  appendFileSync(log, "wait " + ms + "\\n");
  return realSetTimeout(fn, 0, ...args);
};
`);
  const url = `https://nodejs.org/dist/v${pin.version}/node-v${pin.version}-headers.tar.gz`;
  const run = (plan: string[]) => {
    rmSync(log, { force: true });
    const child = spawnSync(process.execPath, ["--import", preload, join(source, "scripts", "build-native.mjs")], {
      cwd: source, encoding: "utf8", timeout: 30_000,
      env: { PATH: bin, TMPDIR: tree, SDK_LOG: log, SDK_FETCH_PLAN: JSON.stringify(plan) },
    });
    const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    const fetched = lines.filter((line) => line.startsWith("fetch "));
    return {
      status: child.status, stderr: child.stderr,
      fetches: fetched.length, shippedUrl: fetched.every((line) => line === `fetch ${url}`),
      waits: lines.filter((line) => line.startsWith("wait ")).map((line) => line.slice(5)).join(","),
      tar: lines.includes("tar"),
    };
  };
  const rows: { name: string; plan: string[]; fetches: number; waits: string; tar: boolean; says?: string[] }[] = [
    { name: "refused twice, then answered", plan: ["refused", "refused", "ok"], fetches: 3, waits: "2000,2000", tar: true },
    { name: "a timeout, then answered", plan: ["timeout", "ok"], fetches: 2, waits: "2000", tar: true },
    { name: "a timeout while the body is read, then answered", plan: ["body-timeout", "ok"], fetches: 2, waits: "2000", tar: true },
    { name: "no answer three times", plan: ["refused", "refused", "refused"], fetches: 3, waits: "2000,2000", tar: false,
      says: [`Node SDK download failed after 3 attempts: node-v${pin.version}-headers.tar.gz`, "connect ECONNREFUSED 127.0.0.1:443"] },
    { name: "a 404", plan: ["404"], fetches: 1, waits: "", tar: false, says: ["Node SDK download failed: 404"] },
    { name: "a checksum mismatch", plan: ["wrong"], fetches: 1, waits: "", tar: false, says: [`Node SDK checksum mismatch: node-v${pin.version}-headers.tar.gz`] },
  ];
  for (const row of rows) {
    const seen = run(row.plan);
    check(`${row.name}: ${row.fetches} fetch(es) of the shipped URL, waits [${row.waits}], ${row.tar ? "the build goes on" : "the build stops"}`,
      seen.status !== 0 && seen.fetches === row.fetches && seen.shippedUrl && seen.waits === row.waits && seen.tar === row.tar &&
        (row.says ?? []).every((text) => seen.stderr.includes(text)),
      seen);
  }
} finally {
  rmSync(tree, { recursive: true, force: true });
}
finish();
