/**
 * The live conformance suite (plan 8.2): one driver, one checklist, every harness.
 *
 * Each harness gets a real seat, launched through a real Manager on a private mesh, and every cell of
 * the checklist (cells.ts) runs against it through the owner's own client (`openLiveMesh`, the path
 * the ACP bridge and Cloud use). A cell is pass, fail, not-served with the seat's own refusal, or
 * no-evidence where the route cannot show it.
 *
 * Needs: a built tree (`pnpm build`), `nats-server` on PATH, and the harness binaries on PATH (a
 * harness whose binary is missing is reported as not installed). The model route is
 * `COTAL_LIVE_PROVIDER`: `mock` (default) runs the suite's own scripted provider and needs no
 * credentials; `real` uses the operator's own credentials and routes (harnesses.ts).
 *
 * Writes `results.json` and `results.md` to `COTAL_LIVE_OUT` (default `./live-conformance-results`).
 * `COTAL_LIVE_HARNESSES=codex,pi` picks harnesses; `COTAL_LIVE_CELLS=1,3,15` picks cells. Arguments do the
 * same where env vars cannot be set: `pnpm smoke:live-conformance:live codex pi --cells=1,3,15`,
 * or with the cell numbers as plain arguments: `pnpm smoke:live-conformance:live codex pi 1 3 15`.
 *
 * Run: pnpm smoke:live-conformance:live, or packages/workspace/smoke/live-conformance/run.sh from a
 * plain checkout. It is listed only where a machine has the harnesses and a provider, never in CI.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { AGENT_ENDPOINT, DEV_OWNER, epPrincipalRequestSubject, mintCreds, mintLifecycleUid, newIdentity, registry } from "@cotal-ai/core";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { connect, credsAuthenticator, PermissionViolationError } from "@nats-io/transport-node";
import { runCells, type CellResult, type RunCtx, type SeatProbe } from "./live-conformance/cells.js";
import { HARNESSES, route, type Harness } from "./live-conformance/harnesses.js";
import { startMockProvider, type MockProvider } from "./live-conformance/mock-provider.js";
import type { SeatRow } from "../src/owner-session/index.js";
import { connectTargetOrThrow, resolveTargetOrThrow, userSignInAuth } from "../src/connect.js";
import { renderResults } from "./live-conformance/report.js";
import { startUserAuthFixture, type UserAuthFixture } from "./live-conformance/user-auth-mesh.js";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(REPO, "bin", "dist", "cotal.js");
if (!existsSync(CLI)) {
  console.error(`${CLI} is missing: build first (pnpm build)`);
  process.exit(1);
}
const OUT = resolve(process.env.COTAL_LIVE_OUT ?? "live-conformance-results");
const TURN_MS = Number(process.env.COTAL_LIVE_TURN_MS ?? (route() === "real" ? 180_000 : 60_000));
/** How long a seat may take to join past the Manager's own wait. */
const JOIN_MS = Number(process.env.COTAL_LIVE_JOIN_MS ?? 300_000);
const args = process.argv.slice(2);
const isCellNumber = (arg: string) => /^\d+$/.test(arg);
const argvCells = [args.find((arg) => arg.startsWith("--cells="))?.slice("--cells=".length), ...args.filter(isCellNumber)].filter(Boolean).join(",") || undefined;
const argvHarnesses = args.filter((arg) => arg !== "--" && !arg.startsWith("--cells=") && !isCellNumber(arg));
const unknown = argvHarnesses.filter((name) => !HARNESSES[name]);
if (unknown.length) {
  console.error(`unknown harness: ${unknown.join(", ")} (known: ${Object.keys(HARNESSES).join(", ")})`);
  process.exit(1);
}
const wanted = (argvHarnesses.join(",") || process.env.COTAL_LIVE_HARNESSES || Object.keys(HARNESSES).filter((name) => name !== "claude-structured").join(",")).split(",").map((s) => s.trim()).filter(Boolean);
const cellList = argvCells ?? process.env.COTAL_LIVE_CELLS;
const onlyCells = cellList ? new Set(cellList.split(",").map(Number)) : undefined;
const staticAuth = process.env.COTAL_LIVE_STATIC_AUTH === "1";
const openMesh = process.env.COTAL_LIVE_OPEN_MESH === "1";
const userAuth = process.env.COTAL_LIVE_USER_AUTH === "1";
const meshSwitches = [["COTAL_LIVE_STATIC_AUTH", staticAuth], ["COTAL_LIVE_OPEN_MESH", openMesh], ["COTAL_LIVE_USER_AUTH", userAuth]].filter(([, on]) => on).map(([name]) => name);
if (meshSwitches.length > 1) {
  console.error(`one mesh kind per run: ${meshSwitches.join(" and ")} are both set`);
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), "cotal-live-"));
const HOME = route() === "real" ? process.env.HOME! : join(scratch, "home");
// Seats put Unix sockets under TMPDIR, and a socket path is limited to 107 bytes. A deep TMPDIR (a
// CI home, a test machine's private tree) pushes the Hermes bridge socket past it, so the seats'
// TMPDIR is a short directory of its own when the scratch one is too deep.
const SEAT_TMP = join(scratch, "tmp").length <= 40 ? join(scratch, "tmp") : mkdtempSync("/tmp/cl-");
const sandbox = {
  XDG_CONFIG_HOME: join(scratch, "config"),
  COTAL_HOME: join(scratch, "cotal"),
  TMPDIR: SEAT_TMP,
  ROOT: join(scratch, "project"),
};
for (const d of [HOME, ...Object.values(sandbox)]) mkdirSync(d, { recursive: true });

