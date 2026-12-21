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
 * gone between the two exchanges. No broker, IdP or auth service is started; the refusal happens
 * before any dial.
 *
 * Run: pnpm build && pnpm exec tsx implementations/cli/smoke/user-view-refusal.smoke.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { recordMesh } from "@cotal-ai/workspace";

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
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
// Set before recordMesh: the registry is written under COTAL_HOME, never under ~/.cotal.
process.env.COTAL_HOME = join(home, ".cotal");

const space = "view-refusal";
const idpUrl = "https://idp.example/api/auth";
const sentence = `not logged in to ${idpUrl} - this space requires a user identity and there is no anonymous fallback; run \`cotal login --idp ${idpUrl}\` to sign in again`;
recordMesh({
  space,
  // Never dialed: a user-mode connect mints its bearer off the login state, and the view exchange
  // refuses before any observer opens.
  server: "nats://127.0.0.1:1",
  root: project,
  mode: "user",
  origin: "manual",
  userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: "https://idp.example", audience: "https://idp.example" } },
  ts: new Date().toISOString(),
});

const HOST_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"),
);
const env = {
  ...HOST_ENV, ...smokeTelemetryOff, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
  COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
};
const fixture = new URL("./fixtures/user-view-refusal.mjs", import.meta.url).href;
const run = (args: string[]) => {
  const r = spawnSync(process.execPath, ["--import", fixture, BIN, ...args], { cwd: project, env, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
/** Colour codes off and wrapping collapsed, so a wrapped report line still matches its sentence. */
const flat = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, " ").replace(/\s+/g, " ").trim();
const shown = (r: ReturnType<typeof run>) => ({ status: r.status, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 700) });

// The bare form: one red line and exit 1 while the exiting helper holds the view mint; the
// classified report and exit 2 once the refusal leaves through the kernel.
const plain = run(["watch", "--plain", "--space", space]);
check("a refused view without --json exits 2 with the AUTH_REQUIRED report, not one red line and exit 1",
  plain.status === 2 && !plain.stderr.startsWith("✗") && /Code:\s+AUTH_REQUIRED\n/.test(plain.stderr) && flat(plain.stderr).includes(flat(sentence)),
  shown(plain));
check("the plain refusal heads the report with the space and keeps the login remedy",
  new RegExp(`^Mesh: ${space}$`, "m").test(plain.stderr) && plain.stderr.includes(`cotal login --idp ${idpUrl}`), shown(plain));

// The stream form: the error record carries the refusal under its own code, ahead of end.
const json = run(["watch", "--json", "--space", space]);
const records = json.stdout.split("\n").filter(Boolean).map((line) =>
  JSON.parse(line) as { type: string; target: { space?: string }; data: { code?: string; message?: string } });
check("a refused view under --json is one AUTH_REQUIRED error record ahead of end, exit 2",
  json.status === 2 && records.length === 2 && records[0]?.type === "error" && records[0].data.code === "AUTH_REQUIRED"
    && records[0].data.message === sentence && records[1]?.type === "end",
  shown(json));
check("the record names the space the connect resolved, so the refusal is the view exchange, not the connect",
  records[0]?.target?.space === space, records[0]?.target);

// The legacy commands with no structured output: the same refusal reaches the kernel as a
// classified failure, so they end with its report and exit 2, not one red line and exit 1.
const consoleRun = run(["console", "--plain", "--space", space]);
check("a refused admin view ends console with the AUTH_REQUIRED report, exit 2",
  consoleRun.status === 2 && !consoleRun.stderr.startsWith("✗") && /Code:\s+AUTH_REQUIRED\n/.test(consoleRun.stderr) && flat(consoleRun.stderr).includes(flat(sentence)),
  shown(consoleRun));

const cleanRun = run(["clean", "history", "--force", "--space", space]);
check("a refused purger view ends clean history with the AUTH_REQUIRED report, exit 2, and purges nothing",
  cleanRun.status === 2 && cleanRun.stdout === "" && !cleanRun.stderr.startsWith("✗") && /Code:\s+AUTH_REQUIRED\n/.test(cleanRun.stderr) && flat(cleanRun.stderr).includes(flat(sentence)),
  shown(cleanRun));

finish();
