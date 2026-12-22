/**
 * A refused elevated-view exchange on a user-auth space leaves through the command kernel (#12587).
 *
 * `watch`, `console`, `clean history` and `down --preserve-state` mint their admin/purger/deployer
 * views through `userViewAuthOrExit`, which prints one red line and exits 1: no error code, no
 * structured refusal, an uncoded telemetry "error". `watch --json` calls the raw `userViewAuth`
 * instead, so its stream reports the unclassified provider error as OPERATION_FAILED, exit 5. The
 * classified form is `userViewAuthOrThrow`, which #12583 moved the channel commands to: a
 * ConnectRefusal under AUTH_REQUIRED that the command kernel reports with exit 2, the code in the
 * output, and the refusal's own words. This suite drives `watch`, the one caller whose structured
 * output and whose bare form are both reachable with no broker, and the two legacy commands with
 * no structured output, `console` and `clean history`, whose refused views must reach the kernel
 * as classified failures to get the same exit.
 *
 * The space is a user-auth registry entry whose auth provider is patched in the child (the
 * `fixtures/user-view-refusal.mjs` preload): the base exchange that connects answers a bearer, the
 * view exchange reports the sign-in it needs, as the provider's login gate does once a session is
 * gone between the two exchanges. The fixture records every exchange it answers, so each cell
 * proves the base exchange was answered and the elevated exchange is the one refused. The
 * `fixtures/observe-nats-dials.mjs` preload records every transport dial: `clean history` purges
 * over a dialed connection, so a refused purger view that dials no broker submitted no purge, and
 * a control with the view granted shows the same observation sees that dial. A service refusal
 * under `watch --json` runs with telemetry on against this suite's HTTP intake, proving the
 * command event carries the code and the fixed diagnostic and never the service's own reason; the
 * hidden console runs the same way and sends no command event, because hidden commands arm no
 * telemetry, so the conversion inside a hidden command claims no recording.
 *
 * The stock provider's own remote exchange arm runs against two more stand-in HTTP services in
 * this process, an IdP token endpoint and an exchange face: the base exchange answers a bearer,
 * and the view exchange answers by scenario. Those children are spawned asynchronously, like the
 * telemetry child: a blocking spawnSync would starve this process's event loop, and the stand-ins
 * could not answer a child that waits on them. A 5xx answer with a JSON body must report the
 * dependency outage it is, and the control beside it pins a real 4xx denial with the service's
 * reason. The suite's servers - the intake and the two stand-ins - hold the event loop, so they
 * and the temp home close in a finally around the cells, on a green run, a red cell and a throw
 * alike, and the process then ends by itself.
 *
 * Run: pnpm build && pnpm exec tsx implementations/cli/smoke/user-view-refusal.smoke.ts
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, listenOn, onFreePort, openTelemetryIntake, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { recordMesh, userAuthStateDir } from "@cotal-ai/workspace";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "cotal-user-view-refusal-"));
const project = realpathSync(mkdtempSync(join(home, "project-")));
mkdirSync(join(project, ".cotal"), { mode: 0o700 });
mkdirSync(join(home, ".cotal"), { mode: 0o700 });
// Set before recordMesh: the registry is written under COTAL_HOME, never under ~/.cotal.
process.env.COTAL_HOME = join(home, ".cotal");
// The intake this suite's one telemetry-enabled child posts to. It must answer while that child
// runs, so that child is spawned asynchronously and awaited.
const { server: intake, received, waitForCommand, url: intakeUrl } = await openTelemetryIntake();
// The stand-in services the stock-provider cells talk to, closed with the intake in the finally.
const reproServers: Server[] = [];
try {
  const space = "view-refusal";
  const idpUrl = "https://idp.example/api/auth";
  const sentence = `not logged in to ${idpUrl} - this space requires a user identity and there is no anonymous fallback; run \`cotal login --idp ${idpUrl}\` to sign in again`;
  recordMesh({
    space,
    // Never answered: a user-mode connect mints its bearer off the login state, and every refusal
    // the cells drive happens before any dial. The control child is the one run that dials it.
    server: "nats://127.0.0.1:1",
    root: project,
    mode: "user",
    origin: "manual",
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: "https://idp.example", audience: "https://idp.example" } },
    ts: new Date().toISOString(),
  });

  const HOST_ENV = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR" && k !== "DO_NOT_TRACK"),
  );
  const env = {
    ...HOST_ENV, ...smokeTelemetryOff, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
    COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
  };
  const telemetryEnv = {
    ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
    COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
    COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intakeUrl,
  };
  const fixture = new URL("./fixtures/user-view-refusal.mjs", import.meta.url).href;
  const dialHook = new URL("./fixtures/observe-nats-dials.mjs", import.meta.url).href;

  /** One trace pair per child, so the provider's exchanges and the observer's dials are each run's own. */
  let child = 0;
  const tracePaths = () => {
    const id = ++child;
    return { exchanges: join(home, `exchanges-${id}.txt`), dials: join(home, `dials-${id}.txt`) };
  };
  const readLines = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

  const run = (args: string[], extra: NodeJS.ProcessEnv = {}, observeDials = false) => {
    const { exchanges, dials } = tracePaths();
    const r = spawnSync(
      process.execPath,
      [...(observeDials ? ["--import", dialHook] : []), "--import", fixture, BIN, ...args],
      { cwd: project, env: { ...env, SMOKE_USER_TRACE: exchanges, SMOKE_DIAL_TRACE: dials, ...extra }, encoding: "utf8", timeout: 60_000 },
    );
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", exchanges: readLines(exchanges), dials: readLines(dials) };
  };
  const runTelemetry = async (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const { exchanges } = tracePaths();
    const before = received.length;
    const proc = spawn(process.execPath, ["--import", fixture, BIN, ...args], {
      cwd: project, env: { ...telemetryEnv, SMOKE_USER_TRACE: exchanges, ...extra }, timeout: 60_000,
    });
    let stdout = "", stderr = "";
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const status = await new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));
    await waitForCommand(before);
    return { status, stdout, stderr, exchanges: readLines(exchanges), events: received.slice(before) };
  };
  /** Colour codes off and wrapping collapsed, so a wrapped report line still matches its sentence. */
  const flat = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, " ").replace(/\s+/g, " ").trim();
  const shown = (r: { status: number | null; stdout: string; stderr: string; exchanges: string[]; dials?: string[] }) => ({
    status: r.status, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 700), exchanges: r.exchanges,
    ...(r.dials?.length ? { dials: r.dials } : {}),
  });

  // The bare form: one red line and exit 1 while the exiting helper holds the view mint; the
  // classified report and exit 2 once the refusal leaves through the kernel. The provider's trace
  // proves the base exchange was answered and the admin view exchange is the one refused.
  const plain = run(["watch", "--plain", "--space", space]);
  check("a refused view without --json exits 2 with the AUTH_REQUIRED report, not one red line and exit 1",
    plain.status === 2 && !plain.stderr.startsWith("✗") && /Code:\s+AUTH_REQUIRED\n/.test(plain.stderr) && flat(plain.stderr).includes(flat(sentence))
      && plain.exchanges.join() === "base ok,admin refused",
    shown(plain));
  check("the plain refusal heads the report with the space and keeps the login remedy",
    new RegExp(`^Mesh: ${space}$`, "m").test(plain.stderr) && plain.stderr.includes(`cotal login --idp ${idpUrl}`), shown(plain));

  // The stream form: the error record carries the refusal under its own code, ahead of end.
  const json = run(["watch", "--json", "--space", space]);
  const records = json.stdout.split("\n").filter(Boolean).map((line) =>
    JSON.parse(line) as { type: string; target: { space?: string }; data: { code?: string; message?: string } });
  check("a refused view under --json is one AUTH_REQUIRED error record ahead of end, exit 2",
    json.status === 2 && records.length === 2 && records[0]?.type === "error" && records[0].data.code === "AUTH_REQUIRED"
      && records[0].data.message === sentence && records[1]?.type === "end" && json.exchanges.join() === "base ok,admin refused",
    shown(json));
  check("the error record's target names the space the refusal names",
    records[0]?.target?.space === space, records[0]?.target);

  // A service refusal under --json, with telemetry on and pointed at this suite's intake: the
  // command event carries the code and the fixed diagnostic, and the service's own reason, which
  // names the owner and the grant row, reaches only the stream record the operator reads.
  const telemetry = await runTelemetry(["watch", "--json", "--space", space], { SMOKE_USER_VIEW_MODE: "refused" });
  const [event] = telemetry.events.filter((body) => body.event === "command");
  check("a service-refused view under --json reports PERMISSION_DENIED and sends the fixed diagnostic, never the service's reason",
    telemetry.status === 2 && /"code":"PERMISSION_DENIED"/.test(telemetry.stdout) && telemetry.stdout.includes("holds no admin scope")
      && telemetry.exchanges.join() === "base ok,admin refused"
      && event !== undefined && event.command === "watch" && event.outcome === "refused" && event.exitCode === 2
      && event.errorCode === "PERMISSION_DENIED" && event.errorMessage === "the user-auth service refused the credential exchange"
      && event.errorStack === null && !JSON.stringify(telemetry.events).includes("smokeowner")
      && !JSON.stringify(telemetry.events).includes("smoke-owner") && !JSON.stringify(telemetry.events).includes("actor grant"),
    { status: telemetry.status, stdout: telemetry.stdout.slice(0, 400), event, exchanges: telemetry.exchanges });

  // The hidden console with telemetry on: hidden commands arm no telemetry, so a refused view
  // sends no command event. The cell pins that the hidden surface stays untracked, which is also
  // why its conversion records nothing: a claim of recording there would be a no-op.
  const consoleTelemetry = await runTelemetry(["console", "--plain", "--space", space]);
  const consoleEvents = consoleTelemetry.events.filter((body) => body.event === "command");
  check("the hidden console is not tracked: a refused view sends no command event",
    consoleTelemetry.status === 2 && consoleEvents.length === 0,
    { status: consoleTelemetry.status, events: consoleTelemetry.events });

  // The legacy commands with no structured output: the same refusal reaches the kernel as a
  // classified failure, so they end with its report and exit 2, not one red line and exit 1.
  const consoleRun = run(["console", "--plain", "--space", space]);
  check("a refused admin view ends console with the AUTH_REQUIRED report, exit 2",
    consoleRun.status === 2 && !consoleRun.stderr.startsWith("✗") && /Code:\s+AUTH_REQUIRED\n/.test(consoleRun.stderr)
      && flat(consoleRun.stderr).includes(flat(sentence)) && consoleRun.exchanges.join() === "base ok,admin refused",
    shown(consoleRun));

  // `clean history` submits its purge over a dialed broker connection, so the dial observer is the
  // purge boundary: a refused purger view that dials no broker submitted no purge request. The
  // control grants the view and shows the same observation sees the purge dial that follows.
  const cleanRun = run(["clean", "history", "--force", "--space", space], {}, true);
  check("a refused purger view ends clean history with the AUTH_REQUIRED report, exit 2, and dials no broker",
    cleanRun.status === 2 && cleanRun.stdout === "" && !cleanRun.stderr.startsWith("✗") && /Code:\s+AUTH_REQUIRED\n/.test(cleanRun.stderr)
      && flat(cleanRun.stderr).includes(flat(sentence)) && cleanRun.exchanges.join() === "base ok,purger refused" && cleanRun.dials.length === 0,
    shown(cleanRun));
  const granted = run(["clean", "history", "--force", "--space", space], { SMOKE_USER_VIEW_MODE: "grant" }, true);
  check("control: with the purger view granted, the same observation sees the purge dial",
    granted.exchanges.join() === "base ok,purger ok" && granted.dials.length >= 1 && granted.status !== null,
    shown(granted));

  // The stock provider's own remote exchange arm, with no fixture preload: two remote user-auth
  // registrations pin this suite's stand-in IdP and exchange face. The base exchange answers a
  // bearer; the view exchange answers by scenario, and the cells pin both sides of the boundary -
  // a 5xx answer with a JSON body is a dependency outage, a 4xx with the service's reason a denial.
  const bearer = `smoke.${Buffer.from(JSON.stringify({ sub: "smokeowner", act: { actor: "cli", lifecycleUid: "smoke_lifecycle_1" } })).toString("base64url")}.sig`;
  const standInIdp = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: "idp proof" })); return; }
    res.statusCode = 404;
    res.end("{}");
  });
  const idpPort = await onFreePort((port) => listenOn(standInIdp, port));
  reproServers.push(standInIdp);
  const standInExchange = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const view = (JSON.parse(text) as { view?: string }).view;
      res.setHeader("content-type", "application/json");
      if (view === undefined) { res.end(JSON.stringify({ token: bearer })); return; }
      if (req.url === "/denial/exchange") {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: 'the actor "cli" holds no admin scope on this space' }));
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "the auth service failed while issuing the view" }));
    });
  });
  const exchangePort = await onFreePort((port) => listenOn(standInExchange, port));
  reproServers.push(standInExchange);
  const standInIdpUrl = `http://127.0.0.1:${idpPort}/api/auth`;
  writeFileSync(join(home, ".cotal", "idp-sessions.json"), JSON.stringify({
    ver: 1,
    sessions: { [standInIdpUrl]: { token: "smoke session", expiresAt: Date.now() + 3_600_000, sub: "smokeowner" } },
  }), { mode: 0o600 });
  for (const [remoteSpace, base] of [["viewoutage", "/outage"], ["viewdenial", "/denial"]] as const) {
    const state = userAuthStateDir(project, remoteSpace);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, "sentinel.creds"), "smoke sentinel", { mode: 0o600 });
    recordMesh({
      space: remoteSpace,
      server: "nats://127.0.0.1:1",
      root: project,
      mode: "user",
      origin: "manual",
      userAuth: {
        provider: "cotal",
        idp: { url: standInIdpUrl, issuer: standInIdpUrl, audience: standInIdpUrl },
        remote: true,
        endpoints: { url: `http://127.0.0.1:${exchangePort}${base}` },
        sentinelCredsPath: join(state, "sentinel.creds"),
      },
      ts: new Date().toISOString(),
    });
  }
  // Spawned like the telemetry child, not run like the fixture children: these children talk to
  // this suite's stand-in servers, and a blocking spawnSync would starve this process's event
  // loop, so the stand-ins could never answer while the child waits on them.
  const runReal = async (args: string[]) => {
    const proc = spawn(process.execPath, [BIN, ...args], { cwd: project, env, timeout: 60_000 });
    let stdout = "", stderr = "";
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const status = await new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));
    return { status, stdout, stderr };
  };
  const streamRecords = (out: { stdout: string }) =>
    out.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; data: { code?: string; message?: string } });
  const outage = await runReal(["watch", "--json", "--space", "viewoutage"]);
  const [outageRecord] = streamRecords(outage);
  check("a 5xx exchange answer is a dependency outage, not a denial of the caller",
    outage.status === 2 && outageRecord?.type === "error" && outageRecord.data.code === "DEPENDENCY_UNAVAILABLE"
      && (outageRecord.data.message ?? "").includes("HTTP 500"),
    { status: outage.status, stdout: outage.stdout.slice(0, 600) });
  const denial = await runReal(["watch", "--json", "--space", "viewdenial"]);
  const [denialRecord] = streamRecords(denial);
  check("control: a 4xx denial with the service's reason stays PERMISSION_DENIED",
    denial.status === 2 && denialRecord?.type === "error" && denialRecord.data.code === "PERMISSION_DENIED"
      && (denialRecord.data.message ?? "").includes("holds no admin scope"),
    { status: denial.status, stdout: denial.stdout.slice(0, 600) });

  finish();
} finally {
  intake.closeAllConnections();
  intake.close();
  for (const server of reproServers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(home, { recursive: true, force: true });
}