const provider: MockProvider | undefined = route() === "mock" ? await startMockProvider(["mock-model", "mock-model-2", "gpt-6.2-sol"]) : undefined;
const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const space = `live${process.pid}`;

/** The env every cotal process and the Manager run with: the sandbox, plus the harness setups. */
function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("COTAL_") && !k.startsWith("COTAL_LIVE")) delete env[k];
  return {
    ...env, ...extra, HOME, XDG_CONFIG_HOME: sandbox.XDG_CONFIG_HOME, COTAL_HOME: sandbox.COTAL_HOME, TMPDIR: sandbox.TMPDIR,
    COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_ASSIST: "1", DO_NOT_TRACK: "1", COTAL_CODEX_TUI: "0",
    PATH: [process.env.COTAL_LIVE_BIN_PATH, process.env.PATH].filter(Boolean).join(delimiter),
  };
}
const cotal = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [CLI, ...args], { cwd: sandbox.ROOT, env, encoding: "utf8", timeout: 240_000 });
const has = (bin: string, env: NodeJS.ProcessEnv) => spawnSync("sh", ["-c", `command -v ${bin}`], { env, encoding: "utf8" }).status === 0;
const version = (bin: string, env: NodeJS.ProcessEnv) => spawnSync(bin, ["--version"], { env, encoding: "utf8", timeout: 20_000 }).stdout.trim().split("\n")[0] ?? "";

interface HarnessResult { harness: string; version: string; model: string; otherModel?: string; route: string; cells: CellResult[]; error?: string }

/** The tail of every log a seat still running in the sandbox's temp dir has written, for a seat that
 *  never joined: its harness keeps its logs in a profile that is removed when the seat stops. */
function joinDiagnostics(): string {
  const found = spawnSync("sh", ["-c", `find "${sandbox.TMPDIR}" -maxdepth 6 -name "*.log" -newer "${CLI}" 2>/dev/null | head -8`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  const tails = found.map((f) => `\n--- ${f}\n${spawnSync("tail", ["-n", "25", f], { encoding: "utf8" }).stdout}`);
  if (tails.length) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, `join-diagnostics-${Date.now()}.txt`), tails.join(""));
  }
  return tails.length ? ` (logs saved: ${found.length} file(s) in ${OUT})` : "";
}
const results: HarnessResult[] = [];

// Every harness's provider setup is written first, so the one Manager forwards what each needs.
const harnesses: Harness[] = wanted.flatMap((name) => (HARNESSES[name] ? [HARNESSES[name](provider)] : []));
const setups = new Map(harnesses.map((h) => {
  const cwd = join(sandbox.ROOT, h.name);
  mkdirSync(cwd, { recursive: true });
  return [h.name, h.setup({ home: HOME, config: sandbox.XDG_CONFIG_HOME, cwd }, provider)];
}));
const forwarded = Object.assign({}, ...[...setups.values()].map((s) => s.env)) as Record<string, string>;
mkdirSync(join(sandbox.XDG_CONFIG_HOME, "cotal"), { recursive: true });
writeFileSync(join(sandbox.XDG_CONFIG_HOME, "cotal", "config.json"), JSON.stringify({ spawn: { env: Object.keys(forwarded) } }));
const env = cliEnv(forwarded);
const anchor = recordSmokeSandbox({ root: sandbox.ROOT, cotalHome: sandbox.COTAL_HOME, xdgConfigHome: sandbox.XDG_CONFIG_HOME });

