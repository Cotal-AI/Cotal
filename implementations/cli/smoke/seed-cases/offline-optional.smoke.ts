import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SEEDED_EXTENSIONS } from "@cotal-ai/workspace";
import { BIN, HOST_ENV, boot, check, cotal, freshCfg, mkdtempSync, readJson, seedDir, track, finishScenario, writeJson } from "./harness.js";

// An ordinary command can continue when npm cannot fetch its recorded optional extension.
// The packed-tarball smoke covers the byte-for-byte proof in explicit update.
const PKG = "@cotal-ai/cmux";
const WARNING = `! Could not fetch ${PKG}. Automatic reconciliation will retry after 60 seconds`;
const REMINDER = `! Still waiting to install ${PKG}. Cotal will try again.`;
const warnedOnce = (stderr: string): boolean => stderr.split(WARNING).length === 2;

function listed(prefix: string): string[] {
  const manifest = readJson(join(prefix, "extensions.json")) as { extensions: { pkg: string }[] };
  return manifest.extensions.map((entry) => entry.pkg);
}

function inodes(prefix: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { pkg } of Object.values(SEEDED_EXTENSIONS)) {
    const path = join(prefix, "node_modules", pkg);
    found[pkg] = existsSync(path) ? lstatSync(path).ino : -1;
  }
  return found;
}

function sameBuiltIns(before: Record<string, number>, prefix: string): boolean {
  const after = inodes(prefix);
  return Object.entries(before).every(([name, ino]) => ino > 0 && after[name] === ino);
}

async function registryPort(request?: RequestListener): Promise<{ port: number; count: () => number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer(request ?? ((_req, res) => res.destroy()));
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the closed port has no address");
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  if (!request) await close();
  return { port: address.port, count: () => connections, close: request ? close : async () => {} };
}

const retryPath = (cfg: string) => join(seedDir(cfg), "operator-fetch.retry");
const expireRetry = (cfg: string) => utimesSync(retryPath(cfg), 1, 1);
const spaceArgs = (name: string) => ["space", "create", name, "--root", track(mkdtempSync(join(tmpdir(), "cotal-offline-space-")))];

async function checkRegistryResponses(cfg: string, prefix: string, stampBefore: string): Promise<void> {
  const silent = await registryPort(() => {});
  const fetchTimeout = 8_000;
  const run = (name: string, port: number) => new Promise<{ status: number; stderr: string }>((resolve) => {
    const env = { ...HOST_ENV, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", npm_config_fetch_timeout: String(fetchTimeout),
      npm_config_fetch_retries: "2", npm_config_fetch_retry_mintimeout: "100", npm_config_fetch_retry_maxtimeout: "200",
      npm_config_registry: `http://127.0.0.1:${port}`, npm_config_cache: track(mkdtempSync(join(tmpdir(), "cotal-registry-cache-"))) };
    execFile(process.execPath, [BIN, ...spaceArgs(name)], { encoding: "utf8", env, timeout: 90_000 },
      (error, _stdout, stderr) => resolve({ status: error ? Number(error.code ?? -1) : 0, stderr }));
  });
  try {
    const before = inodes(prefix);
    const start = Date.now();
    const first = await run("silent", silent.port);
    const elapsed = Date.now() - start;
    const timeoutWarning = `! The npm registry timed out while fetching ${PKG}.`;
    check(`missing optional: silent registry follows npm's ${fetchTimeout}ms request budget and warns once (${elapsed}ms CLI time)`,
      first.status === 0 && silent.count() >= 3 && elapsed >= 3 * fetchTimeout && first.stderr.split(timeoutWarning).length === 2 &&
      !existsSync(retryPath(cfg)) && sameBuiltIns(before, prefix) && readFileSync(join(seedDir(cfg), "stamp.json"), "utf8") === stampBefore, first);
  } finally {
    await silent.close();
  }
  const installed = join(prefix, "node_modules", PKG);
  for (const fault of ["always-503", "always-reset", "once-503", "once-reset", "slow"] as const) {
    rmSync(installed, { recursive: true, force: true });
    let requests = 0;
    const proxy = await registryPort(async (req, res) => {
      try {
        const pathname = new URL(req.url ?? "/", "https://registry.npmjs.org").pathname;
        const first = decodeURIComponent(pathname) === `/${PKG}` && ++requests === 1;
        if (decodeURIComponent(pathname) === `/${PKG}` && (first || fault.startsWith("always-"))) {
          if (fault.endsWith("503")) { res.writeHead(503).end(); return; }
          if (fault.endsWith("reset")) { req.socket.destroy(); return; }
          if (fault === "slow") await delay(5_000);
        }
        const upstream = await fetch(`https://registry.npmjs.org${pathname}`, { signal: AbortSignal.timeout(15_000) });
        if (upstream.headers.get("content-type")) res.setHeader("content-type", upstream.headers.get("content-type")!);
        res.writeHead(upstream.status).end(Buffer.from(await upstream.arrayBuffer()));
      } catch {
        res.writeHead(502).end();
      }
    });
    try {
      const online = await run(fault, proxy.port);
      const common = online.status === 0 && !existsSync(retryPath(cfg));
      if (fault.startsWith("always-")) {
        const warning = `! Could not fetch ${PKG} after npm's registry attempts. Cotal will try again.`;
        check(`missing optional: exhausted ${fault} budget warns and continues without a retry hint`,
          common && requests >= 3 && online.stderr.split(warning).length === 2 && !existsSync(installed) &&
          readFileSync(join(seedDir(cfg), "stamp.json"), "utf8") === stampBefore, { ...online, requests });
      } else {
        check(`missing optional: ${fault === "slow" ? "a registry response held five seconds" : fault} installs without a warning`,
          common && requests >= (fault === "slow" ? 1 : 2) && !online.stderr.includes("! Could not fetch") && !online.stderr.includes("registry timed out") &&
          existsSync(join(installed, "package.json")), { ...online, requests });
      }
    } finally {
      await proxy.close();
    }
  }
}

