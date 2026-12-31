/**
 * The read commands ported to the structured output contract, driven through the built binary in a
 * fresh sandbox per case: `cotal runtimes` as a report, plain text and one envelope, and partial
 * when an installed runtime provider cannot load; `ps` and `models` refused before any request,
 * under the code for why, when no mesh can be resolved; and the usage refusals `ps` declares.
 * Broker-free. The mesh paths are in `smoke:cli-on-instance`, `smoke:spawn-detach:live` and
 * `smoke:ps-user-mode`.
 *
 * Run: pnpm smoke:read-envelopes
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, freePort } from "@cotal-ai/smoke-kit";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish } = createSuite();
const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"));
const roots: string[] = [];
process.on("exit", () => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

type Envelope = {
  outcome: string; completeness: string; target: unknown; command: string;
  result: { items: { name: string; state: string; reachable: boolean | null; error: string | null }[] } | null;
  warnings: { code: string; target: unknown }[]; error?: { code: string; message: string; remedy?: string };
};

/** A sandboxed home, with an optional extensions manifest. `viaLink` reaches it through a symlink,
 *  as a home on a linked volume is, so the command's cwd is canonical and its HOME is not. */
function sandbox(manifest?: unknown, viaLink = false) {
  const real = mkdtempSync(join(tmpdir(), "cotal-read-envelopes-"));
  roots.push(real);
  const home = viaLink ? `${real}-link` : real;
  if (viaLink) {
    symlinkSync(real, home, "junction");
    roots.push(home);
  }
  const xdg = join(home, ".config");
  if (manifest !== undefined) {
    mkdirSync(join(xdg, "cotal", "extensions"), { recursive: true });
    writeFileSync(join(xdg, "cotal", "extensions", "extensions.json"), JSON.stringify(manifest));
  }
  const run = (args: string[] | string, extraEnv: Record<string, string> = {}) => {
    const printed = typeof args === "string";
    const r = spawnSync(printed ? args : process.execPath, printed ? [] : [BIN, ...args], {
      shell: printed,
      cwd: home,
      env: { ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", ...extraEnv },
      encoding: "utf8",
      timeout: 120_000,
    });
    const stdout = r.stdout ?? "";
    let envelope: Envelope | undefined;
    const lines = stdout.split("\n").filter(Boolean);
    if (lines.length === 1 && lines[0]!.startsWith("{")) envelope = JSON.parse(lines[0]!) as Envelope;
    return { status: r.status, stdout, stderr: r.stderr ?? "", envelope };
  };
  return Object.assign(run, { home });
}
const shown = (r: { status: number | null; stdout: string; stderr: string }) => ({ status: r.status, stdout: r.stdout.slice(0, 600), stderr: r.stderr.slice(0, 600) });
const ansi = /\x1b\[/;

// ── runtimes: three presentations of one local read ──────────────────────────────────────────────
{
  const run = sandbox();
  const json = run(["runtimes", "--json"]);
  const names = json.envelope?.result?.items.map((row) => `${row.name}:${row.state}`);
  check("runtimes --json is one complete envelope with no target", json.status === 0 && json.envelope?.outcome === "ok" && json.envelope.completeness === "complete" && json.envelope.target === null, shown(json));
  check("runtimes --json lists pty built in and each official runtime as not installed", JSON.stringify(names) === JSON.stringify(["pty:built-in", "orca:not-installed", "tmux:not-installed", "cmux:not-installed", "herdr:not-installed"]), names);
  const rich = run(["runtimes"], { FORCE_COLOR: "1" });
  const richText = rich.stdout.replace(/\x1b\[[0-9;]*m/g, "");
  check("runtimes draws a colored table with its state words", rich.status === 0 && ansi.test(rich.stdout) && /Runtime\s+State\s+Extension/.test(richText) && /tmux\s+○ not installed\s+@cotal-ai\/tmux/.test(richText) && /cotal ext add <package>/.test(richText), shown(rich));
  const plain = run(["runtimes", "--plain"], { FORCE_COLOR: "1" });
  // Plain drops the state glyphs and spells punctuation in ASCII, so its columns are narrower.
  const words = (text: string) => text.replace(/[●○] /g, "").replace(/·/g, "-").replace(/ +/g, " ");
  check("runtimes --plain writes the same words with no ANSI and ASCII punctuation", plain.status === 0 && !ansi.test(plain.stdout) && !/[●○·]/.test(plain.stdout) && words(plain.stdout) === words(richText), shown(plain));
  check("no report line ends in padding", plain.stdout.split("\n").every((line) => !line.endsWith(" ")), plain.stdout);
  const both = run(["runtimes", "--json", "--plain"]);
  check("runtimes --json --plain is one USAGE_INVALID envelope, exit 1", both.status === 1 && both.envelope?.error?.code === "USAGE_INVALID", shown(both));
}

// ── runtimes: an installed provider that cannot load makes the read partial ──────────────────────
{
  const run = sandbox({ extensions: [{ pkg: "@example/broken-runtime", version: "1.0.0", spec: "@example/broken-runtime@1.0.0", provides: [{ kind: "runtime", name: "broken" }], commands: [] }] });
  const json = run(["runtimes", "--json"]);
  const broken = json.envelope?.result?.items.find((row) => row.name === "broken");
  check("a provider that cannot load makes runtimes --json partial, exit 4", json.status === 4 && json.envelope?.outcome === "partial" && json.envelope.completeness === "partial" && json.envelope.error?.code === "OPERATION_PARTIAL", shown(json));
  check("the provider is listed as installed with its load error, never dropped", broken?.state === "installed" && broken.reachable === null && /not installed at/.test(broken.error ?? ""), broken);
  check("a RUNTIME_LOAD_FAILED warning names it", json.envelope?.warnings.some((w) => w.code === "RUNTIME_LOAD_FAILED" && JSON.stringify(w.target) === JSON.stringify({ runtime: "broken" })) === true, json.envelope?.warnings);
  const human = run(["runtimes"]);
  check("the human report exits 4 and names the failure on stderr", human.status === 4 && /broken\s+● installed · load failed/.test(human.stdout) && /1 installed runtime provider could not be loaded/.test(human.stderr), shown(human));
}

// A provider can load and then fail to answer its availability check.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-probe-runtime-"));
  roots.push(root);
  const pkg = join(root, "package");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "probe-runtime", version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
  writeFileSync(join(pkg, "index.js"), `import { registry } from "@cotal-ai/core";
registry.register({ kind: "runtime", name: "probe", available() {
  if (process.env.PROBE_FAIL) throw new Error("probe configuration missing");
  return false;
}, create() { throw new Error("runtime is not running"); } });`);
  const run = sandbox();
  const added = run(["ext", "add", pkg], { npm_config_offline: "true", npm_config_cache: join(root, "cache") });
  check("the probe runtime installs from its local package", added.status === 0, shown(added));
  const failure = run(["runtimes", "--json"], { PROBE_FAIL: "1" });
  const row = failure.envelope?.result?.items.find((item) => item.name === "probe");
  check("a probe exception keeps the installed row with unknown reachability", failure.status === 4 && row?.state === "installed" && row.reachable === null && row.error === "probe configuration missing", shown(failure));
  check("the availability warning and recovery identify a probe failure", failure.envelope?.warnings.some((w) => w.code === "RUNTIME_UNAVAILABLE") === true && failure.envelope.error?.message === "1 runtime availability check failed" && !failure.envelope.error.remedy?.includes("reinstall"), shown(failure));
  const human = run(["runtimes", "--plain"], { PROBE_FAIL: "1" });
  check("the text row identifies the failed availability check", human.status === 4 && /probe\s+installed - availability check failed/.test(human.stdout), shown(human));
  const answered = run(["runtimes", "--json"], { PROBE_FAIL: "" });
  check("an unreachable answer is complete without reinstalling the runtime", answered.status === 0 && answered.envelope?.result?.items.find((item) => item.name === "probe")?.reachable === false, shown(answered));
}

// ── ps, models and run ps: no mesh to read is refused before any request ─────────────────────────
const firstRunPsMessage = "You are not signed in, and no local space is available.";
const generalTargetRemedy = "sign in to Cotal Cloud with `cotal login`, run `cotal up` in a project, or pass `--server`";
{
  const run = sandbox();
  for (const words of [["ps"], ["models"], ["run", "ps"], ["run", "ps", "--local"]]) {
    const command = words.join(" "), json = run([...words, "--json"]);
    const message = command === "ps" ? firstRunPsMessage : "no mesh running";
    const remedy = command === "ps" ? "cotal login" : generalTargetRemedy;
    check(`${command} --json with no mesh is one TARGET_NOT_FOUND envelope, exit 2`,
      json.status === 2 && json.stderr === "" && json.envelope?.outcome === "refused" && json.envelope.command === words[0] && json.envelope.error?.code === "TARGET_NOT_FOUND", shown(json));
    check(`${command} --json with no mesh gives the remedy apart from the message`,
      json.envelope?.error?.message === message && json.envelope.error.remedy === remedy, json.envelope?.error);
    const human = run(words);
    check(`${command} with no mesh exits 2 with the sentence on stderr and nothing on stdout`, human.status === 2 && human.stdout === "" && human.stderr.includes(message), shown(human));
  }
  for (const flags of [[], ["--plain"]]) {
    const result = run(["ps", ...flags]);
    const next = result.stderr.trimEnd().split(/\r?\n/).slice(-2).join("\n");
    check(`first-run ps ${flags.join(" ") || "default output"} gives one standalone login command under Next`,
      result.status === 2 && result.stdout === "" && result.stderr.includes(firstRunPsMessage) &&
        ["cotal", "cotal.cmd", "pnpm cotal"].some((cli) => next === `Next\n  ${cli} login`), shown(result));
  }
  const named = run(["models", "--json", "--space", "nope"]);
  check("models --json --space <unknown> names the space it could not find", named.status === 2 && named.envelope?.error?.code === "TARGET_NOT_FOUND" && /no space named "nope"/.test(named.envelope.error.message), shown(named));
  check("an unknown --space refusal names the JSON inventory", named.envelope?.error?.remedy?.endsWith(" space --json`") === true, named.envelope?.error);
  const noLauncher = { PATH: "" };
  const watch = run(["watch", "--space", "nope", "--json"], noLauncher);
  const records = watch.stdout.trim().split("\n").map(line => JSON.parse(line));
  const inventory = /`([^`]+ space --json)`$/.exec(records[0]?.data?.remedy ?? "")?.[1];
  const listed = inventory ? run(inventory, noLauncher) : undefined;
  check("JSON watch offers a runnable JSON inventory for an unknown space before ending the stream",
    watch.status === 2 && records.length === 2 && records[0]?.type === "error" && records[0].data.code === "TARGET_NOT_FOUND" &&
    records[1]?.type === "end" && records[1].data.reason === "setup-failed" && listed?.status === 0 && listed.envelope?.command === "space", shown(watch));
  for (const request of [["space", "show", "nope"], ["who", "--space", "nope"], ["send", "-t", "peer", "message", "--space", "nope"], ["service", "remove", "fixture", "--space", "nope", "--yes"]]) {
    const refusal = run([...request, "--json"], noLauncher);
    const printed = /`([^`]+ space --json)`$/.exec(refusal.envelope?.error?.remedy ?? "")?.[1];
    const list = printed && run(printed, noLauncher);
    check(`${request[0]} offers a JSON inventory that runs without a global CLI or the unknown target`,
      refusal.status === 2 && !!list && list.status === 0 && list.envelope?.command === "space" && list.envelope.outcome === "ok", shown(refusal));
    const plain = run([...request, "--plain"], noLauncher);
    check(`${request[0]} keeps plain output in the suggested inventory`, plain.status === 2 && plain.stderr.includes(" space --plain`"), shown(plain));
  }
}

// A prepared space, a retained offline record, or a cached account is not a fresh install.
for (const state of ["prepared", "offline", "signed-in"] as const) {
  const run = sandbox();
  const store = join(run.home, ".cotal");
  const project = join(run.home, "project");
  let expectedStderr = "";
  if (state === "prepared") {
    mkdirSync(project);
    const prepared = run(["space", "create", "prepared", "--root", project]);
    check("the project is prepared without selecting it", prepared.status === 0, shown(prepared));
  } else if (state === "offline") {
    mkdirSync(project);
    mkdirSync(join(store, "meshes"), { recursive: true });
    writeFileSync(join(store, "meshes", "offline.json"), JSON.stringify({
      space: "offline", root: project, server: `nats://127.0.0.1:${await freePort()}`,
      mode: "open", origin: "up", ts: new Date(0).toISOString(),
    }));
    const noLauncher = { PATH: "" };
    const badLabel = run(["send", "--to", "reader/role", "message", "--space", "offline", "--json"], noLauncher);
    const lookup = /`([^`]+ who --all --json --space offline)`/.exec(badLabel.envelope?.error?.remedy ?? "")?.[1];
    const roster = lookup ? run(lookup, noLauncher) : undefined;
    check("a pasted roster label offers a runnable JSON lookup without a global CLI",
      badLabel.envelope?.error?.code === "USAGE_INVALID" && roster?.status === 2 && roster.envelope?.command === "who" &&
      roster.envelope.error?.code === "TARGET_UNAVAILABLE", shown(badLabel));
  } else {
    mkdirSync(store, { recursive: true });
    const issuer = `http://127.0.0.1:${await freePort()}`, idpUrl = `${issuer}/api/auth`, sub = "smoke-account";
    const ownerKey = createHash("sha256").update(`${issuer}\0${sub}`).digest("hex");
    writeFileSync(join(store, "idp-sessions.json"), JSON.stringify({
      ver: 1, sessions: { [idpUrl]: { sub, token: "smoke-session", expiresAt: Date.now() + 3_600_000 } },
    }), { mode: 0o600 });
    // An expired advertisement makes `ps` try discovery before resolving its target.
    writeFileSync(join(store, "space-catalogs.json"), JSON.stringify({
      ver: 1, accounts: { [ownerKey]: { ownerKey, idpUrl, issuer, sub, advertised: true, advertisementCheckedAt: new Date(0).toISOString() } },
    }), { mode: 0o600 });
    expectedStderr = `space catalog for ${idpUrl} failed: idp request to ${idpUrl}/token failed: fetch failed; this warning is not repeated while it keeps failing`;
  }
  const refusal = run(["ps", "--json"]);
  const remedies = ["cotal", "cotal.cmd", "pnpm cotal"].map((cli) => generalTargetRemedy.replaceAll("`cotal ", `\`${cli} `));
  check(`${state}: ps keeps the general target refusal and startup advice`,
    refusal.status === 2 && refusal.stderr.trimEnd() === expectedStderr && refusal.envelope?.error?.code === "TARGET_NOT_FOUND" &&
      refusal.envelope.error.message === "no mesh running" && remedies.some((remedy) => remedy === refusal.envelope?.error?.remedy), shown(refusal));
  const selection = run(["use", "--json"]);
  check(`${state}: there is no space selected and no catalog warning`, selection.status === 0 && selection.envelope?.target === null && selection.stderr === "", shown(selection));
}