const brokerAuth = staticAuth ? ", auth: static" : openMesh ? ", auth: false" : "";
if (!userAuth) writeFileSync(join(sandbox.ROOT, "mesh.yaml"), `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker: { servers: "${server}"${brokerAuth} }\nchannels:\n  general: { description: Live conformance. }\n`);
mkdirSync(join(sandbox.ROOT, ".cotal", "agents"), { recursive: true });
writeFileSync(join(sandbox.ROOT, ".cotal", "agents", "default.md"), "---\nname: default\n---\nYou are a test seat. Follow the owner's instructions exactly.\n");

if (userAuth && !registry.all("auth-provider").length) {
  console.error("COTAL_LIVE_USER_AUTH=1 needs the auth package loaded in this process, and none is: run packages/workspace/smoke/live-conformance/run.sh with COTAL_LIVE_USER_AUTH=1, which preloads it, instead of starting the suite directly");
  process.exit(1);
}

let up = false;
let fixture: UserAuthFixture | undefined;
try {
  fixture = userAuth ? await startUserAuthFixture(REPO, env) : undefined;
  const u = cotal(fixture ? ["up", "--user-auth", "--idp", fixture.idp, "--detach", "--server", server, "--space", space] : ["up", "-f", join(sandbox.ROOT, "mesh.yaml"), "--server", server, "--detach"], env);
  if (u.status !== 0) throw new Error(`cotal up failed (${u.status})\n${u.stdout}\n${u.stderr}`);
  up = true;
  if (route() === "mock" && wanted.includes("opencode") && (onlyCells === undefined || onlyCells.has(29))) {
    const consent = cotal(["host", "mcp", "allow"], env);
    if (consent.status !== 0) throw new Error(`cotal host mcp allow failed (${consent.status})\n${consent.stdout}\n${consent.stderr}`);
  }
  if (fixture) {
    const sub = await fixture.login();
    const grant = cotal(["actor", "grant", "cli", "--sub", sub, "--full", "--scope", "spawn,role:default,admin", "--label", "live conformance"], env);
    if (grant.status !== 0) throw new Error(`cotal actor grant failed (${grant.status})\n${grant.stdout}\n${grant.stderr}`);
  }
  process.chdir(sandbox.ROOT);
  Object.assign(process.env, { HOME, XDG_CONFIG_HOME: sandbox.XDG_CONFIG_HOME, COTAL_HOME: sandbox.COTAL_HOME });
  const userOwner = fixture ? userSignInAuth(await connectTargetOrThrow(await resolveTargetOrThrow({ space, server }), "admin")).owner : undefined;
  const { openLiveMesh } = await import("../src/owner-session/index.js");
  const connectOwner = () => openLiveMesh({ space, server, log: () => {}, stop: () => {}, startManager: async () => "", recordedManager: async () => undefined });
  const mesh = await connectOwner();
  const frames = new Map<string, import("../src/owner-session/index.js").SeatFrame[]>();
  const stopFollow = mesh.followFrames((f) => {
    const key = `${f.owner}.${f.actor}`;
    frames.set(key, [...(frames.get(key) ?? []), f]);
  });
  try {
    for (const h of harnesses) {
      console.log(`\n== ${h.name} (${route()})`);
      const result: HarnessResult = { harness: h.name, version: "", model: h.model, route: route(), cells: [] };
      results.push(result);
      if (!has(h.bin, env)) {
        result.error = `${h.bin} is not installed on this machine`;
        console.log(`  ${result.error}`);
        continue;
      }
      result.version = version(h.bin, env);
      const setup = setups.get(h.name)!;
      const cwd = join(sandbox.ROOT, h.name);
      mkdirSync(cwd, { recursive: true });
      const launch = async (name: string, extra: { askPermissions?: true; reasoningEvents?: true; variant?: string; launchOptions?: Record<string, string> } = {}): Promise<SeatProbe> => {
        const options = { ...setup.launchOptions, ...extra.launchOptions };
        const providerCount = provider?.requests().length;
        const request = { name, agent: h.connector ?? h.name, model: h.model, cwd, ...extra, ...(Object.keys(options).length ? { launchOptions: options } : {}) };
        const seat = await mesh.spawn(request).catch(async (e: Error) => {
          // The Manager answers "uncertain" when a seat has not joined in its 30 s wait and is still
          // running; a first start that installs its harness (Hermes through uv) takes longer. Keep
          // waiting for that seat, as an operator would, up to JOIN_MS.
          if (!/launch status uncertain - its process is running/.test(e.message)) throw e;
          let rows: SeatRow[] = [];
          for (const end = Date.now() + JOIN_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
            rows = (await mesh.seats().catch(() => ({ rows: [] as SeatRow[] }))).rows;
            const row = rows.find((r) => r.name === name && r.status !== "offline");
            if (row && mesh.served(row)?.turn) return row;
          }
          const mine = rows.find((r) => r.name === name);
          const seen = mine ? `; the Manager lists it ${mine.status}, presence ${mesh.presence(mine)?.status ?? "absent"}, serves ${JSON.stringify(mesh.served(mine) ?? null)}` : "; the Manager does not list it";
          throw new Error(`${e.message} (still not serving turn after ${JOIN_MS} ms${seen})${joinDiagnostics()}`);
        });
        const key = `${seat.owner}.${seat.actor}`;
        // A seat answers owner turns once its presence serves them; a turn before that has no responder.
        for (const end = Date.now() + 120_000; Date.now() < end && !mesh.served(seat)?.turn; ) await new Promise((r) => setTimeout(r, 250));
        if (!mesh.served(seat)?.turn) throw new Error(`${name} never served turn in its presence`);
        return {
          mesh, seat, harness: h,
          frames: () => frames.get(key) ?? [],
          ...(provider ? {
            discoveryQuiet: provider.requests().length === providerCount,
            providerSaw: (since: number) => provider.requests().filter((r) => r.at >= since).map((r) => r.text),
            nativeTools: (since: number) => provider.requests().filter((r) => r.at >= since && !r.toolResult).map((r) => r.tools),
            nativeInput: (token: string) => provider.requests().filter((r) => !r.toolResult && r.last.includes(token) && !r.last.startsWith("User: ")).map((r) => ({ images: r.lastImages, historyImages: r.images, last: r.last })),
          } : {}),
          attachRefused: () => {
            const r = cotal(["attach", "--name", seat.name, "--space", space, "--server", server], env);
            return r.status !== 0 && /(?:structured seat has no terminal|runtime-no-terminal)/i.test(`${r.stdout}\n${r.stderr}`);
          },
        };
      };
      try {
        const probe = await launch(`${h.name.replaceAll("-", "_")}_live`);
        // A second model for set-model: the harness's own, or on a real route another its catalog lists.
        const listed = h.otherModel || (route() === "mock" && !h.catalogSecondModel) ? undefined : (await mesh.catalogs().catch(() => [])).find((c) => c.agent === (h.connector ?? h.name))?.models.map((m) => m.id);
        const otherModel = h.otherModel ?? listed?.find((id) => id !== h.model && !id.endsWith(`/${h.model}`));
        result.otherModel = otherModel;
        const ctx: RunCtx = {
          turnMs: TURN_MS,
          nativeExpected: h.name === "opencode" ? brokerAuth !== ", auth: false" && /^(?:opencode\s+)?v?(?:2\.0\.20|2\.4\.3)$/i.test(result.version) : undefined,
          ...(h.name === "opencode" ? { openCode243: /^(?:opencode\s+)?v?2\.4\.3$/i.test(result.version) } : {}),
          otherModel,
          cwd,
          fileExists: (file) => existsSync(join(cwd, file)),
          fileText: (file) => { try { return readFileSync(join(cwd, file), "utf8"); } catch { return undefined; } },
          connectOwner,
          ...(provider ? { delayNextMockReply: provider.delayNextReply } : {}),
          seatTmp: sandbox.TMPDIR,
          space,
          ...(staticAuth ? { nativeObserverRefused } : {}),
          ...(userOwner ? { userAuth: { owner: userOwner } } : {}),
          ...(h.name === "pi" && provider ? {
            piJournals: () => piJournals(HOME),
          } : {}),
          ...(h.name === "pi" && ["0.84.3", "1.5.2", "1.7.0"].includes(result.version) ? {
            piSettingsExpected: result.version !== "0.84.3",
            piVersion: result.version,
          } : {}),
          ...(h.name === "codex" ? {
            codexSessionIndex: () => codexSessionIndex(sandbox.ROOT),
            codexVersion: result.version,
          } : {}),
          respawn: ({ name, ...extra }) => launch(name, extra),
        };
        result.cells = await runCells(probe, ctx, onlyCells);
        await mesh.despawn(probe.seat).catch(() => {});
      } catch (e) {
        result.error = (e as Error).message.slice(0, 2000);
        console.log(`  the seat did not start: ${result.error}`);
      }
    }
  } finally {
    stopFollow();
    await mesh.close().catch(() => {});
  }
} catch (e) {
  results.push({ harness: "(suite)", version: "", model: "", route: route(), cells: [], error: (e as Error).message.slice(0, 4000) });
  console.error(e);
} finally {
  if (up) {
    const down = ["down", "--yes"];
    assertSmokeSandboxDown(anchor, down, { cwd: sandbox.ROOT, env });
    cotal(down, env);
  }
  await fixture?.stop();
  await provider?.close();
  mkdirSync(OUT, { recursive: true });
  // What the scripted provider saw, one line per request, to diagnose a harness that never replied.
  if (provider) writeFileSync(join(OUT, "provider-requests.jsonl"), provider.requests().map((r) => JSON.stringify({ at: r.at, api: r.api, model: r.model, last: r.last.slice(0, 300), toolResult: r.toolResult, asked: r.asked, tools: r.tools.slice(0, 60), images: r.images })).join("\n"));
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ at: new Date().toISOString(), route: route(), results }, null, 2));
  writeFileSync(join(OUT, "results.md"), renderResults(route(), results));
  console.log(`\nresults: ${join(OUT, "results.md")}`);
  if (process.env.COTAL_LIVE_KEEP !== "1") for (const dir of new Set([scratch, SEAT_TMP])) rmSync(dir, { recursive: true, force: true });
}
const failed = results.some((r) => r.error && (r.harness === "(suite)" || r.harness === "claude-structured" || ((staticAuth || userAuth) && (r.harness === "pi" || r.harness === "opencode" || r.harness === "jcode" || r.harness === "hermes")))) || results.some((r) => r.cells.some((c) => c.verdict === "fail"));
process.exit(failed ? 1 : 0);