try {
  const cfg = track(freshCfg());
  const seeded = boot(cfg);
  check("missing optional: the first boot seeds", seeded.status === 0, seeded.stderr.slice(-400));
  const added = cotal(cfg, ["ext", "add", PKG]);
  check("missing optional: the optional extension installs", added.status === 0, added.stderr.slice(-400));
  const root = cotal(cfg, ["ext", "root"]);
  check("missing optional: the prefix path is printed", root.status === 0 && root.stdout.trim().length > 0, root.stderr);
  const prefix = root.stdout.trim();
  const stampPath = join(seedDir(cfg), "stamp.json");
  const cursor = join(seedDir(cfg), "reconcile.cursor.json");
  const before = inodes(prefix);
  const stampBefore = readFileSync(stampPath, "utf8");

  rmSync(join(prefix, "node_modules", "@cotal-ai", "cmux"), { recursive: true, force: true });
  const cache = track(mkdtempSync(join(tmpdir(), "cotal-offline-cache-")));
  const offline = { npm_config_offline: "true", npm_config_cache: cache };
  check("missing optional: the entry stays recorded", listed(prefix).includes(PKG));
  const availability = cotal(cfg, ["update", "--check", "--json"], offline);
  const status = cotal(cfg, ["status", "--json"], offline);
  const updateInventory = JSON.parse(availability.stdout).result?.extensions;
  const statusInventory = JSON.parse(status.stdout).result?.extensions?.items;
  check("missing optional: read-only reports still show the recorded inventory",
    [updateInventory, statusInventory].every((entries) => Array.isArray(entries) &&
      entries.some((entry) => entry.package === "@cotal-ai/web") && entries.some((entry) => entry.package === PKG)),
    { updateInventory, statusInventory });

  const command = cotal(cfg, ["space", "create", "left-out"], offline);
  check("missing optional: the next command warns once and runs",
    command.status === 0 && warnedOnce(command.stderr) && !existsSync(cursor),
    `status ${command.status}\n${command.stderr.slice(-600)}`);
  check("missing optional: the warning does not advance the stamp", readFileSync(stampPath, "utf8") === stampBefore && sameBuiltIns(before, prefix));
  const later = [cotal(cfg, [...spaceArgs("backoff-second"), "--json"], offline), cotal(cfg, spaceArgs("backoff-third"), offline)];
  const outputs = [command, ...later].map(({ stderr }) => stderr).join("\n");
  check("missing optional: one attempt and one warning, then a stderr reminder on each deferred command",
    later.every(({ status, stdout, stderr }) => status === 0 && !stdout.includes(REMINDER) && stderr.split(REMINDER).length === 2) &&
    JSON.parse(later[0]!.stdout).result !== undefined && !command.stderr.includes(REMINDER) &&
    outputs.split(`Reconciling extension ${PKG}@`).length === 2 && warnedOnce(outputs) &&
    readFileSync(stampPath, "utf8") === stampBefore && sameBuiltIns(before, prefix), outputs);
  const explicit = cotal(cfg, ["ext", "seed"], offline);
  check("missing optional: explicit seed bypasses backoff and fails without reporting success",
    explicit.status === 1 && explicit.stderr.includes(`failed to reconcile ${PKG}`) && !warnedOnce(explicit.stderr) &&
    !/connectors reconciled/.test(explicit.stdout) && !existsSync(cursor), explicit);

  const removed = cotal(cfg, ["ext", "remove", PKG], offline);
  check("missing optional: ext remove drops the entry", removed.status === 0 && /removed @cotal-ai\/cmux/.test(removed.stdout) && !listed(prefix).includes(PKG), removed.stderr.slice(-400));

  const restored = cotal(cfg, ["ext", "add", PKG]);
  check("missing optional: the extension is added back for the other shapes", restored.status === 0 && listed(prefix).includes(PKG), restored.stderr.slice(-400));
  expireRetry(cfg);
  const damagedBefore = inodes(prefix);
  rmSync(join(prefix, "node_modules", "@cotal-ai", "cmux", "package.json"), { force: true });
  const damaged = cotal(cfg, ["space", "create", "damaged", "--root", track(mkdtempSync(join(tmpdir(), "cotal-offline-space-")))], offline);
  check("missing optional: a damaged folder warns once and the command runs",
    damaged.status === 0 && warnedOnce(damaged.stderr) && sameBuiltIns(damagedBefore, prefix), damaged.stderr.slice(-600));

  const staleBefore = inodes(prefix);
  expireRetry(cfg);
  const packagePath = join(prefix, "node_modules", "@cotal-ai", "cmux", "package.json");
  if (!existsSync(packagePath)) writeFileSync(packagePath, JSON.stringify({ name: PKG, version: "0.0.0" }));
  else {
    const meta = readJson(packagePath) as { version?: string };
    meta.version = "0.0.0";
    writeJson(packagePath, meta);
  }
  const stale = cotal(cfg, ["space", "create", "stale", "--root", track(mkdtempSync(join(tmpdir(), "cotal-offline-space-")))], offline);
  check("missing optional: a stale copy warns once and the command runs",
    stale.status === 0 && warnedOnce(stale.stderr) && sameBuiltIns(staleBefore, prefix), stale.stderr.slice(-600));

  rmSync(join(prefix, "node_modules", "@cotal-ai", "cmux"), { recursive: true, force: true });
  const closedBefore = inodes(prefix);
  expireRetry(cfg);
  const closed = await registryPort();
  const start = Date.now();
  const unreachable = cotal(cfg, spaceArgs("closed"), { npm_config_registry: `http://127.0.0.1:${closed.port}`, npm_config_cache: cache,
    npm_config_fetch_retry_mintimeout: "100", npm_config_fetch_retry_maxtimeout: "200" });
  const elapsed = Date.now() - start;
  await closed.close();
  check(`missing optional: refused connection warns once and the command runs (${elapsed}ms)`,
    unreachable.status === 0 && elapsed < 45_000 && warnedOnce(unreachable.stderr) && sameBuiltIns(closedBefore, prefix) && !existsSync(cursor),
    `status ${unreachable.status}\n${unreachable.stderr.slice(-600)}`);

  rmSync(retryPath(cfg), { force: true });
  await checkRegistryResponses(cfg, prefix, stampBefore);

  const beforeRepair = inodes(prefix);
  const repairStamp = readFileSync(stampPath, "utf8");
  rmSync(join(prefix, "node_modules", PKG), { recursive: true, force: true });
  const recovery = join(seedDir(cfg), "reconcile.recovery.json");
  writeJson(recovery, {});
  const repair = cotal(cfg, ["ext", "seed", "--repair"], offline);
  const intact = sameBuiltIns(beforeRepair, prefix);
  const recoveryPending = existsSync(recovery);
  const hasCursor = existsSync(cursor);
  const stampUnchanged = readFileSync(stampPath, "utf8") === repairStamp;
  check("missing optional: explicit recovery reports the unavailable operator without replacing verified built-ins",
    repair.status === 1 && repair.stderr.includes(`failed to reconcile ${PKG}`) && intact &&
    recoveryPending && !hasCursor && stampUnchanged, { ...repair, intact, recoveryPending, hasCursor, stampUnchanged });

  writeJson(cursor, { nonce: "missing-optional", package: "web", phase: "copy", failed: "npm install failed: ENOTCACHED" });
  writeJson(recovery, { repairAllSeeded: true });
  const journalled = cotal(cfg, ["ext", "remove", PKG]);
  check("missing optional: ext remove is refused while a recovery journal is pending",
    journalled.status !== 0 && /cotal ext seed --repair/.test(journalled.stderr) && listed(prefix).includes(PKG), journalled.stderr.slice(-400));
} finally {
  finishScenario();
}
