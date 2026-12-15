import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { acquireLock, processStartToken } from "@cotal-ai/workspace";
import { BIN, HOST_ENV, REPO, check, existsSync, finishScenario, freshCfg, join, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, seedGeneration, spawn, spawnSync, tmpdir, track, writeFileSync } from "./harness.js";

// An official extension the operator added with `cotal ext add` sits behind the CLI, as after the desktop
// app's updater or a bare package install replaced the CLI without a reconcile. `cotal acp` declares
// reads, so the start gate skips it and only its own load can heal the extension. Both layouts use the
// real detector: the bundled leg writes desktop-runtime.json where isBundledDesktopRuntime() walks up
// from the workspace package, and the plain leg has none.
//
// Every CLI call is a synchronous child, which blocks this process's event loop, so the fixture registry
// runs in a child process of its own (the shape update-unstarted.smoke.ts uses) and logs each request
// path to a file this process reads between calls.
const PKG = "@cotal-ai/acp";
// Beside the workspace package, the first folder the detector looks in, so it never touches the marker
// that operator-pinned.smoke.ts writes at the repository root while this file runs in parallel with it.
const MARKER = join(REPO, "packages", "workspace", "desktop-runtime.json");
const LIMIT_MS = 90_000;

function fixtureArchives(root: string, versions: readonly string[]): Record<string, { file: string; integrity: string }> {
  const archives: Record<string, { file: string; integrity: string }> = {};
  for (const version of versions) {
    const dir = join(root, version, "package");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PKG, version, type: "module", main: "index.mjs", peerDependencies: { "@cotal-ai/core": "*" } }));
    writeFileSync(join(dir, "index.mjs"), `import { registry } from "@cotal-ai/core";
registry.register({ kind: "command", name: "acp", summary: "fixture ACP agent", reads: true, prepareMeshTarget: false, run() { process.stdout.write("ACP-FIXTURE ${version}\\n"); } });
`);
    const file = join(root, `${version}.tgz`);
    const packed = spawnSync("tar", ["-czf", file, "-C", join(root, version), "package"]);
    if (packed.status !== 0) throw new Error(`tar failed: ${String(packed.stderr)}`);
    archives[version] = { file, integrity: `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}` };
  }
  return archives;
}