// ── one outage of an account that lists no catalog is warned about once ──────────────────────────
{
  const run = sandbox(), store = join(run.home, ".cotal");
  mkdirSync(store, { recursive: true });
  const issuer = `http://127.0.0.1:${await freePort()}`, idpUrl = `${issuer}/api/auth`, sub = "smoke-account";
  const ownerKey = createHash("sha256").update(`${issuer}\0${sub}`).digest("hex");
  writeFileSync(join(store, "idp-sessions.json"), JSON.stringify({
    ver: 1, sessions: { [idpUrl]: { sub, token: "smoke-session", expiresAt: Date.now() + 3_600_000 } },
  }), { mode: 0o600 });
  // Asked a moment ago (dated ahead, so a slow start can't age it): only a command that names a space asks again.
  writeFileSync(join(store, "space-catalogs.json"), JSON.stringify({
    ver: 1, accounts: { [ownerKey]: { ownerKey, idpUrl, issuer, sub, advertised: true, advertisementCheckedAt: new Date(Date.now() + 3_600_000).toISOString() } },
  }), { mode: 0o600 });
  const named = ["ps", "--space", "nope", "--json"];
  const first = run(named), between = run(["ps", "--json"]), again = run(named);
  check("a command that asks warns about the outage and promises not to repeat it", /failed: .*; this warning is not repeated while it keeps failing\s*$/.test(first.stderr), shown(first));
  check("a command that doesn't ask says nothing", between.stderr === "", shown(between));
  check("and the next one that asks keeps the promise", again.status === first.status && again.stderr === "", shown(again));
}

