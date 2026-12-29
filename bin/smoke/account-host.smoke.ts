/**
 * The two values in a computer's report that let its account show the installations of one machine together: when they are equal, when they
 * are not, that they name nothing, and that the report leaves them out rather than not going out at all.
 *
 * Run: pnpm smoke:daemon-account-restart (one of its suites)
 */
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { requestAccountMachine, saveIdpSession, signedInMachineAccounts } from "@cotal-ai/auth";
import { bootIdentity, managerMachineId, osMachineId, type OsMachineId } from "@cotal-ai/workspace";
import { accountHost } from "../daemon/account-host.js";
import { pollAccountComputer } from "../daemon/account-retry.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];
privateUserHome();
const { check, finish } = createSuite(), HEX = /^[0-9a-f]{64}$/;
const root = mkdtempSync(join(tmpdir(), "host-values-"));
const me = { issuer: "https://one.example", sub: "owner" };
const machine = (id: string): OsMachineId => ({ platform: "linux", bytes: Buffer.from(id) });
const on = (id: string, boot: string | undefined, account = me) => accountHost(account, { machine: () => machine(id), boot: () => boot });

const first = on("a".repeat(32), "boot-1")!;
check("both values are hashes", HEX.test(first.machine) && HEX.test(first.boot) && first.machine !== first.boot, first);
check("another installation on the machine gives the same two", JSON.stringify(on("a".repeat(32), "boot-1")) === JSON.stringify(first));
const later = on("a".repeat(32), "boot-2")!;
check("after a new start of the system the machine is the same and the start is not", later.machine === first.machine && later.boot !== first.boot);
const other = on("b".repeat(32), "boot-1")!;
check("another machine shares neither, not even with the same start", other.machine !== first.machine && other.boot !== first.boot);
const strangers = [{ ...me, sub: "somebody" }, { ...me, issuer: "https://two.example" }, { issuer: `${me.issuer}","owner`, sub: "" }, { issuer: "", sub: `${me.issuer}owner` }].map(account => on("a".repeat(32), "boot-1", account)!);
check("no other account gets a value of this one, also when its names join to the same text", new Set([first, ...strangers].flatMap(one => [one.machine, one.boot])).size === 10, strangers);
check("an unreadable machine ID gives nothing", accountHost(me, { machine: () => { throw new Error("no ID"); }, boot: () => "boot-1" }) === undefined);
check("an unreadable start gives nothing", on("a".repeat(32), undefined) === undefined);
const windows = (source: "tpm" | undefined) => accountHost(me, { machine: () => ({ platform: "win32", bytes: Buffer.from("1234", "hex"), source }), boot: () => "7" });
check("on Windows an ID from no known module gives nothing, and one from a known module does", windows(undefined) === undefined && HEX.test(windows("tpm")!.machine));

const own = accountHost(me);
let named: string | undefined;
try { named = managerMachineId(); } catch { /* This system has no ID to read, so it gives no values either. */ }
if (named === undefined || bootIdentity() === undefined) check("this system has nothing to read, so it sends nothing", own === undefined, own);
else {
  const id = osMachineId().bytes, boot = bootIdentity()!;
  check("this machine gives both, and the same again", own !== undefined && JSON.stringify(accountHost(me)) === JSON.stringify(own), own);
  const readable = [id.toString(), id.toString("hex"), boot, named, createHash("sha256").update(id).digest("hex"), createHmac("sha256", id).update("cotal manager host").digest("hex")];
  check("neither value is the ID, the start, or what a Manager publishes", readable.every(text => text !== own!.machine && text !== own!.boot && !JSON.stringify(own).includes(text)));
}

const seen: Record<string, unknown>[] = [];
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  let body = "";
  req.on("data", chunk => { body += String(chunk); }).on("end", () => {
    const id = req.url!.split("/")[4]!;
    if (req.method === "PUT") { seen.push(JSON.parse(body) as Record<string, unknown>); res.end(JSON.stringify({ v: 1, machine: { id, lastSeenAt: new Date().toISOString(), revision: 1 } })); }
    else res.end(JSON.stringify({ v: 1, machineId: id, revision: 1, bindingRevisions: {}, account: { idpUrl, issuer, sub: "owner" }, spaces: [] }));
  });
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${issuer}/api/auth`;
try {
  const report = async (name: string) => {
    const home = join(root, name); mkdirSync(home, { mode: 0o700 });
    saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 });
    const context = { state: {}, lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0 } as unknown as Parameters<typeof pollAccountComputer>[8];
    const lines: string[] = [], hook = () => { throw new Error("the report was answered"); };
    const reconciler = { hostedManagers: () => [], managerStartFailures: () => [], apply: async () => {} } as never;
    await pollAccountComputer(home, signedInMachineAccounts(home)[0]!, crypto.randomUUID(), name, "test", undefined, undefined, reconciler, context, new AbortController().signal, { beginRetry: hook, requireSignIn: hook, finishRetry: () => {}, log: line => { lines.push(line); } });
    return { sent: seen.at(-1)!, lines };
  };
  const one = await report("one"), two = await report("two"), here = accountHost({ issuer, sub: "owner" });
  check("two installations on this machine report the same two values", here !== undefined && JSON.stringify(one.sent.host) === JSON.stringify(here) && JSON.stringify(two.sent.host) === JSON.stringify(here), here ? [one.sent.host, two.sent.host, here] : "this system has no machine ID or start to read, so nothing was reported");
  check("no line of the service's log holds them", [...one.lines, ...two.lines].length === 0, [...one.lines, ...two.lines]);
  const managers = (count: number) => Array.from({ length: count }, (_, i) => ({ spaceId: `space-${i}-`.padEnd(40, "m"), instanceId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
  const size = (metadata: object) => Buffer.byteLength(JSON.stringify(metadata)), limit = 16_384;
  const base = { platform: "linux" as const, daemonVersion: "test", managers: managers(90), host: { machine: "a".repeat(64), boot: "b".repeat(64) } };
  const { host, ...without } = base, room = limit - size({ name: "", ...without });
  const send = async (length: number) => { await requestAccountMachine({ dir: join(root, "one"), idpUrl, machineId: crypto.randomUUID(), method: "PUT", metadata: { name: "n".repeat(length), ...base } }); return seen.at(-1)!; };
  const full = await send(room);
  check("a report that is full without them goes out without them, and with the rest whole", size(full) === limit && !("host" in full) && JSON.stringify(full.managers) === JSON.stringify(base.managers), size(full));
  const small = await send(1);
  check("one with room carries them", JSON.stringify(small.host) === JSON.stringify(host), small.host);
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
finish();
