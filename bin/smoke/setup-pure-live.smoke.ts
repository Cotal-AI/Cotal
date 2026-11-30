/**
 * LIVE e2e for setup's state-independence (CLI rework stage 2b): a scripted `cotal setup`, which
 * names every input as a flag, runs as a REAL subprocess in a sandboxed COTAL_HOME with claude and
 * opencode OFF the PATH and a stand-in `codex` on it, and must:
 *   A. exit 0 — configuring a machine never depends on (or mutates) running state;
 *   B. LAUNCH NOTHING — no broker appears on the default port, no manager pid file lands;
 *   C. WRITE the default persona, install @cotal-ai/web in a sandboxed config dir, and write the
 *      onboarded stamp, with persona/stamp writes announced on stderr;
 *   D. `setup --demo` on an onboarded machine writes the guided team;
 *   E. a REPEAT run with the same answers reports the space already prepared, still launches nothing,
 *      and exits 0;
 *   F. the removed `--open` flag and the deleted `go` command fail loud.
 * Run: pnpm smoke:setup-pure:live
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalLocalProcessPath, findCotalRoot, localProcessPath, spaceKey, DELIVERY_LOGFILE, MANAGER_PIDFILE } from "@cotal-ai/workspace";
import { DEFAULT_SPACE, loadAgentFile } from "@cotal-ai/core";

const home = mkdtempSync(join(tmpdir(), "cotal-setup-home-"));
const configHome = mkdtempSync(join(tmpdir(), "cotal-setup-config-"));

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

// A minimal PATH: node/npm reachable, but NO claude/opencode (setup must skip connector installs,
// not launch or prompt) and NO nats-server (locating falls back to the bundled binary; setup
// must NOT need a runnable broker — it never starts one). The CLI is invoked by absolute
// node + tsx entry, so the stripped PATH can't break the runner itself.
const binDir = mkdtempSync(join(tmpdir(), "cotal-setup-bin-"));
const realNode = spawnSync("which", ["node"], { encoding: "utf8" }).stdout.trim();
const realNpm = spawnSync("which", ["npm"], { encoding: "utf8" }).stdout.trim();
symlinkSync(realNode, join(binDir, "node"));
symlinkSync(realNpm, join(binDir, "npm"));
// Setup checks the installed plugin version without starting a Codex session.
writeFileSync(join(binDir, "codex"), `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const home = process.env.COTAL_HOME;
const installed = join(home, "codex-installed-version");
const args = process.argv.slice(2).join(" ");
if (args === "--version") console.log("codex 0.0.0");
else if (args === "plugin marketplace list") console.log("cotal-mesh");
else if (args === "plugin add cotal@cotal-mesh") {
  const manifest = join(home, "codex-plugin", "plugins", "cotal", ".codex-plugin", "plugin.json");
  writeFileSync(installed, JSON.parse(readFileSync(manifest, "utf8")).version);
} else if (args === "plugin list --marketplace cotal-mesh") {
  if (existsSync(installed)) console.log("cotal@cotal-mesh  installed  " + readFileSync(installed, "utf8"));
} else process.exit(1);
`, { mode: 0o755 });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  COTAL_HOME: home,
  CODEX_HOME: join(home, ".codex"),
  XDG_CONFIG_HOME: configHome,
  PATH: binDir,
  COTAL_SKIP_ASSIST: "1",
  // Isolated XDG first: `cotal setup --yes` auto-seeds the dashboard into that
  // scratch store, so the checkout writer is opted in only after relocation.
  COTAL_ALLOW_CHECKOUT_SEED: "1",
};
const tsxCli = resolve(import.meta.dirname, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
const binCotal = resolve(import.meta.dirname, "..", "cotal.ts");

const cotal = (args: string[], cwd: string) =>
  spawnSync(realNode, [tsxCli, binCotal, ...args], { encoding: "utf8", env, cwd, timeout: 120_000 });

// One project folder for the whole scenario — persona seeding roots at the INVOKING folder's
// `.cotal/`, which is itself part of the contract under test.
const proj = mkdtempSync(join(tmpdir(), "cotal-setup-proj-"));
// A script names every input; a bare `cotal setup` without a terminal refuses.
const SETUP = ["setup", "--destination", "local", "--harness", "codex", "--project", proj, "--space", DEFAULT_SPACE, "--yes"];

// ── ANCHOR FIRST, and it is a containment boundary rather than a tidiness step ───────────────────
// `findCotalRoot` (auth-paths.ts:399-407) walks UP from cwd and returns the first ancestor holding a
// `.cotal`, falling back to cwd only when NO ancestor has one. The old comment here read "falls back
// to cwd" as though that were guaranteed; it is conditional on the box. `COTAL_HOME` does not enter
// this resolution at all, so sandboxing the home does NOT sandbox the root: on a box where a
// `.cotal` exists anywhere above the temp dir, every PROJECT-ROOT write this suite makes lands in
// THAT tree. Not every write: the onboarded stamp and the extension manifest are checked under
// `home`/`configHome` by the C-block's stamp and extension-manifest cells, and are sandboxed by
// COTAL_HOME/XDG_CONFIG_HOME, which root
// resolution never consults. The project-root case is not hypothetical — it is what happens on a
// developer box with a `/tmp/.cotal`, which is where broker credentials and logs live.
//
// Creating the anchor makes the intended resolution deterministic instead of ambient. The assertion
// below is the containment PRECONDITION and its regression guard, NOT a negative control: it checks
// only the anchored direction. The unanchored half is deliberately not asserted here, because
// "unanchored resolution escapes" is a property of the BOX — whether some ancestor of the temp dir
// happens to hold a `.cotal` — and not of this code; asserting it would make the suite pass or fail
// on the machine's layout. It was measured out-of-band instead.
mkdirSync(join(proj, ".cotal"), { recursive: true });
ok("resolution is CONTAINED in the project dir (an escaped root writes into a real tree)",
  findCotalRoot(proj) === proj, { resolved: findCotalRoot(proj), proj });

// TWO probes, because the runtime artifacts no longer share one namespace.
//
// The RECORDS (`manager.pid`, `delivery.pid`, and their logs) are per-space now: the product writes
// them through `canonicalLocalProcessPath` (manager-proc.ts / delivery-proc.ts), so their names
// carry the injective hex space key and `runtimeRecord` calls the SAME function the product calls —
// not a hand-built lookalike. The space passed is the one a fresh, auth-less project resolves to.
//
// `nats.log`/`nats.pid` are still root-scoped and still written through `cotalPath` —
// `join(findCotalRoot(), ".cotal", …)` (paths.ts:12-13) — at up.ts:1965. `localProcessPath` is a
// DIFFERENT helper that yields the same `<root>/.cotal/<name>` shape, joining `.cotal`
// unconditionally and THROWING on an absolute or traversing template. Those two agree by layout,
// not by shared code, and it is the hand-built oracle in the CONTROL below that ties them — so that
// oracle is what makes this probe stand in for the product's path, and it must be re-derived if
// either helper's layout changes.
// Rebuilding these paths by hand is what let the B-cells below drift: they checked
// `join(home, "manager.pid")` — wrong root AND no `.cotal` segment — which no configuration can
// produce, so they could not fail and would have passed with a manager running.
const runtimeArtifact = (name: string) => localProcessPath(name, { root: proj, space: DEFAULT_SPACE });
const runtimeRecord = (template: string) => canonicalLocalProcessPath(template, { root: proj, space: DEFAULT_SPACE });

// MUST-PASS CONTROLS, before any of the absence cells run. They are POSITIVE CONTROLS on the path
// SHAPE and on the detector. They prove NOTHING about whether the later absence cells were reached,
// and running before the first `cotal setup` subprocess (the A block below) they could not. Reach is
// carried by the exit code instead: `ok` THROWS on a red cell and the cells are straight-line
// top-level statements over
// fixed-size loops, so rc=0 means the last line executed and therefore every cell above it did. The
// printed completion count is a human-readable echo of that, not an enforced marker — nothing
// asserts it (package.json:268 is a bare `tsx` invocation).
//
// The plant/detect pair below is necessary but NOT sufficient, and saying so is the point: it writes
// a path and then reads THE SAME path, which is self-consistent for ANY writable location. It proves
// `writeFileSync`/`existsSync` work; it does NOT prove the path is the product's. That was measured,
// not reasoned — with `runtimeArtifact` redirected back to the old `join(home, name)`, the suite
// stayed green at 26/26 and both plant/detect cells passed, so the control as first written would
// NOT have caught the very drift it was added to catch.
//
// So pin the SHAPE of the resolved path first, against the layout `localProcessPath` documents
// (`<root>/.cotal/<name>`, local-process.ts:50). A wrong root or a lost `.cotal` segment reddens
// this cell, which is exactly the defect class the B-cells below drifted into.
const pidProbe = runtimeRecord(MANAGER_PIDFILE);
const expectedPid = join(proj, ".cotal", `manager.${spaceKey(DEFAULT_SPACE)}.pid`);
ok("CONTROL: the probed path IS the product's — under the project's own `.cotal/`, space-keyed, not hand-built",
  pidProbe === expectedPid, { pidProbe, expected: expectedPid });
writeFileSync(pidProbe, "0\n");
ok("CONTROL: a planted pidfile at that path IS detected (else every absence cell is vacuous)",
  existsSync(pidProbe), { pidProbe });
rmSync(pidProbe);
ok("CONTROL: and detection clears once it is removed", !existsSync(pidProbe), { pidProbe });

// A — first run: configure-only, non-interactive.
const first = cotal(SETUP, proj);
ok("first run exits 0", first.status === 0, { status: first.status, err: first.stderr.slice(-400) });
const manifest = JSON.parse(readFileSync(join(home, "codex-plugin", "plugins", "cotal", ".codex-plugin", "plugin.json"), "utf8"));
ok("Codex installed the version from the marketplace", readFileSync(join(home, "codex-installed-version"), "utf8") === manifest.version);

// B — nothing launched: no manager pid file under the ANCHORED PROJECT ROOT — these cells resolve
// through `runtimeArtifact`, i.e. `<proj>/.cotal/`, NOT the sandboxed home — and setup spawned no
// broker (we can't own :4222, but the pid file + the absence of any `up`-style output is the
// contract).
ok("no manager pid file", !existsSync(runtimeRecord(MANAGER_PIDFILE)));
ok("no nats/delivery logs (nothing started)", !existsSync(runtimeArtifact("nats.log")) && !existsSync(runtimeRecord(DELIVERY_LOGFILE)));
ok("output never claims to start anything", !/running at|manager up|mesh running/i.test(first.stdout + first.stderr), (first.stdout + first.stderr).slice(-300));

// C — the default persona write happened (in the INVOKING folder's .cotal) and was announced.
ok("default persona written", existsSync(join(proj, ".cotal", "agents", "default.md")));
const defaultPersona = loadAgentFile(join(proj, ".cotal", "agents", "default.md"));
ok("setup default grants spawn and run",
  defaultPersona.capabilities?.includes("spawn") === true && defaultPersona.capabilities.includes("run"),
  defaultPersona.capabilities);
for (const f of ["david.md", "sven.md", "me.md"]) {
  ok(`demo persona ${f} not written by default`, !existsSync(join(proj, ".cotal", "agents", f)));
}
ok("onboarded stamp written", existsSync(join(home, "onboarded.json")));
const extManifest = JSON.parse(readFileSync(join(configHome, "cotal", "extensions", "extensions.json"), "utf8"));
ok("built-in web is not recorded in the extension manifest", !extManifest.extensions?.some((e: { pkg?: string }) => e.pkg === "@cotal-ai/web"), extManifest.extensions);
const status = cotal(["status", "--json"], proj);
ok("setup exposes built-in web", status.status === 0 && JSON.parse(status.stdout).result?.machine?.web?.installed === true, status.stderr);
ok("provenance announces default persona write", /→ wrote default persona: .*default\.md/.test(first.stderr), first.stderr.slice(-500));
ok("provenance announces the onboarded stamp", /→ wrote onboarded stamp/.test(first.stderr));
// The report ends with the one next step: start the space with `up`, from the project. The command
// prefix is whatever `displayCmd()` resolves to under the stripped PATH, so the cell pins the step
// and the folder, not the prefix.
ok("the next step is `up`, run from the project",
  new RegExp(`Next\\s+\\S.*\\bup\\s+Run from ${proj.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(first.stdout), first.stdout.slice(-600));

// Trust. This project's `.cotal` was made above, before setup ran, as a cloned repository brings
// one, so setup did not trust it. A second project with no `.cotal` yet is trusted by the setup
// that makes it.
const trustedRoots = (): string[] => {
  try { return (JSON.parse(readFileSync(join(configHome, "cotal", "trusted-projects.json"), "utf8")) as { roots: string[] }).roots; }
  catch { return []; }
};
ok("setup does not trust a project whose .cotal was already there", !trustedRoots().includes(realpathSync(proj)), trustedRoots());
const freshProj = mkdtempSync(join(tmpdir(), "cotal-setup-fresh-"));
const freshSetup = cotal(["setup", "--destination", "local", "--harness", "codex", "--project", freshProj, "--space", "setupfresh", "--yes"], freshProj);
ok("setup trusts a project whose .cotal it made", freshSetup.status === 0 && trustedRoots().includes(realpathSync(freshProj)), { status: freshSetup.status, roots: trustedRoots(), err: freshSetup.stderr.slice(-300) });

// D — `--demo` on an already-configured machine adds the guided team without launching anything.
const demo = cotal([...SETUP, "--demo"], proj);
ok("demo setup exits 0", demo.status === 0, { status: demo.status, err: demo.stderr.slice(-300) });
for (const f of ["david.md", "sven.md", "me.md"]) {
  ok(`demo persona ${f} written`, existsSync(join(proj, ".cotal", "agents", f)));
}
ok("demo provenance announces persona writes", /→ wrote persona: .*david\.md/.test(demo.stderr), demo.stderr.slice(-500));
ok("demo setup still launches nothing", !existsSync(runtimeRecord(MANAGER_PIDFILE)) && !existsSync(runtimeArtifact("nats.log")));

// E — repeat run refreshes the connector without preparing or launching the space again.
const second = cotal([...SETUP, "--json"], proj);
ok("repeat run exits 0", second.status === 0, { status: second.status, err: second.stderr.slice(-300) });
const repeat = JSON.parse(second.stdout) as { result: { spaceState: string } };
ok("repeat run reports the space already prepared", repeat.result.spaceState === "prepared", repeat.result);
ok("repeat run still launches nothing", !existsSync(runtimeRecord(MANAGER_PIDFILE)) && !existsSync(runtimeArtifact("nats.log")));

// F — removed surface fails loud.
const open = cotal(["setup", "--open"], proj);
ok("removed --open flag errors", open.status === 1 && /Unknown option/.test(open.stderr), open.stderr.slice(0, 200));
const go = cotal(["go"], proj);
ok("deleted `go` errors as unknown command", go.status === 1 && /unknown command: go/.test(go.stderr), go.stderr.slice(0, 200));

console.log(`\nsetup-pure live e2e: ${pass} checks passed`);