// ── ps and models: a home reached through a symlink is still no project ──────────────────────────
{
  const run = sandbox(undefined, true);
  for (const command of ["ps", "models"]) {
    const json = run([command, "--json"]);
    check(`${command} --json from a home reached through a symlink is TARGET_NOT_FOUND, not a mesh in that home`,
      json.status === 2 && json.envelope?.error?.code === "TARGET_NOT_FOUND" && json.envelope.error.message === (command === "ps" ? firstRunPsMessage : "no mesh running"), shown(json));
  }
}

// ── ps: its usage refusals are envelopes too ──────────────────────────────────────────────────────
{
  const run = sandbox();
  const cases: [string, string[]][] = [
    ["--wide --json", ["ps", "--wide", "--json"]],
    ["--slots --wide", ["ps", "--slots", "--wide", "--json"]],
    ["--json --plain", ["ps", "--json", "--plain"]],
    ["an empty --on", ["ps", "--on", "", "--json"]],
    ["a malformed --on", ["ps", "--on", "4ik6rb0e", "--json"]],
  ];
  for (const [what, argv] of cases) {
    const r = run(argv);
    check(`ps ${what} is one USAGE_INVALID envelope, exit 1, before any mesh is resolved`, r.status === 1 && r.envelope?.error?.code === "USAGE_INVALID" && !/no mesh running/.test(r.stderr), shown(r));
  }
}

finish();
