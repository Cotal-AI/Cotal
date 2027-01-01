/**
 * The program that gets the one-time code for Cotal Cloud's window in the app (`bin/daemon/cloud-view-code.ts`): only the app gets one,
 * only Cotal Cloud is asked, and the saved sign-in shows up nowhere.
 *
 * The app is played by a copy of Node with the app's name, beside the copy that stands for the app's own Node. Cotal Cloud is played by a
 * server on this computer: a preload sends the program's requests there and changes nothing else about them.
 *
 * USER_HOME_CALLER_SELECTED: every sign-in here is made up, and is saved only in the folder that this suite makes and names.
 *
 * Run: pnpm smoke:daemon-cloud-view
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { saveIdpSession } from "@cotal-ai/auth";
import { createSuite, withDeadline } from "@cotal-ai/smoke-kit";
import { COTAL_CLOUD_IDP } from "@cotal-ai/workspace";
import { forTerminal } from "../../desktop/src/model.js";

const { check, finish } = createSuite();
const program = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist", "daemon", "cloud-view-code.js");
const root = realpathSync.native(mkdtempSync(join(process.platform === "win32" ? homedir() : tmpdir(), "cotal-cloud-view-")));
const exe = process.platform === "win32" ? ".exe" : "";
const TOKEN = "made-up-sign-in-of-this-computer", OTHER = "made-up-sign-in-of-another-server", INSIDE = "what-the-server-says-itself", CODE = "a".repeat(43);

/** An installation: the app, and the Node it brings. */
function install(folder: string): { app: string; node: string } {
  const at = join(root, folder), app = join(at, `cotal-desktop${exe}`), node = join(at, `cotal-node${exe}`);
  mkdirSync(at);
  for (const copy of [app, node]) copyFileSync(process.execPath, copy);
  return { app, node };
}
/** A Cotal home with these sign-ins. */
function home(name: string, sessions: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { mode: 0o700 });
  for (const [idp, token] of Object.entries(sessions)) saveIdpSession(dir, idp, { token, expiresAt: Date.now() + 3_600_000 });
  return dir;
}

interface Asked { path?: string; method?: string; authorization?: string; body: string }
const asked: Asked[] = [];
let answer = (_: ServerResponse): void => {};
const server = createServer((request: IncomingMessage, response) => {
  let body = "";
  request.on("data", part => { body += String(part); }).on("end", () => {
    asked.push({ path: request.url, method: request.method, authorization: request.headers.authorization, body });
    answer(response);
  });
});
const says = (status: number, body: string, headers: Record<string, string> = {}) => (response: ServerResponse): void => { response.writeHead(status, { "content-type": "application/json", ...headers }).end(body); };

interface Ended { frame?: { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } }; lines: number; asked: Asked[] }
const printed: string[] = [], started: ChildProcess[] = [];
/** Runs `command` to its end. Without an `app` above it, this suite is what started it. */
async function run(command: string[], more: Record<string, string>): Promise<Ended> {
  const before = asked.length;
  const child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: {
    ...Object.fromEntries(["PATH", "HOME", "USER", "LANG", "SystemRoot", "windir", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "ComSpec", "PATHEXT"].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
    DO_NOT_TRACK: "1", ...more,
  } });
  started.push(child);
  let out = "", err = "";
  child.stdout.on("data", part => { out += String(part); });
  child.stderr.on("data", part => { err += String(part); });
  await withDeadline(once(child, "close"), 60_000, "the program's end");
  printed.push(out, err);
  const lines = out.split("\n").filter(Boolean);
  return { frame: lines[0] === undefined ? undefined : JSON.parse(lines[0]) as Ended["frame"], lines: lines.length, asked: asked.slice(before) };
}