/** The fixture package's registry, in a child process. It serves only this package and answers 404 to every other name. */
async function startRegistry(root: string, latest: string, archives: Record<string, { file: string; integrity: string }>): Promise<{ origin: string; log: () => string[]; stop: () => void }> {
  const log = join(root, "requests.log");
  writeFileSync(log, "");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createServer } from "node:http";
    import { appendFileSync, readFileSync } from "node:fs";
    const [log, latest, spec] = process.argv.slice(1);
    const archives = JSON.parse(spec);
    let origin = "";
    const server = createServer((req, res) => {
      const path = decodeURIComponent(req.url ?? "/");
      appendFileSync(log, path + "\\n");
      const tarball = /^\\/@cotal-ai\\/acp\\/-\\/acp-(.+)\\.tgz$/.exec(path);
      if (path === "/${PKG}") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ name: "${PKG}", "dist-tags": { latest }, versions: Object.fromEntries(Object.entries(archives).map(([version, a]) => [version, {
          name: "${PKG}", version, peerDependencies: { "@cotal-ai/core": "*" },
          dist: { tarball: origin + "/${PKG}/-/acp-" + version + ".tgz", integrity: a.integrity },
        }])) }));
      } else if (tarball && archives[tarball[1]]) {
        res.end(readFileSync(archives[tarball[1]].file));
      } else {
        res.writeHead(404).end("{}");
      }
    });
    server.listen(0, "127.0.0.1", () => { origin = "http://127.0.0.1:" + server.address().port; process.send(origin); });
    process.on("disconnect", () => { server.close(); process.exit(0); });
  `, log, latest, JSON.stringify(archives)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const origin = await new Promise<string>((resolve, reject) => {
    child.once("message", (message) => resolve(message as string));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`fixture registry exited ${code}`)));
  });
  return { origin, log: () => readFileSync(log, "utf8").split("\n").filter(Boolean), stop: () => { child.kill("SIGKILL"); } };
}

/** A port nothing listens on: connections are refused at once. */
async function closedRegistry(): Promise<string> {
  const { createServer } = await import("node:http");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

type Ran = { status: number; stdout: string; stderr: string; elapsed: number; timedOut: boolean };

/** One CLI child in a private home. It is killed at the limit and reports that, instead of hanging the cell. */
function run(cfg: string, args: string[], env: Record<string, string> = {}, limit = LIMIT_MS): Ran {
  const begun = Date.now();
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: limit, killSignal: "SIGKILL",
    env: { ...HOST_ENV, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...env } });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", elapsed: Date.now() - begun, timedOut: r.error !== undefined && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" };
}

/** A Cotal update that is restoring, held the way the real one holds it: this process owns the closure lock and the
 *  recovery record names it as owner. A held lock needs no event loop, so it stays held while this cell's synchronous
 *  children run. `restoring` is the phase whose wait is short (the closure refuses after 2 s); an update that is still
 *  replacing makes a start wait up to 120 s. */
function restoringUpdate(generation: string): () => void {
  const home = HOST_ENV.COTAL_HOME!;
  const lock = acquireLock(join(home, ".update-closure.lock"), { label: "fixture update", waitMs: 0 });
  const record = join(home, "update-recovery.json");
  writeFileSync(record, `${JSON.stringify({ v: 1, previous: generation, target: generation, installed: generation, phase: "restoring",
    owner: { pid: process.pid, start: processStartToken(process.pid) ?? "", nonce: lock.nonce }, reason: "fixture restore in progress", recordedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  return () => { rmSync(record, { force: true }); lock.release(); };
}

try {
  const generation = seedGeneration();
  const [major, minor, patch] = generation.split(".").map(Number) as [number, number, number];
  const behind = "0.0.1";
  const ahead = `${major}.${minor}.${patch + 2}`;
  const fixtureRoot = track(mkdtempSync(join(tmpdir(), "cotal-acp-fixture-")));
  const registry = await startRegistry(fixtureRoot, generation, fixtureArchives(fixtureRoot, [behind, generation, ahead]));
  const closed = await closedRegistry();
  const emptyCache = track(mkdtempSync(join(tmpdir(), "cotal-acp-empty-cache-")));
  const via = (origin: string, cache?: string): Record<string, string> => ({
    npm_config_registry: origin, npm_config_fetch_retries: "1", npm_config_fetch_retry_mintimeout: "100", npm_config_fetch_retry_maxtimeout: "200",
    ...(cache ? { npm_config_cache: cache } : {}),
  });
  try {
    for (const layout of ["plain", "bundled"] as const) {
      const cfg = track(freshCfg());
      // The first boot seeds the built-ins from the public registry, as every seed case does; it gets a longer limit.
      const booted = run(cfg, ["ext", "remove", "@fixture/absent"], {}, 300_000);
      const prefix = run(cfg, ["ext", "root"]).stdout.trim();
      const manifest = join(prefix, "extensions.json");
      const installed = join(prefix, "node_modules", "@cotal-ai", "acp");
      const recorded = (): string | undefined => (JSON.parse(readFileSync(manifest, "utf8")) as { extensions: { pkg: string; version: string }[] }).extensions.find((e) => e.pkg === PKG)?.version;
      const onDisk = (): string | undefined => existsSync(join(installed, "package.json")) ? (JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { version: string }).version : undefined;
      const snapshot = (): string => [manifest, join(prefix, "package-lock.json"), join(installed, "package.json")].map((file) => readFileSync(file, "utf8")).concat(readdirSync(installed).sort().join(",")).join("\n");
      // Stdin is /dev/null, not a terminal, and the client reads protocol bytes on stdout.
      const start = (env: Record<string, string>, args: string[] = ["acp"]): Ran => {
        if (layout === "bundled") writeFileSync(MARKER, "{}\n");
        try {
          return run(cfg, args, env);
        } finally {
          if (layout === "bundled") rmSync(MARKER, { force: true });
        }
      };
      const line = (version: string) => `ACP-FIXTURE ${version}\n`;

      const added = run(cfg, ["ext", "add", `${PKG}@${behind}`], via(registry.origin));
      check(`acp heal ${layout}: the extension is installed behind the CLI (${behind}, CLI ${generation})`,
        booted.status === 0 && added.status === 0 && recorded() === behind && onDisk() === behind,
        { boot: booted.stderr.slice(-300), added, requests: registry.log() });

      const before = snapshot();
      const who = layout === "bundled" ? "this Cotal app runs" : "this cotal is";
      const tried = (reason: string): string => `${PKG} is ${behind} and ${who} ${generation}. Cotal tried to bring ${PKG} up to ${generation} and ${reason}`;
      const offline = start(via(closed, emptyCache));
      check(`acp heal ${layout}: no network ends in a refusal after ${offline.elapsed}ms with nothing on stdout`,
        offline.status === 1 && !offline.timedOut && offline.stdout === "", offline);
      check(`acp heal ${layout}: no network is refused with the could-not text, after the reconcile's own warning`,
        offline.stderr.includes(`${tried("could not (see the line above). Run the command again once that is fixed.")}`) &&
        offline.stderr.indexOf("Could not reconcile") >= 0 && offline.stderr.indexOf("Could not reconcile") < offline.stderr.indexOf("Cotal tried to bring"), offline.stderr);
      check(`acp heal ${layout}: no network moves nothing on disk`, snapshot() === before);

      // A start that does not run the reconcile (a dry run, or the gate's skip by environment) on an extension that is behind.
      // The plain layout keeps its old text and fix. The app layout says what the command does not do. Nothing moves either way.
      const seenSkip = registry.log().length;
      const plainSkew = [`${PKG} is ${behind} and this cotal is ${generation} - run \``, "update --self` to reconcile this installation"];
      const dry = start(via(registry.origin), ["acp", "--dry-run"]);
      check(`acp heal ${layout}: a dry run behind the CLI is refused without reconciling, with nothing on stdout`,
        dry.status === 1 && !dry.timedOut && dry.stdout === "" && (layout === "bundled"
          ? dry.stderr.includes(`${PKG} is ${behind} and this Cotal app runs ${generation}. A dry run does not update extensions; run it without the dry run to bring ${PKG} up to ${generation}.`)
          : plainSkew.every((part) => dry.stderr.includes(part))) && snapshot() === before, dry);
      const skipped = start({ ...via(registry.origin), COTAL_SKIP_CONNECTOR_SEED: "1" });
      check(`acp heal ${layout}: the environment skip behind the CLI is refused without reconciling, with nothing on stdout`,
        skipped.status === 1 && !skipped.timedOut && skipped.stdout === "" && (layout === "bundled"
          ? skipped.stderr.includes(`${PKG} is ${behind} and this Cotal app runs ${generation}. This command does not update extensions, so it cannot start.`)
          : plainSkew.every((part) => skipped.stderr.includes(part))) && snapshot() === before && registry.log().length === seenSkip, skipped);

      // An update that is restoring: the start waits its short bound, says so on stderr, and is refused as stopped.
      const recordPath = join(HOST_ENV.COTAL_HOME!, "update-recovery.json");
      const seen = registry.log().length;
      const release = restoringUpdate(generation);
      let held: Ran, recordBytes: string;
      try {
        recordBytes = readFileSync(recordPath, "utf8");
        held = start(via(registry.origin));
        console.log(`  acp heal ${layout}: the start during a restoring update ended after ${held.elapsed}ms`);
        check(`acp heal ${layout}: an update in progress refuses with the stopped text, one full stop, nothing on stdout`,
          held.status === 1 && !held.timedOut && held.stdout === "" &&
          held.stderr.includes(`${tried("was stopped: an update is in progress, retry in a minute.")}`) && !held.stderr.includes("minute.."), held);
        check(`acp heal ${layout}: an update in progress is a bounded wait of about two seconds that says it is waiting`,
          held.elapsed >= 1_500 && held.elapsed < 30_000 && held.stderr.includes("waiting for a Cotal update to finish"), held);
        check(`acp heal ${layout}: an update in progress moves nothing on disk and leaves the update's record alone`,
          snapshot() === before && readFileSync(recordPath, "utf8") === recordBytes && registry.log().length === seen, { requests: registry.log().slice(seen) });
      } finally {
        release();
      }

      const healed = start(via(registry.origin));
      console.log(`  acp heal ${layout}: the start that heals took ${healed.elapsed}ms`);
      check(`acp heal ${layout}: a start behind the CLI proceeds and stdout carries only the ACP line`,
        healed.status === 0 && healed.stdout === line(generation), { ...healed, requests: registry.log() });
      check(`acp heal ${layout}: the manifest and the extension folder moved to ${generation}`,
        recorded() === generation && onDisk() === generation, { recorded: recorded(), onDisk: onDisk() });
      check(`acp heal ${layout}: the healing start prints no version refusal`,
        !healed.stderr.includes("and this cotal is") && !healed.stderr.includes("another Cotal install") && !healed.stderr.includes("Cotal tried to bring"), healed.stderr);
      const asked = registry.log().length;
      const again = start(via(registry.origin));
      check(`acp heal ${layout}: the next start finds nothing to do and asks the registry for nothing`,
        again.status === 0 && again.stdout === line(generation) && registry.log().length === asked, { ...again, requests: registry.log().slice(asked) });

      const aheadAdd = run(cfg, ["ext", "add", `${PKG}@${ahead}`], via(registry.origin));
      check(`acp heal ${layout}: the extension is installed ahead of the CLI (${ahead})`,
        aheadAdd.status === 0 && recorded() === ahead && onDisk() === ahead, { aheadAdd, requests: registry.log() });
      const frozen = snapshot();
      const requested = registry.log().length;
      const refused = start(via(registry.origin));
      // The command's spelling depends on how this checkout is launched, so the plain text is matched by its stable parts.
      const text = layout === "bundled"
        ? [`this Cotal app runs ${generation}, and another Cotal install on this account moved the shared extension ${PKG} to ${ahead}`]
        : [`${PKG} is ${ahead} and this cotal is ${generation} - run \``, "update --self` to reconcile this installation"];
      check(`acp heal ${layout}: an extension ahead of the CLI is refused with the unchanged text`,
        refused.status === 1 && refused.stdout === "" && text.every((part) => refused.stderr.includes(part)), refused);
      check(`acp heal ${layout}: an extension ahead moves nothing on disk and asks the registry for nothing`,
        snapshot() === frozen && registry.log().length === requested, { requests: registry.log().slice(requested) });
    }
  } finally {
    registry.stop();
  }
} finally {
  rmSync(MARKER, { force: true });
  finishScenario();
}
