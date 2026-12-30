/** `cotal doctor broker` against a real broker: open and closed connections with the broker's own reason, names as text,
 *  the storage, and the answers where a space has no system account or its key folder is elsewhere. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { createUser, fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { authDir, loadSpaceAuth, recordMesh, systemSigningSeedKey } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, SMOKE_BROKER_TOKEN } from "@cotal-ai/smoke-kit";

const suite = createSuite();
const bin = resolve(import.meta.dirname, "../../../bin/dist/cotal.js");
const sandbox = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}doctor-broker-`));
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "FORCE_COLOR"));
const NAME = "looks \u001b[31mred\nand $(id)", ESCAPED = "looks \\u001b[31mred\\u000aand $(id)";

interface Row { name: string; since: string; pendingBytes: number; closedAt?: string; reason?: string }
interface Envelope {
  command?: string;
  error?: { code?: string; message?: string; remedy?: string };
  result?: {
    connections?: { state: string; reason?: string; open?: { total: number; connections: Row[] }; closed?: { total: number; connections: Row[] } };
    storage?: { storedBytes: number | null; full: boolean; logged: { state: string } };
  };
}

function stack(name: string) {
  const root = join(sandbox, name), home = join(root, "home"), xdg = join(root, "xdg");
  for (const dir of [root, home, xdg]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = { ...inherited, HOME: home, USERPROFILE: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1" };
  const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
  const run = (...args: string[]) => {
    const options = { cwd: root, env, encoding: "utf8" as const, timeout: 90_000 };
    assertSmokeSandboxDown(anchor, args, options);
    const child = spawnSync(process.execPath, [bin, ...args], options);
    let envelope: Envelope | undefined;
    try { envelope = JSON.parse(child.stdout) as Envelope; } catch { envelope = undefined; }
    return { status: child.status, text: child.stdout + child.stderr, envelope };
  };
  return { root, home, run };
}

/** A stack of its own with a broker and no Manager. */
function start(run: ReturnType<typeof stack>["run"], root: string, space: string, server: string, ...more: string[]): boolean {
  for (const args of [["space", "create", space, "--root", root], ["up", "--space", space, "--server", server, "--detach", "--no-manager", "--json", ...more]]) {
    const done = run(...args);
    if (done.status !== 0) { console.log(done.text); return false; }
  }
  return true;
}