/** Use the sandbox's ordinary observer grant, which is not the owner caller. */
async function nativeObserverRefused(
  seat: Pick<SeatRow, "owner" | "actor" | "lifecycleUid">, runtimeId: string,
  command: "native-controls" | "model-choices" = "native-controls", privateText?: string,
): Promise<boolean> {
  const target = await resolveTargetOrThrow({ space, server });
  if (!target.auth) return false;
  const identity = newIdentity();
  const uid = mintLifecycleUid();
  const subject = epPrincipalRequestSubject(space, {
    endpoint: AGENT_ENDPOINT, command, authority: "owner",
    principal: { owner: seat.owner, actor: seat.actor, uid: seat.lifecycleUid, runtimeId },
    caller: { owner: DEV_OWNER, actor: identity.id, uid }, nonce: randomBytes(24).toString("base64url"),
  });
  const credential = await mintCreds(target.auth, identity, "observer", { lifecycleUid: uid });
  const nc = await connect({ servers: server, authenticator: credsAuthenticator(new TextEncoder().encode(credential)), maxReconnectAttempts: 0 });
  let denied = false;
  const watch = (async () => {
    for await (const status of nc.status()) {
      if (status.type === "error" && status.error instanceof PermissionViolationError &&
          status.error.operation === "publish" && status.error.subject === subject) {
        denied = privateText === undefined || !status.error.message.includes(privateText);
        break;
      }
    }
  })();
  try {
    nc.publish(subject, new TextEncoder().encode("{}"));
    await nc.flush();
    await new Promise<void>((done) => setImmediate(done));
    return denied;
  } finally { await nc.close(); await watch; }
}

/** Read every Codex seat's session index under the Manager's workspace
 *  (`.cotal/codex/<seat>/session_index.jsonl`), where Codex keeps each thread's name, independently
 *  of the connector and mesh. Keyed by seat folder. */
function codexSessionIndex(root: string): Map<string, string> {
  const dir = join(root, ".cotal", "codex");
  if (!existsSync(dir)) return new Map();
  return new Map(readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "session_index.jsonl")))
    .map((entry) => [entry.name, readFileSync(join(dir, entry.name, "session_index.jsonl"), "utf8")]));
}

/** Read the disposable mock profile's native entries, independently of the connector and mesh. */
function piJournals(home: string): Map<string, string> {
  const dir = join(home, ".pi", "agent", "sessions");
  if (!existsSync(dir)) return new Map();
  return new Map(readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => [entry.name, readFileSync(join(entry.parentPath, entry.name), "utf8")]));
}
