/**
 * The live conformance runner's install guard, offline: a download whose SHA-256 differs from the
 * committed one, an asset with no committed entry, an asset that cannot be fetched and an install
 * command that fails each stop `run.sh` with a nonzero exit, name the harness or asset, and leave
 * the private prefix empty. A good asset installs, so the guard is not a runner that always fails.
 * The assets are local files read through COTAL_LIVE_ASSET_ROOT; nothing uses the network.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

const RUN_SH = resolve(import.meta.dirname, "run.sh");
if (!existsSync(RUN_SH)) throw new Error(`the runner is missing: ${RUN_SH}`);
const ARCH = ({ x64: "x86_64", arm64: "aarch64" } as Record<string, string | undefined>)[process.arch];
if (process.platform !== "linux" || !ARCH) skipSuite("the runner installs Linux assets only");

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const root = mkdtempSync(join(tmpdir(), "cl-guard-"));
let passed = 0;
let failed = 0;
const record = (label: string, ok: boolean, detail: string): void => {
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${label} (${detail})`);
};

const JCODE_KEY = `jcode/v0.99.0/jcode-linux-${ARCH}.tar.gz`;
const UV_KEY = `uv/0.13.15/uv-${ARCH}-unknown-linux-gnu.tar.gz`;
const good = Buffer.from("the pinned bytes");

interface Case { prefix: string; env: NodeJS.ProcessEnv; assets: string; log: () => string; installed: () => string[] }

function makeCase(name: string, checksums: Record<string, string>, files: Record<string, Buffer>): Case {
  const dir = join(root, name);
  const assets = join(dir, "assets");
  const prefix = join(dir, "prefix");
  for (const [key, bytes] of Object.entries(files)) {
    mkdirSync(join(assets, key, ".."), { recursive: true });
    writeFileSync(join(assets, key), bytes);
  }
  mkdirSync(prefix, { recursive: true });
  const sums = join(dir, "checksums.sha256");
  writeFileSync(sums, Object.entries(checksums).map(([key, hash]) => `${hash}  ${key}\n`).join(""));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("COTAL_")) env[k] = v;
  Object.assign(env, { HOME: join(dir, "home"), COTAL_LIVE_PREFIX: prefix, COTAL_LIVE_CHECKSUMS: sums, COTAL_LIVE_ASSET_ROOT: assets, COTAL_LIVE_INSTALL: "1" });
  return {
    prefix, env, assets,
    log: () => (existsSync(join(prefix, "install.log")) ? readFileSync(join(prefix, "install.log"), "utf8") : ""),
    installed: () => [...(existsSync(join(prefix, "bin")) ? readdirSync(join(prefix, "bin")) : []), ...readdirSync(prefix).filter((e) => e !== "bin" && e !== "install.log")],
  };
}

const runScript = (c: Case, args: string[], env: NodeJS.ProcessEnv = c.env) => spawnSync("bash", [RUN_SH, ...args], { env, encoding: "utf8", timeout: 60_000 });
const callFunction = (c: Case, fn: string) => spawnSync("bash", ["-c", 'f=$1; fn=$2; shift 2; source "$f"; "$fn"', "bash", RUN_SH, fn], { env: c.env, encoding: "utf8", timeout: 60_000 });
const err = (r: { stderr: string }) => JSON.stringify(r.stderr.slice(0, 200));
const onPath = (c: Case, bin: string) => spawnSync("/bin/sh", ["-c", `command -v ${bin}`], { env: { PATH: join(c.prefix, "bin") }, encoding: "utf8" }).status === 0;

try {
  const tampered = makeCase("tampered", { [JCODE_KEY]: sha(good) }, { [JCODE_KEY]: Buffer.from("not the pinned bytes") });
  const t = runScript(tampered, ["jcode"]);
  record("tampered-download-refused", t.status === 1 && /install failed: jcode/.test(t.stderr) && tampered.log().includes(`SHA-256 mismatch for ${JCODE_KEY}`) && tampered.installed().length === 0 && !onPath(tampered, "jcode"),
    `exit ${t.status}, named jcode ${/install failed: jcode/.test(t.stderr)}, log names the asset ${tampered.log().includes(JCODE_KEY)}, installed ${JSON.stringify(tampered.installed())}, stderr ${err(t)}`);

  const noEntry = makeCase("no-entry", {}, { [JCODE_KEY]: good });
  const n = runScript(noEntry, ["jcode"]);
  record("asset-without-entry-refused", n.status === 1 && /install failed: jcode/.test(n.stderr) && noEntry.log().includes(`no SHA-256 committed for ${JCODE_KEY}`) && noEntry.installed().length === 0 && !onPath(noEntry, "jcode"),
    `exit ${n.status}, named jcode ${/install failed: jcode/.test(n.stderr)}, installed ${JSON.stringify(noEntry.installed())}, stderr ${err(n)}`);

  const missing = makeCase("missing", { [JCODE_KEY]: sha(good) }, {});
  const m = runScript(missing, ["jcode"]);
  record("unfetchable-asset-refused", m.status === 1 && /install failed: jcode/.test(m.stderr) && missing.log().includes(`download failed for ${JCODE_KEY}`) && missing.installed().length === 0,
    `exit ${m.status}, log names the asset ${missing.log().includes(JCODE_KEY)}, installed ${JSON.stringify(missing.installed())}, stderr ${err(m)}`);

  const uv = makeCase("uv", { [UV_KEY]: sha(good) }, { [UV_KEY]: Buffer.from("not the pinned bytes") });
  const u = callFunction(uv, "install_uv");
  record("tampered-uv-refused", u.status !== 0 && `${u.stdout}${u.stderr}`.includes(`SHA-256 mismatch for ${UV_KEY}`) && uv.installed().length === 0 && !onPath(uv, "uv"),
    `exit ${u.status}, output names the asset ${`${u.stdout}${u.stderr}`.includes(UV_KEY)}, installed ${JSON.stringify(uv.installed())}, stderr ${err(u)}`);

  const failing = makeCase("failing", {}, {});
  const shim = join(failing.prefix, "..", "shim");
  mkdirSync(shim, { recursive: true });
  const calls = join(shim, "calls");
  writeFileSync(join(shim, "npm"), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 1\n`);
  chmodSync(join(shim, "npm"), 0o755);
  const f = runScript(failing, ["codex", "opencode"], { ...failing.env, PATH: `${shim}:${process.env.PATH}` });
  const npmCalls = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0;
  record("failing-install-command-fatal", f.status === 1 && /install failed: codex/.test(f.stderr) && npmCalls === 1 && failing.installed().length === 0 && !/opencode\s+(ok|failed)/.test(f.stdout),
    `exit ${f.status}, named codex ${/install failed: codex/.test(f.stderr)}, install commands run ${npmCalls}, installed ${JSON.stringify(failing.installed())}, stderr ${err(f)}`);

  const tarDir = join(root, "control", "src");
  mkdirSync(tarDir, { recursive: true });
  writeFileSync(join(tarDir, `jcode-linux-${ARCH}`), "#!/bin/sh\necho jcode\n");
  chmodSync(join(tarDir, `jcode-linux-${ARCH}`), 0o755);
  const tarball = join(root, "control", "jcode.tar.gz");
  spawnSync("tar", ["czf", tarball, "-C", tarDir, `jcode-linux-${ARCH}`]);
  const control = makeCase("control", { [JCODE_KEY]: sha(readFileSync(tarball)) }, { [JCODE_KEY]: readFileSync(tarball) });
  control.env.COTAL_LIVE_HARNESSES = "jcode";
  const c = callFunction(control, "install_harnesses");
  const link = join(control.prefix, "bin", "jcode");
  record("verified-asset-installs", c.status === 0 && existsSync(link) && lstatSync(link).isSymbolicLink() && onPath(control, "jcode"),
    `exit ${c.status}, jcode on the prefix bin ${existsSync(link)}, stderr ${err(c)}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