let clean = true;
const open: NatsConnection[] = [];
try {
  const space = "doctor-broker", { root, home, run } = stack("auth");
  const server = `nats://127.0.0.1:${await freePort()}`;
  suite.check("the stack starts", start(run, root, space, server), root);
  try {
    const auth = loadSpaceAuth(authDir(root), space)!;
    const enc = new TextEncoder();
    /** A client of the space whose sign-in ends after `seconds`. */
    const join_ = async (name: string, seconds: number): Promise<NatsConnection> => {
      const user = createUser();
      const jwt = await encodeUser("visitor", fromPublic(user.getPublicKey()), fromPublic(auth.account.pub), { pub: { allow: ["zz.>"] }, sub: { allow: ["zz.>"] } },
        { signer: fromSeed(enc.encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + seconds });
      return connect({ servers: server, name, authenticator: credsAuthenticator(fmtCreds(jwt, user)), reconnect: false });
    };
    open.push(await join_("stays", 600), await join_(NAME, 600));
    await (await join_("short visit", 600)).close();
    const expired = await join_("sign-in runs out", 3);
    await Promise.race([expired.closed(), new Promise((done) => setTimeout(done, 20_000))]);

    const json = run("doctor", "broker", "--space", space, "--json"), read = json.envelope?.result?.connections;
    suite.check("it reads the broker and names itself", json.status === 0 && json.envelope?.command === "doctor broker" && read?.state === "read", json.text);
    const stays = read?.open?.connections.find((row) => row.name === "stays");
    suite.check("an open connection is listed with its name, its start and the bytes that wait", stays !== undefined && Number.isFinite(Date.parse(stays.since)) && stays.pendingBytes === 0 && stays.closedAt === undefined, read?.open);
    suite.check("a name with control characters is shown as text", read?.open?.connections.some((row) => row.name === ESCAPED) === true, read?.open);
    const closed = (name: string) => read?.closed?.connections.find((row) => row.name === name);
    suite.check("a closed connection has the broker's own reason", closed("short visit")?.reason === "Client Closed" && closed("sign-in runs out")?.reason === "Authentication Expired" && Number.isFinite(Date.parse(closed("short visit")?.closedAt ?? "")), read?.closed);
    suite.check("no address, sign-in or subscription of a connection is in the report", !/"(ip|port|jwt|issuer_key|authorized_user|subscriptions\w*)"|eyJ/.test(json.text), json.text.slice(0, 2_000));
    const storage = json.envelope?.result?.storage;
    suite.check("the storage is in the report", typeof storage?.storedBytes === "number" && !storage.full && storage.logged.state === "none-recorded", storage);

    const plain = run("doctor", "broker", "--plain");
    suite.check("in the space's folder it needs no name, and a person reads the same",
      plain.status === 0 && plain.text.includes("Authentication Expired") && plain.text.includes("Client Closed") && plain.text.includes(ESCAPED) && !plain.text.includes("\u001b") && /Broker log: +no failed write/.test(plain.text), plain.text);
    const fix = run("doctor", "broker", "--fix", "--json");
    suite.check("it takes no --fix", fix.status === 1 && fix.envelope?.error?.code === "USAGE_INVALID", fix.text);

    rmSync(join(root, ".cotal", systemSigningSeedKey(space)));
    const unsigned = run("doctor", "broker", "--space", space, "--json");
    suite.check("without the broker's system key it refuses and names the rotation", unsigned.status === 2 && unsigned.envelope?.error?.code === "AUTH_REQUIRED" && unsigned.envelope.error.remedy?.includes("`cotal up --rotate-sys`") === true, unsigned.text);

    // A space that somebody else hosts, as a sign-in records it. No broker of it is asked.
    process.env.COTAL_HOME = home;
    const sentinelCredsPath = join(home, "sentinel.creds");
    writeFileSync(sentinelCredsPath, "fixture", { mode: 0o600 });
    recordMesh({
      space: "hosted-elsewhere", server: "nats://127.0.0.1:9", root: home, mode: "user", origin: "manual", ts: new Date(0).toISOString(),
      userAuth: { provider: "cotal", idp: { url: "https://idp.example.test", issuer: "https://idp.example.test", audience: "cotal-mesh" }, remote: true, sentinelCredsPath },
    });
    const elsewhere = run("doctor", "broker", "--space", "hosted-elsewhere", "--json");
    suite.check("a space whose broker runs elsewhere is refused before anything is asked", elsewhere.status === 2 && elsewhere.envelope?.error?.code === "UNSUPPORTED" && elsewhere.envelope.error.message?.includes("runs elsewhere") === true, elsewhere.text);
  } finally {
    await Promise.all(open.map((nc) => nc.close().catch(() => {})));
    const down = run("down", "--yes");
    suite.check("the stack stops", down.status === 0, down.text);
    clean &&= down.status === 0;
  }

  const plainMesh = stack("open");
  suite.check("an open stack starts", start(plainMesh.run, plainMesh.root, "doctor-open", `nats://127.0.0.1:${await freePort()}`, "--open"), plainMesh.root);
  try {
    const report = plainMesh.run("doctor", "broker", "--json"), result = report.envelope?.result;
    suite.check("an open space says that it has no system account and shows the storage", report.status === 0 && result?.connections?.state === "not-available" && result.connections.reason?.includes("no system account") === true && typeof result.storage?.storedBytes === "number", report.text);
  } finally {
    const down = plainMesh.run("down", "--yes");
    suite.check("the open stack stops", down.status === 0, down.text);
    clean &&= down.status === 0;
  }
} finally {
  if (clean) rmSync(sandbox, { recursive: true, force: true });
  else console.error(`Retained owned fixture for inspection: ${sandbox}`);
}
suite.finish();
process.exit(process.exitCode ?? 0);
