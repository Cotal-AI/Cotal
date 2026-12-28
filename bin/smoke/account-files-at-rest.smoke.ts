/** The background service gets an account's list every few seconds. While it brings nothing new, the files of its spaces stay as they are. What
 *  somebody changed or loosened meanwhile is put right by the next list. A stand-in account host answers the sign-in, and a stub Manager starts at once. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { saveIdpSession } from "@cotal-ai/auth";
import { privateUserHome, skipSuite } from "@cotal-ai/smoke-kit";
import { lookBeforeHardening, meshFile, readMesh, recordMeshes } from "@cotal-ai/workspace";

if (process.platform !== "linux" && process.platform !== "win32") skipSuite("a file here can have an access list that its mode does not show, so it is written every time");
const windows = process.platform === "win32", USERS = "*S-1-5-32-545";
privateUserHome();
const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-files-at-rest-"));
const home = join(root, "cotal"), daemon = join(home, "daemon");
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
mkdirSync(daemon, { recursive: true, mode: 0o700 });

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/token") { res.end(JSON.stringify({ token: `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub: "person", exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}` })); return; }
  res.writeHead(404); res.end("{}");
});
await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${origin}/api/auth`;
const account = { idpUrl, issuer: origin, sub: "person", ownerKey: createHash("sha256").update(`${origin}\0person`).digest("hex"), catalogUrl: `${origin}/api/spaces` };
const names = new Map([["one", "One"], ["two", "Two"]]);
const row = (slug: string) => ({ id: `id-${slug}`, slug, name: names.get(slug)!, kind: "team", role: "member", registration: {
  space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
  userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange` } },
} });

// The programs that this process starts. On Windows an access list is set by one.
const programs: string[] = [], { execFileSync } = childProcess, run = execFileSync as unknown as (...all: unknown[]) => unknown;
const execFiles = (value: unknown) => { Object.defineProperty(childProcess, "execFileSync", { value, configurable: true, writable: true, enumerable: true }); syncBuiltinESMExports(); };
execFiles((file: string, ...rest: unknown[]) => { programs.push(basename(file)); return run(file, ...rest); });
const icacls = (...args: string[]) => String(execFileSync("icacls", args, { stdio: "pipe" }));

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok   ${name}`); };
try {
  saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "person", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
  const answering = new Set<string>(), view = (space: string) => ({ space, state: answering.has(space) ? "answering" : "stopped", restarts: 0, instanceId: "fixture" });
  const reconciler = createAccountReconciler(home, {
    register: async () => ({ outcome: "refused" }), connect: async () => ({ state: "not-requested" }), status: () => ({ state: "not-requested" }),
    disconnect: async (space: string) => ({ space, state: "disconnected", message: "" }), resume: async () => [], close: async () => {},
  } as never, {
    status: view, refresh: async (space: string) => view(space), startupFailure: () => undefined, hasLiveChild: () => false, disconnect: async () => ({}),
    start: async (space: string) => { answering.add(space); return view(space); },
  } as never);
  // As the service does it, which on Windows looks at an access list before it sets one.
  lookBeforeHardening();
  const list = async (fresh = false) => {
    const spaces = [...names.keys()].map(row);
    await reconciler.apply(account as never, { v: 1, account, spaces } as never, 1, Object.fromEntries(spaces.map(item => [item.id, 1])), fresh);
    await reconciler.settled();
  };
  const said = () => [...names.keys()].map(space => reconciler.view().find(item => item.space === space)?.lastRefusal);

  await list(true);
  assert.deepEqual([[...answering].sort(), said()], [["one", "two"], [undefined, undefined]]);
  const sentinel = readMesh("one")!.userAuth!.sentinelCredsPath!, entry = meshFile("one"), custody = join(daemon, "account-spaces.json");
  const files = [sentinel, readMesh("two")!.userAuth!.sentinelCredsPath!, entry, meshFile("two"), custody];
  const stand = (path: string) => { const { ino, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true }); return `${ino} ${mtimeNs} ${ctimeNs}`; };
  /** Whether nobody but this account can read it, told by the system itself. On Windows the entry for every user of the computer is looked for. */
  const isPrivate = (path: string) => windows ? !/S-1-5-32-545|\\Users:|\(I\)/.test(icacls(path)) : (lstatSync(path).mode & 0o7777) === (lstatSync(path).isDirectory() ? 0o700 : 0o600);
  const first = files.map(stand);
  assert.equal(new Set(files).size, 5);
  assert.ok([...files, ...files.map(dirname)].every(isPrivate));
  await pause(100);
  programs.length = 0;
  for (let i = 0; i < 3; i++) await list(i === 2);
  assert.deepEqual([files.map(stand), programs.filter(name => /icacls/i.test(name))], [first, []]);
  ok("lists that bring nothing new write no file, and start no program to protect one");

  /** What a file says, without the times at which its entry was recorded. */
  const says = (path: string) => path === entry ? JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ts: "", catalogFetchedAt: "" }) : readFileSync(path, "utf8");
  const otherWords = (path: string) => path === entry ? readFileSync(path, "utf8").replace("nats://127.0.0.1:1", "nats://127.0.0.1:2") : path === custody ? '{"v":1,"spaces":{}}' : "somebody else's";
  const ways: [string, (path: string) => void][] = [
    ["other content", path => { writeFileSync(path, otherWords(path)); }],
    ["readable by others", path => { if (windows) icacls(path, "/grant", `${USERS}:(R)`); else chmodSync(path, 0o644); }],
    ...windows ? [["taking on what its folder passes on", (path: string) => { icacls(path, "/inheritance:e"); }] as [string, (path: string) => void]]
      : [["a link to the same content", (path: string) => { const other = join(root, "elsewhere"); copyFileSync(path, other); chmodSync(other, 0o600); rmSync(path); symlinkSync(other, path); }] as [string, (path: string) => void]],
    // An entry that is gone means that somebody took the space off this computer.
    ["gone", path => { if (path !== entry) rmSync(path); }],
  ];
  let put = 0;
  for (const path of [sentinel, entry, custody]) for (const [what, change] of ways) {
    const before = says(path), stood = stand(path);
    change(path);
    if (what === "gone" && path === entry) continue;
    await list();
    assert.deepEqual([says(path), lstatSync(path).isFile(), isPrivate(path), stand(path) !== stood], [before, true, true, true], `${basename(path)}: ${what}`);
    put++;
  }
  assert.equal(put, 11);
  ok("a file that somebody changed, loosened, replaced or removed is written and protected again");

  const folders = [...new Set(files.map(dirname))];
  assert.equal(folders.length, 4);
  for (const folder of folders) {
    if (windows) icacls(folder, "/grant", `${USERS}:(OI)(CI)(RX)`); else chmodSync(folder, 0o755);
    assert.equal(isPrivate(folder), false);
    await list();
    assert.equal(isPrivate(folder), true, folder);
  }
  ok("so is a folder of theirs that others may read");

  const { ts, catalogName } = readMesh("one")!;
  await pause(20);
  await list();
  assert.deepEqual([readMesh("one")!.ts, catalogName], [ts, "One"]);
  names.set("one", "Another name");
  await list(true);
  const renamed = readMesh("one")!;
  assert.ok(renamed.catalogName === "Another name" && renamed.ts > ts, JSON.stringify(renamed));
  recordMeshes([{ ...renamed, catalogError: "refresh failed" }]);
  await list();
  assert.equal(readMesh("one")!.catalogError, undefined);
  assert.deepEqual(said(), [undefined, undefined]);
  ok("an entry keeps its time until the list says something new, and loses the error of an earlier refresh");
} finally {
  execFiles(execFileSync);
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks} checks passed`);