try {
  writeFileSync(join(root, "app.mjs"), `import { spawn } from "node:child_process";
const [program, ...args] = process.argv.slice(2);
spawn(program, args, { stdio: "inherit", windowsHide: true }).on("close", code => process.exit(code ?? 1));
`);
  writeFileSync(join(root, "stand-in.mjs"), `const real = globalThis.fetch, cloud = ${JSON.stringify(new URL(COTAL_CLOUD_IDP).origin)};
globalThis.fetch = (url, init) => {
  if (!String(url).startsWith(cloud + "/")) throw new Error("another server was asked");
  return real(process.env.STAND_IN + String(url).slice(cloud.length), init);
};
`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cloud = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const here = install("here"), elsewhere = install("elsewhere"), script = ["--import", pathToFileURL(join(root, "stand-in.mjs")).href, program];
  const signedIn = home("signed-in", { [COTAL_CLOUD_IDP]: TOKEN, "https://cotal.example/api/auth": OTHER });
  const ask = (more: Record<string, string> = {}, { app, node } = here) => run([app, join(root, "app.mjs"), node, ...script], { COTAL_HOME: signedIn, STAND_IN: cloud, ...more });

  // The code -------------------------------------------------------------------------------------------------------------------------
  answer = says(200, JSON.stringify({ code: CODE, expiresAt: INSIDE }));
  const got = await ask();
  check("the app gets the code, and nothing else that came with it", got.lines === 1 && got.frame?.ok === true && JSON.stringify(got.frame.result) === JSON.stringify({ code: CODE }), got);
  check("Cotal Cloud is asked once, with the sign-in that this computer holds for it", JSON.stringify(got.asked) === JSON.stringify([{ path: "/api/auth/handoff/code", method: "POST", authorization: `Bearer ${TOKEN}`, body: "{}" }]), got.asked.map(({ path, method, body }) => ({ path, method, body })));

  // What else Cotal Cloud can say -----------------------------------------------------------------------------------------------------
  const unknown = "Cotal Cloud gave an answer that this app doesn't know. Try again.", silent = "Cotal Cloud isn't answering. Check your connection, then try again.";
  for (const [what, how, code, message] of [
    ["that the sign-in is over", says(401, `{"error":"${INSIDE}"}`), "CREDENTIAL_EXPIRED", "Cotal Cloud doesn't accept the sign-in that is saved on this computer any more."],
    ["that it was asked too often", says(429, `{"error":"${INSIDE}"}`), "OPERATION_FAILED", "It was opened several times just now. Wait a minute, then try again."],
    ["that it failed", says(503, INSIDE), "OPERATION_FAILED", unknown],
    ["something that is no JSON", says(200, INSIDE), "OPERATION_FAILED", unknown],
    ["nothing in its answer", says(200, "null"), "OPERATION_FAILED", unknown],
    ["a code that is too short", says(200, JSON.stringify({ code: CODE.slice(1) })), "OPERATION_FAILED", unknown],
    ["a code with other letters in it", says(200, JSON.stringify({ code: `${CODE.slice(1)}"` })), "OPERATION_FAILED", unknown],
    ["to ask somewhere else", says(307, "", { location: "/api/auth/handoff/elsewhere" }), "OPERATION_FAILED", unknown],
  ] as const) {
    answer = how;
    const said = await ask();
    check(`it says ${what}: the app gets a sentence of its own, and one request went out`, said.lines === 1 && said.frame?.ok === false && said.frame.error?.code === code && said.frame.error.message === message && !forTerminal(message) && said.asked.length === 1, { frame: said.frame, asked: said.asked.length });
  }
  answer = () => {};
  const since = Date.now(), waited = await ask();
  check("a server that never answers is given up", waited.frame?.error?.message === silent && waited.asked.length === 1 && Date.now() - since < 40_000, { frame: waited.frame, ms: Date.now() - since });
  const away = await ask({ STAND_IN: "http://127.0.0.1:1" });
  check("so is one that isn't there", away.frame?.error?.message === silent && away.asked.length === 0, away.frame);

  // Without a sign-in -----------------------------------------------------------------------------------------------------------------
  answer = says(200, JSON.stringify({ code: CODE }));
  for (const [what, dir] of [["nobody signed in", home("nobody", {})], ["only another server's sign-in is here", home("other-server", { "https://cotal.example/api/auth": OTHER })]]) {
    const none = await ask({ COTAL_HOME: dir! });
    check(`where ${what}, nobody is asked`, none.frame?.error?.code === "NOT_SIGNED_IN" && none.asked.length === 0, none);
  }
  const damaged = home("damaged", { [COTAL_CLOUD_IDP]: TOKEN });
  writeFileSync(join(damaged, "idp-sessions.json"), `{ "${INSIDE}`, { mode: 0o600 });
  const unread = await ask({ COTAL_HOME: damaged });
  check("a saved sign-in that can't be read is said in one sentence", unread.frame?.error?.code === "OPERATION_FAILED" && unread.frame.error.message === "Cotal couldn't read the sign-in that is saved on this computer." && unread.asked.length === 0, unread);

  // Who may ask -----------------------------------------------------------------------------------------------------------------------
  const given = { COTAL_HOME: signedIn, STAND_IN: cloud };
  for (const [who, attempt] of [
    ["an agent's session (COTAL_LIFECYCLE_UID)", () => ask({ COTAL_LIFECYCLE_UID: "one" })],
    ["an agent's session (COTAL_MANAGER_INSTANCE)", () => ask({ COTAL_MANAGER_INSTANCE: "one" })],
    ["another program than the app", () => run([here.node, ...script], given)],
    ["the app of another installation", () => ask({}, { app: elsewhere.app, node: here.node })],
    ["a program of another name beside the app's Node", () => ask({}, { app: here.node, node: here.node })],
  ] as const) {
    const refused = await attempt();
    check(`${who} gets none, and nobody is asked`, refused.lines === 1 && refused.frame?.error?.code === "USAGE_INVALID" && refused.asked.length === 0, refused);
  }
  const again = await ask();
  check("control: the app still gets one", again.frame?.ok === true && again.asked.length === 1, again.frame);
  check("no run printed a sign-in, what the server said itself or a path of this computer", printed.length === 2 * started.length && started.length === 20 && printed.every(text => ![TOKEN, OTHER, INSIDE, root].some(secret => text.includes(secret))), { runs: started.length });
} finally {
  for (const child of started) child.kill();
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
finish();
