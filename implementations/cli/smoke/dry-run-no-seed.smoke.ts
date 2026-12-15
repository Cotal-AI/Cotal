/**
 * #1620 — a dry run must mutate NOTHING, including the operator-global seed store.
 *
 * `runCli` ran the connector-seeding boot gate BEFORE command lookup, flag parsing and the command
 * body, so a newer staged binary invoked as `cotal down --preserve-state --dry-run` against a live
 * older deployment rewrote the machine-wide seed store, manifest and npm prefix to the new version
 * and only THEN printed the usage refusal for the unsupported flag combination. No service stopped,
 * yet the operator's next command from the older CLI failed on version skew.
 *
 * Both halves are load-bearing and both run against the BUILT binary with an isolated
 * XDG_CONFIG_HOME, so nothing here touches the developer's real store:
 *   1. the exact incident invocation — an invalid `--dry-run` combination — refuses AND leaves the
 *      config dir untouched (no seed store, no manifest, no npm prefix);
 *   2. a VALID dry run (`down --dry-run`) reaches the command body, whose preview refuses this
 *      empty sandbox, while writing nothing, so the guard is about dry runs rather than about this
 *      one usage error.
 * The same gate must not capture `agent-bearer` either: it is the machine-facing helper a spawned
 * seat execs on EVERY bearer refresh (read one 0600 token file, exchange, print, exit), so a
 * newer-generation stamp must not refuse it (#1857) and a matching one must not make a credential
 * exchange seed the operator-global store. It runs from its own module, before the CLI's command
 * surface loads, so a module hook proves the surface never loads for it.
 * `app-identity`, the plumbing the Claude connector's local server execs per connection, passes the
 * gate the same way: it must not seed the store under a running connector.
 * `up` seeds only when it first starts a process, so a refused `up` writes nothing there either.
 *
 * Exits non-zero the moment a dry run writes, so the defect cannot ride green through CI.
 * Every `down` call is anchored to a throwaway sandbox root/COTAL_HOME/XDG_CONFIG_HOME and passed
 * through the shared `assertSmokeSandboxDown` guard, so a dry run here can never resolve the
 * developer's real mesh (without COTAL_HOME it walks upward and finds the live one).
 * Requires the binary built (`pnpm --filter cotal-ai... build`); `pnpm smoke:dry-run-no-seed` does
 * that first. Run: pnpm smoke:dry-run-no-seed
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSmokeSandboxDown, createSuite, openTelemetryIntake, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

const REPO = join(import.meta.dirname, "..", "..", "..");
const BIN = join(REPO, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing — build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const { check, finish } = createSuite();

// The harness may itself run inside a supervised seat whose env carries COTAL_* state —
// COTAL_SKIP_CONNECTOR_SEED in particular suppresses the very auto-seed under test, which would
// make this smoke pass for the wrong reason. Scrub them, then opt the checkout in deliberately.
const HOST_ENV: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")),
);
const cleanup: string[] = [];
// Registered BEFORE the first cell, because the sandbox guard THROWS rather than returning a failed
// cell: a trailing `for (…) rmSync(…)` is skipped exactly when a run goes wrong, which in CI is every
// run where this suite is doing its job. `process.on("exit")` fires on a normal finish and on an
// uncaught throw alike, and rmSync is synchronous, so it is safe in an exit handler.
process.on("exit", () => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});
function cotal(args: string[]): { status: number; stdout: string; stderr: string } {
  // A fresh sandbox per invocation: the assertion below is "this config dir is still empty", which
  // only means anything if nothing else could have written it. The sandbox also pins COTAL_HOME, so
  // `down` reads this throwaway mesh registry instead of walking up into the real one.
  const sandboxRoot = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-root-"));
  const cfg = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-"));
  const cotalHome = join(sandboxRoot, "home");
  cleanup.push(sandboxRoot, cfg);
  const sandbox = recordSmokeSandbox({ root: sandboxRoot, cotalHome, xdgConfigHome: cfg });
  const options = {
    cwd: sandboxRoot,
    env: { ...HOST_ENV, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" },
    encoding: "utf8" as const,
  };
  // Refuses the spawn outright if these args would tear down anything but this sandbox.
  assertSmokeSandboxDown(sandbox, args, options);
  const r = spawnSync("node", [BIN, ...args], options);
  // The whole point is "wrote nothing", so assert the DIRECTORY, not a chosen file: any entry the
  // run created under `<config>/cotal` is a mutation the dry run promised not to make.
  const root = join(cfg, "cotal");
  const wrote = existsSync(root) ? readdirSync(root).sort() : [];
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  check(
    `\`cotal ${args.join(" ")}\`: no operator-global state written`,
    wrote.length === 0,
    { created: wrote, output: out.slice(0, 400) },
  );
  check(
    `\`cotal ${args.join(" ")}\`: announces no seed-store write`,
    !out.includes("seed store payload"),
    out.slice(0, 400),
  );
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

// ── 1. the incident invocation: an invalid combination refuses, having mutated nothing ────────────
{
  const r = cotal(["down", "--preserve-state", "--dry-run"]);
  const out = `${r.stdout}${r.stderr}`;
  check("invalid dry-run combination is still refused", r.status === 1, { status: r.status, out: out.slice(0, 400) });
  check(
    "the refusal is the usage error, not a seed failure",
    /--preserve-state is bare-whole-stack only/.test(out),
    out.slice(0, 400),
  );
}

// ── 2. a VALID dry run reaches the command body while writing nothing ─────────────────────────────
// In an isolated sandbox there is no stack, so the bare preview refuses TARGET_NOT_FOUND, exit 2.
// That is still the cell that matters here: the refusal comes from the command body, so reaching it
// proves the boot gate was skipped for a well-formed dry run too, not merely for the one that fails
// validation. The writes are asserted by the shared `cotal()` helper above.
{
  const r = cotal(["down", "--dry-run"]);
  const out = `${r.stdout}${r.stderr}`;
  check(
    "a valid dry run reaches the command body",
    r.status === 2 && /there is no stack at this folder's root, and this machine has no stack started or registered, so there is nothing to preview/.test(out),
    { status: r.status, out: out.slice(0, 400) },
  );
  check(
    "a valid dry run never reports a seed or usage failure",
    !/seed store payload|bare-whole-stack only/.test(out),
    out.slice(0, 400),
  );
}

// ── 3. `agent-bearer` gets past a newer-generation stamp to its own refusal (#1857) ───────────────
// The helper is exec'd by a spawned seat on every bearer refresh. Before the skip, a stamp newer
// than the invoking binary refused the BOOT (`the connector seed store <path> is at generation Y,
// and this cotal X does not move it back to an older one`) before the token file was read, and the
// seat died at its token's expiry. With the skip, the refusal must be the helper's own argument
// validation — reached here without --actor, so no exchange and no token file is ever touched —
// and the staged stamp must still be exactly what was staged (nothing rewrote it).
{
  const cfg = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-"));
  const sandboxRoot = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-root-"));
  cleanup.push(cfg, sandboxRoot);
  const seedDir = join(cfg, "cotal", "seed");
  mkdirSync(seedDir, { recursive: true });
  const stagedStamp = `${JSON.stringify({ generation: "99.0.0", writtenBy: "/usr/local/bin/cotal", writtenAt: "2026-09-01T00:00:00.000Z" })}\n`;
  writeFileSync(join(seedDir, "stamp.json"), stagedStamp);
  const r = spawnSync(
    "node",
    [BIN, "agent-bearer", "--exchange-url", "https://exchange.invalid/", "--space", "s", "--owner", "u_x", "--token-file", "/dev/null"],
    { cwd: sandboxRoot, env: { ...HOST_ENV, COTAL_HOME: join(sandboxRoot, "home"), XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" }, encoding: "utf8" },
  );
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  check(
    "a newer-generation stamp does not gate `agent-bearer`: its own usage refusal answers",
    /usage: cotal agent-bearer/.test(out) && !/does not move it back to an older one/.test(out),
    { status: r.status, out: out.slice(0, 400) },
  );
  check(
    "the staged newer-generation stamp is untouched",
    readFileSync(join(seedDir, "stamp.json"), "utf8") === stagedStamp,
    readFileSync(join(seedDir, "stamp.json"), "utf8").slice(0, 200),
  );
}

// ── 4. `agent-bearer` on a pristine home writes NOTHING (no seed on a credential exchange) ────────
// Same shape as the dry-run cells: any entry the run creates under `<config>/cotal` is a mutation
// the helper must not make. `--exchange-url` points at a guaranteed-dead port, so the helper runs
// its whole body and fails at the exchange — the sentinel that it got past the boot gate.
{
  const r = cotal([
    "agent-bearer",
    "--exchange-url",
    "http://127.0.0.1:9/",
    "--space",
    "s",
    "--owner",
    "u_x",
    "--actor",
    "a",
    "--token-file",
    "/dev/null",
  ]);
  const out = `${r.stdout}${r.stderr}`;
  check(
    "a credential exchange reaches the helper body (past the gate)",
    /agent-bearer: the pinned exchange did not answer/.test(out),
    { status: r.status, out: out.slice(0, 400) },
  );
}

// ── 4c. `agent-bearer` loads only its own module ─────────────────────────────────────────────────
// A seat execs it for every bearer, and loading the CLI's whole command surface cost several hundred
// milliseconds each time. A module hook logs every module the run loads: the helper body must run
// with no module of that surface in the log. A command line it cannot parse still goes to the full
// CLI, whose refusal carries the command's help.
{
  const dir = mkdtempSync(join(tmpdir(), "cotal-bearer-loads-"));
  cleanup.push(dir);
  const log = join(dir, "loaded.txt");
  writeFileSync(join(dir, "hooks.mjs"), `import { appendFileSync } from "node:fs";\nexport async function load(url, context, next) { appendFileSync(${JSON.stringify(log)}, url + "\\n"); return next(url, context); }\n`);
  writeFileSync(join(dir, "register.mjs"), `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(join(dir, "hooks.mjs")).href)});\n`);
  const bearer = (args: string[]) => spawnSync("node", ["--import", pathToFileURL(join(dir, "register.mjs")).href, BIN, "agent-bearer", ...args], {
    cwd: dir, env: { ...HOST_ENV, COTAL_HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config") }, encoding: "utf8",
  });
  const r = bearer(["--exchange-url", "http://127.0.0.1:9/", "--space", "s", "--owner", "u_x", "--actor", "a", "--token-file", "/dev/null"]);
  const loaded = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  const surface = ["/bin/dist/run.js", "/core/dist/index.js", "/workspace/dist/index.js", "/auth/dist/index.js", "/auth/dist/commands.js"];
  check(
    "`agent-bearer` runs its body from its own module",
    /agent-bearer: the pinned exchange did not answer/.test(`${r.stdout}${r.stderr}`) && loaded.some((url) => url.endsWith("/auth/dist/agent-bearer.js")),
    { status: r.status, out: `${r.stdout}${r.stderr}`.slice(0, 400), loaded: loaded.length },
  );
  check(
    "`agent-bearer` loads no module of the CLI's command surface",
    !loaded.some((url) => surface.some((tail) => url.endsWith(tail))),
    loaded.filter((url) => surface.some((tail) => url.endsWith(tail))),
  );
  const refused = bearer(["--bogus"]);
  check(
    "a command line it cannot parse gets the full CLI's refusal with the command's help",
    refused.status !== 0 && /Unknown option '--bogus'/.test(refused.stderr) && /cotal agent-bearer/.test(refused.stderr),
    { status: refused.status, stderr: refused.stderr.slice(0, 400) },
  );
}

// ── 4b. `app-identity` on a pristine home writes NOTHING (no seed under a running connector) ──────
// The Claude connector's local server execs it on every connection. A named mesh that is not
// registered makes it answer its own refusal before it dials anything.
{
  const r = cotal(["app-identity", "provision", "--name", "a", "--space", "absent"]);
  check(
    "`app-identity` reaches its own body (past the gate)",
    r.stdout.trim().split("\n").length === 1 && /"ok":false/.test(r.stdout) && /absent/.test(r.stdout),
    { status: r.status, stdout: r.stdout.slice(0, 400) },
  );
}

// ── 5. `completion` on a newer-generation stamp does not gate and writes NOTHING ───
{
  const cfg = mkdtempSync(join(tmpdir(), "cotal-dryrun-completion-cfg-"));
  const sandboxRoot = mkdtempSync(join(tmpdir(), "cotal-dryrun-completion-root-"));
  cleanup.push(cfg, sandboxRoot);
  const seedDir = join(cfg, "cotal", "seed");
  mkdirSync(seedDir, { recursive: true });
  const stagedStamp = `${JSON.stringify({ generation: "99.0.0", writtenBy: "/usr/local/bin/cotal", writtenAt: "2026-09-01T00:00:00.000Z" })}\n`;
  writeFileSync(join(seedDir, "stamp.json"), stagedStamp);
  const r = spawnSync(
    "node",
    [BIN, "completion", "script", "bash"],
    { cwd: sandboxRoot, env: { ...HOST_ENV, COTAL_HOME: join(sandboxRoot, "home"), XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" }, encoding: "utf8" },
  );
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  check(
    "a newer-generation stamp does not gate `completion script bash`: completion stub emitted with exit 0",
    r.status === 0 && /complete -F _cotal_complete cotal/.test(out) && !/does not move it back to an older one/.test(out),
    { status: r.status, out: out.slice(0, 400) },
  );
  check(
    "the staged newer-generation stamp is untouched by `completion script bash`",
    readFileSync(join(seedDir, "stamp.json"), "utf8") === stagedStamp,
    readFileSync(join(seedDir, "stamp.json"), "utf8").slice(0, 200),
  );
}

// ── 6. a refused `up` leaves the seed store as it was ─────────────────────────────────────────────
// `up` seeds only when it first starts a process. A refusal from its own body used to come after the
// boot-gate seed had moved the operator-global store to this version, so an older `cotal` then
// refused that store as a downgrade. The writes are asserted by the shared `cotal()` helper above.
{
  const dir = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-channels-"));
  cleanup.push(dir);
  writeFileSync(join(dir, "channels.json"), "{not json");
  const r = cotal(["up", "--no-manager", "--channels", join(dir, "channels.json")]);
  const out = `${r.stdout}${r.stderr}`;
  check(
    "`up` with a channels file that is not JSON is still refused",
    r.status === 1 && /the channels file .* is not valid JSON/.test(out),
    { status: r.status, out: out.slice(0, 400) },
  );
}

// ── 7. `up` still refuses a newer seed store before it writes anything ───────────────────────────
// Deferring the seed must not let an older `up` write its root first: the downgrade check stays at
// the boot gate, and it names the store to restore.
{
  const cfg = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-"));
  const sandboxRoot = mkdtempSync(join(tmpdir(), "cotal-dryrun-noseed-root-"));
  cleanup.push(cfg, sandboxRoot);
  const seedDir = join(cfg, "cotal", "seed");
  mkdirSync(seedDir, { recursive: true });
  const stagedStamp = `${JSON.stringify({ generation: "99.0.0", writtenBy: "/usr/local/bin/cotal", writtenAt: "2026-09-01T00:00:00.000Z" })}\n`;
  writeFileSync(join(seedDir, "stamp.json"), stagedStamp);
  const r = spawnSync(
    "node",
    [BIN, "up", "--no-manager"],
    { cwd: sandboxRoot, env: { ...HOST_ENV, COTAL_HOME: join(sandboxRoot, "home"), XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" }, encoding: "utf8" },
  );
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  check(
    "`up` refuses a newer seed store, naming the store to restore",
    r.status === 2 && out.includes(`the connector seed store ${seedDir} is at generation 99.0.0`) && /from a backup taken before the store moved to 99\.0\.0/.test(out),
    { status: r.status, out: out.slice(0, 400) },
  );
  check(
    "`up` refused by a newer seed store wrote nothing",
    readFileSync(join(seedDir, "stamp.json"), "utf8") === stagedStamp && readdirSync(sandboxRoot).length === 0 && readdirSync(join(cfg, "cotal")).join(",") === "seed",
    { root: readdirSync(sandboxRoot), config: readdirSync(join(cfg, "cotal")) },
  );
}

// ── 8. `ext seed` at an unchanged version loads only the surface it needs ─────────────────────────
// `ext seed` answers from the seed state alone, so at an unchanged version it has no use for the
// manager, delivery, workflow, auth, daemon, mcp, docs or renderer modules. Every other `ext` shape
// registers the whole surface before anything reads the registry, because `ext add` and the seed's own
// installs rely on the registry refusing a name a built-in already holds. The module hook counts the
// modules each run loads; the counts are printed, the wall time is not asserted.
{
  const surface = [
    "/manager/dist/index.js", "/delivery/dist/index.js", "/runtime/dist/index.js", "/auth/dist/index.js",
    "/bin/dist/daemon/command.js", "/bin/dist/mcp.js", "/bin/dist/docs.js", "/connector-core/dist/agui-render.js",
  ];
  const version = (JSON.parse(readFileSync(join(REPO, "bin", "package.json"), "utf8")) as { version: string }).version;
  const home = (stamp: string | undefined, cursor = false, promotion = false) => {
    const cfg = mkdtempSync(join(tmpdir(), "cotal-extseed-cfg-"));
    const root = mkdtempSync(join(tmpdir(), "cotal-extseed-root-"));
    cleanup.push(cfg, root);
    const seedDir = join(cfg, "cotal", "seed");
    mkdirSync(seedDir, { recursive: true, mode: 0o700 });
    for (const file of ["authority.json", "authority.bak.json"])
      writeFileSync(join(seedDir, file), JSON.stringify({ everSeeded: ["claude", "opencode", "codex", "hermes", "jcode", "pi", "web"] }));
    writeFileSync(join(seedDir, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }));
    if (stamp !== undefined) writeFileSync(join(seedDir, "stamp.json"), JSON.stringify({ generation: stamp }));
    if (cursor) writeFileSync(join(seedDir, "reconcile.cursor.json"), JSON.stringify({ nonce: "n", package: "claude", phase: "add" }));
    if (promotion) {
      // An extensions folder replaced by a verified copy that the journal says is ready to take its place.
      const config = join(cfg, "cotal"), live = join(config, "extensions"), wrapper = join(config, ".extensions.stage-Ab1234"), stage = `${wrapper}.ready`;
      mkdirSync(live, { mode: 0o700 }); writeFileSync(join(live, "whole"), "old");
      mkdirSync(wrapper, { mode: 0o700 }); mkdirSync(stage, { mode: 0o700 }); writeFileSync(join(stage, "whole"), "new");
      const staged = lstatSync(stage), current = lstatSync(live);
      writeFileSync(join(config, ".extensions-promotion.json"), JSON.stringify({ v: 1, root: live, stage, old: join(config, ".extensions.rollback-proof"),
        oldIdentity: { dev: String(current.dev), ino: String(current.ino), birth: current.birthtimeMs },
        stageIdentity: { dev: String(staged.dev), ino: String(staged.ino), birth: staged.birthtimeMs } }), { mode: 0o600 });
    }
    return { cfg, root, seedDir };
  };
  const logged = (args: string[], at: { cfg: string; root: string }) => {
    const dir = mkdtempSync(join(tmpdir(), "cotal-extseed-loads-"));
    cleanup.push(dir);
    const log = join(dir, "loaded.txt");
    writeFileSync(join(dir, "hooks.mjs"), `import { appendFileSync } from "node:fs";\nexport async function load(url, context, next) { appendFileSync(${JSON.stringify(log)}, url + "\\n"); return next(url, context); }\n`);
    writeFileSync(join(dir, "register.mjs"), `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(join(dir, "hooks.mjs")).href)});\n`);
    const r = spawnSync("node", ["--import", pathToFileURL(join(dir, "register.mjs")).href, BIN, ...args], {
      cwd: at.root, encoding: "utf8",
      env: { ...HOST_ENV, COTAL_HOME: join(at.root, "home"), XDG_CONFIG_HOME: at.cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_TELEMETRY: "off", COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" },
    });
    const loaded = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, loaded, extra: loaded.filter((url) => surface.some((tail) => url.endsWith(tail))) };
  };
  const has = (loaded: string[], tail: string) => loaded.some((url) => url.endsWith(tail));

  const steady = home(version);
  const seed = logged(["ext", "seed"], steady);
  const full = logged(["ext", "--help"], home(version));
  console.log(`ext seed loaded ${seed.loaded.length} modules, ${seed.extra.length} of them in surfaces it does not need; ext --help loads ${full.loaded.length}`);
  check(
    "`ext seed` at an unchanged version answers that the connectors are up to date",
    seed.status === 0 && /built-in connectors up to date/.test(seed.out),
    { status: seed.status, out: seed.out.slice(0, 400) },
  );
  check(
    "`ext seed` runs from the CLI's own modules",
    has(seed.loaded, "/cli/dist/commands/ext.js") && has(seed.loaded, "/cli/dist/seed/reconcile.js"),
    { loaded: seed.loaded.length },
  );
  check(
    "`ext seed` at an unchanged version loads no module of a surface it does not need",
    seed.extra.length === 0,
    seed.extra,
  );
  check(
    "`ext --help` still loads the whole surface",
    full.status === 0 && surface.every((tail) => has(full.loaded, tail)),
    { status: full.status, missing: surface.filter((tail) => !has(full.loaded, tail)) },
  );

  const pending = logged(["ext", "seed"], home(version, true));
  check(
    "`ext seed` over an interrupted seed refuses with the same sentence and has the whole surface registered",
    pending.status !== 0 && /a previous connector seed was interrupted \(package "claude", phase add;/.test(pending.out) &&
      /cotal ext seed --repair/.test(pending.out) && has(pending.loaded, "/manager/dist/index.js"),
    { status: pending.status, out: pending.out.slice(0, 400), extra: pending.extra.length },
  );

  const older = home("0.0.1");
  const moved = logged(["ext", "seed"], older);
  check(
    "`ext seed` over a stamp at another version does its work with the whole surface registered",
    moved.status === 0 && /connectors reconciled/.test(moved.out) && /kept removed claude, opencode, codex, hermes, jcode, pi, web/.test(moved.out) &&
      (JSON.parse(readFileSync(join(older.seedDir, "stamp.json"), "utf8")) as { generation: string }).generation === version &&
      surface.every((tail) => has(moved.loaded, tail)),
    { status: moved.status, out: moved.out.slice(0, 400), missing: surface.filter((tail) => !has(moved.loaded, tail)) },
  );

  // A promotion the journal says is ready is finished before the seed reads anything else, and that is a write,
  // so the whole surface is registered first, as in a full start. The answer and the folder are what they were.
  const promoted = home(version, false, true);
  const finished = logged(["ext", "seed"], promoted);
  check(
    "`ext seed` over a pending extensions promotion finishes it and answers as before, with the whole surface loaded",
    finished.status === 0 && /built-in connectors up to date/.test(finished.out) && surface.every((tail) => has(finished.loaded, tail)) &&
      readFileSync(join(promoted.cfg, "cotal", "extensions", "whole"), "utf8") === "new" && !existsSync(join(promoted.cfg, "cotal", ".extensions-promotion.json")),
    { status: finished.status, out: finished.out.slice(0, 400), missing: surface.filter((tail) => !has(finished.loaded, tail)) },
  );

  // The install event lists the runtimes the registry holds, so a smaller start must not change what it
  // sends. `ext seed` leaves through the seed gate before telemetry is armed and sends nothing at all;
  // `ext --help` arms it and keeps the whole surface. Both run in one home against a local intake.
  const intake = await openTelemetryIntake();
  const watched = home(version);
  // The telemetry settings, with the day's install claim and its lock, live under the OS user's own home,
  // which COTAL_HOME does not redirect. Without a home of its own, any other cotal process of the day that
  // claimed the install event first, or holds the settings lock at exit, leaves this run with the command event only.
  const userHome = join(watched.root, "user");
  mkdirSync(userHome, { recursive: true, mode: 0o700 });
  const env: Record<string, string | undefined> = {
    ...HOST_ENV, HOME: userHome, USERPROFILE: userHome, LOCALAPPDATA: join(userHome, "AppData"),
    COTAL_HOME: join(watched.root, "home"), XDG_CONFIG_HOME: watched.cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_TELEMETRY_URL: intake.url,
  };
  for (const name of ["DO_NOT_TRACK", "CI"]) delete env[name];
  const sent = () => intake.received.length;
  spawnSync("node", [BIN, "ext", "--help"], { cwd: watched.root, env, encoding: "utf8" });
  await intake.waitForCommand(0);
  const runtimes = intake.received.find((body) => body.event === "install")?.runtimes;
  check(
    "`ext --help` sends its command event and an install event that lists the runtimes",
    intake.received.some((body) => body.event === "command") && Array.isArray(runtimes),
    intake.received.map((body) => body.event),
  );
  console.log(`install event runtimes: ${Array.isArray(runtimes) ? runtimes.length : "none"}`);
  const before = sent();
  const quiet = spawnSync("node", [BIN, "ext", "seed"], { cwd: watched.root, env, encoding: "utf8" });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  check(
    "`ext seed` at an unchanged version sends no telemetry event",
    quiet.status === 0 && /built-in connectors up to date/.test(`${quiet.stdout}${quiet.stderr}`) && sent() === before,
    { status: quiet.status, sent: sent() - before },
  );
  intake.server.closeAllConnections();
  await new Promise<void>((resolve) => intake.server.close(() => resolve()));
}

finish(); // emits the cell-count sentinel and sets a non-zero exit code on any failed cell
