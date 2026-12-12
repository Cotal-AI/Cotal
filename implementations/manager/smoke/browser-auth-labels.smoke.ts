import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { authBrowserContractSource, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, loadServiceKeys, startAuthService } from "@cotal-ai/auth";
import { buildClusterArtifacts, describeEndpoint, dialerFor, DISPLAY_LABEL_CONTRACTS, EpEnvelopeError, mintCreds, mintLifecycleUid, newIdentity,
  resolveDisplayLabelCall, seedChannelRegistry, setupSpaceStreams, standaloneConnectOpts } from "@cotal-ai/core";
import { generateBrowserContracts } from "@cotal-ai/core/browser-validators-build";
import { createSuite, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { processGroupMembers } from "@cotal-ai/workspace";
import { jetstreamManager } from "@nats-io/jetstream";
import { build } from "esbuild";
import { authClusterArtifacts } from "../../auth/src/auth-service-contract.js";
import { openAuthorityClient } from "../../auth/src/authority-client.js";
import { startHostedAuthFixture, type HostedAuthAccount } from "../../auth/smoke/_hosted-auth-fixture.js";
import { HIDDEN, LARGE, MAX_PAYLOAD, seedBatchRows, watchBatchReads } from "./browser-auth-labels-batch.js";
import { stageRetirementTarget } from "./browser-auth-labels-retirement.js";
import { RELEASE_CHANNEL, revokeReadAfterCommit } from "./browser-auth-labels-access.js";
import { gradeReview, type ReviewResult } from "./browser-auth-labels-review.js";
import { nodeLabelBudget, nodeLabelReplies, overlappingLabelCluster, restoredReply, startLabelReplyFixture } from "./browser-auth-labels-replies.js";

const suite = createSuite();
const CHANNEL = "labels.shared";
suite.check("the auth package exports its browser contract source", typeof authBrowserContractSource === "function");
const source = authBrowserContractSource();
const { document, closureDigest } = authClusterArtifacts();
const generated = generateBrowserContracts([source]);
const digests = new Set(document.commands.flatMap(row => [row.inputDigest, row.outputDigest]));
suite.check("build-time generation includes each command's input and output closures", generated.clusters === 1 &&
  generated.closures === digests.size && Object.entries(DISPLAY_LABEL_CONTRACTS).every(([name, contract]) => {
    const row = document.commands.find(command => command.name === name);
    return row?.inputDigest === contract.input.closureDigest && row.outputDigest === contract.output.closureDigest;
  }));
await live();
assert.equal(suite.passed() + suite.failed(), 58);
suite.finish();

function browserExecutable() {
  const named = process.env.COTAL_SMOKE_BROWSER;
  if (named) {
    assert.ok(existsSync(named), "COTAL_SMOKE_BROWSER must name an installed browser");
    return named;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of ["chrome-headless-shell", "chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
      const path = join(dir, name);
      if (existsSync(path)) return path;
    }
  }
  throw new Error("browser-auth-labels requires a Chromium-family browser");
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

async function buildPage() {
  // Keep the validators for both builds available to the page. Only the cluster document is stale.
  const old = buildClusterArtifacts({ ...document, revision: 1, commands: document.commands.filter(row => row.name === "retire-lifecycle") });
  const overlap = overlappingLabelCluster(authClusterArtifacts());
  // Only a revision above the served one: the host has no earlier revision to fall back to.
  const later = buildClusterArtifacts({ ...document, revision: document.revision + 1, commands: document.commands.filter(row => row.name === "retire-lifecycle") });
  const newer = generateBrowserContracts([{ ...source, document: later.document, clusterDigest: later.closureDigest }]);
  const stale = generateBrowserContracts([
    { ...source, document: old.document, clusterDigest: old.closureDigest },
    { ...source, label: "fixture", document: overlap.document, clusterDigest: overlap.closureDigest },
  ]);
  const texts: Record<string, string> = { "virtual:auth-contracts": generated.text, "virtual:old-auth-contracts": stale.text, "virtual:newer-auth-contracts": newer.text };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./browser-auth-labels.page.mjs", import.meta.url))],
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, metafile: true,
    plugins: [{ name: "auth-contracts", setup(b) {
      b.onResolve({ filter: /^virtual:(?:old-|newer-)?auth-contracts$/ }, args => ({ path: args.path, namespace: "contracts" }));
      b.onLoad({ filter: /.*/, namespace: "contracts" }, args => ({ contents: texts[args.path]!,
        loader: "js", resolveDir: fileURLToPath(new URL("../../../packages/core/", import.meta.url)) }));
    } }],
  });
  suite.check("the page bundles the public browser control entry with no external imports",
    Object.keys(bundle.metafile.inputs).some(path => path.includes("browser-control")) &&
    Object.values(bundle.metafile.outputs).every(output => output.imports.every(row => !row.external)));
  return bundle.outputFiles[0]!.text;
}

async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type Observation = { thrown?: boolean; code?: string; outcome?: string; message?: string; unanswered?: boolean;
  valid?: boolean; reply?: { ok: boolean; data?: unknown; error?: { code: string; outcome?: string; message: string; details?: { kind: string }[] } } };
type Batch = { absent: Observation; hidden: Observation; wire: number[][]; large: Observation; over: Observation; publishedOver: number };
type Retirement = Awaited<ReturnType<typeof stageRetirementTarget>>;
type BatchPrincipal = Parameters<typeof seedBatchRows>[2];
type Calls = Partial<Record<string, Observation>>;
type Sent = { label: number; nonClassLabel: number; binds: unknown[] };
type InvalidName = { channel: string; valid: boolean; result: Observation; published: number };
type BrowserResult = Observation & ReviewResult & {
  allowed?: Observation & { mismatch: Observation; fallback: Observation & { opened?: boolean; names?: string[]; fallback?: boolean; labelList?: Observation }; before: { describe: number; label: number }; caller: unknown; calls: Calls; sent: Sent;
    batch: Batch; retirement: Observation; invalidNames: InvalidName[] };
  denied?: Record<string, Observation & { calls?: Calls; sent?: Sent }>;
  violations?: string[];
  fixtureReplies?: Observation & { replies?: Observation[]; older?: Observation[]; timeout?: Observation; restored?: Observation[];
    scoped?: (Observation & { names?: string[]; capability?: string })[] };
};

async function driveBrowser(browser: string, script: string, config: { space: string; wsServers: string; sentinelCreds: string; channel: string;
  retirement: Retirement["config"]; replies: Awaited<ReturnType<typeof startLabelReplyFixture>>["browser"] },
  exchange: (kind: string) => Promise<Response>, seedBatch: (principal: BatchPrincipal) => Promise<void>,
  restartAuth: () => Promise<void>, marker: string): Promise<BrowserResult> {
  assert.ok(process.platform === "linux" || process.platform === "darwin", "browser smoke requires owned process-group observation");
  const csp = `default-src 'none'; script-src 'self'; connect-src 'self' ${config.wsServers} ${config.replies.wsServers}; base-uri 'none'; form-action 'none'`;
  let resolve!: (result: BrowserResult) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<BrowserResult>((accept, refuse) => { resolve = accept; reject = refuse; });
  const page = createServer((request, res) => void (async () => {
    if (request.method === "GET" && request.url === "/") {
      res.writeHead(200, { "content-type": "text/html", "content-security-policy": csp });
      res.end('<!doctype html><meta charset="utf-8"><script type="module" src="/page.js"></script>');
    } else if (request.method === "GET" && request.url === "/page.js") {
      res.writeHead(200, { "content-type": "text/javascript" }); res.end(script);
    } else if (request.method === "GET" && request.url === "/config") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ...config, hidden: HIDDEN, large: LARGE, release: RELEASE_CHANNEL }));
    } else if (request.method === "POST" && request.url === "/restart-auth") {
      await restartAuth(); res.writeHead(204); res.end();
    } else if (request.method === "POST" && request.url === "/seed-batch") {
      await seedBatch(await readJson<BatchPrincipal>(request)); res.writeHead(204); res.end();
    } else if (request.method === "POST" && request.url?.startsWith("/exchange/")) {
      const response = await exchange(request.url.slice("/exchange/".length));
      res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(await response.text());
    } else if (request.method === "POST" && request.url === "/result") {
      const result = await readJson<BrowserResult>(request);
      res.writeHead(204); res.end(); resolve(result);
    } else { res.writeHead(404); res.end(); }
  })().catch(error => { res.destroy(); reject(error); }));
  const url = await listen(page);
  const profile = mkdtempSync(join(tmpdir(), "browser-auth-labels-"));
  const wrapper = fileURLToPath(new URL("./browser-auth-labels-wrapper.mjs", import.meta.url));
  const chrome = spawn(process.execPath, [wrapper, browser, marker, profile, "--headless", "--no-sandbox", "--disable-gpu", "--disable-extensions", `--user-data-dir=${profile}`, url],
    { detached: true, stdio: ["ignore", "ignore", "pipe"],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))) });
  let diagnostics = "";
  chrome.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  const onExit = () => signalBrowserGroup(chrome.pid, "SIGKILL");
  process.once("exit", onExit);
  chrome.once("error", reject);
  chrome.once("exit", code => reject(new Error(`browser exited ${code}: ${diagnostics}`)));
  const timer = setTimeout(() => reject(new Error(`browser did not post results: ${diagnostics}`)), 60_000);
  try { return await promise; }
  finally {
    clearTimeout(timer);
    try {
      await stopBrowser(chrome, profile);
      rmSync(profile, { recursive: true, force: true });
    } finally {
      process.removeListener("exit", onExit);
      page.closeAllConnections();
      await close(page);
    }
  }
}

function signalBrowserGroup(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (pid === undefined) return false;
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function stopBrowser(chrome: ChildProcess, profile: string) {
  const pid = chrome.pid;
  if (pid === undefined) return;
  const waitForGroup = async (ms: number) => {
    const deadline = performance.now() + ms;
    do {
      if (!signalBrowserGroup(pid, 0) || processGroupMembers(pid).length === 0) return true;
      await delay(25);
    } while (performance.now() < deadline);
    return false;
  };
  try {
    signalBrowserGroup(pid, "SIGTERM");
    if (!await waitForGroup(3000)) {
      signalBrowserGroup(pid, "SIGKILL");
      if (!await waitForGroup(3000)) throw new Error("the owned browser group still has live processes");
    }
    await killAndAwaitExit(chrome, "SIGKILL");
    assert.ok(chrome.exitCode !== null || chrome.signalCode !== null, "browser wrapper exit is unconfirmed");
  } catch (cause) {
    throw new Error(`browser profile retained at ${profile}: could not confirm group exit`, { cause });
  }
}

async function readAudit(account: HostedAuthAccount, server: string) {
  const bucket = `cotal_display_labels_${account.space}`;
  const stream = `KV_${bucket}`;
  const next_by_subj = `$KV.${bucket}.channel.${CHANNEL}`;
  const keys = await loadServiceKeys(account.store, account.space);
  assert.ok(keys);
  const reader = await openAuthorityClient({ server, space: account.space, dataAccount: keys.dataAccount, log: console.error,
    label: "smoke:label-audit-reader", grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(reader.nc);
    const last = await jsm.streams.getMessage(stream, { last_by_subj: next_by_subj });
    assert.ok(last);
    const rows = [];
    for (let seq = 1; seq <= last.seq;) {
      const request = { seq, next_by_subj };
      const entry = await jsm.streams.getMessage(stream, request);
      assert.ok(entry);
      rows.push(entry.json<{ version: number; labels: string[]; audit: { operation: string; principal: unknown } }>());
      seq = entry.seq + 1;
    }
    return rows;
  } finally { await reader.close(); }
}

function grade(result: BrowserResult) {
  const { allowed, denied, violations } = result;
  suite.check("the strict-CSP page reports no policy violations", violations?.length === 0, result.thrown ? result : violations);
  suite.check("a cluster digest the host holds no earlier revision for is refused after describe and before any label publish",
    allowed?.mismatch?.code === "unsupported-version" && allowed.mismatch.outcome === "not-executed" &&
    !!allowed.mismatch.message?.includes("no host-generated contracts") && allowed.before.describe > 0 && allowed.before.label === 0, allowed);
  suite.check("a host holding only an earlier auth revision opens on it, without the label commands that revision lacks, and publishes no label call",
    allowed?.fallback?.opened === true && allowed.fallback.fallback === true && JSON.stringify(allowed.fallback.names) === JSON.stringify(["retire-lifecycle"]) &&
    allowed.fallback.labelList?.code === "not-found" && allowed.before.label === 0, allowed?.fallback);
  const rows = [["label-add", { status: "stored" }], ["label-set", { status: "stored" }],
    ["label-remove", { status: "stored" }], ["label-list", { labels: [] }]] as const;
  for (const [i, [name, data]] of rows.entries()) {
    const call = allowed?.calls?.[name];
    const expected = { channel: CHANNEL, labelVersion: Math.min(i + 1, 3), ...data };
    suite.check(`${name} succeeds and the generated output validator accepts the reply`, call?.outcome === "replied" &&
      call.reply?.ok === true && call.valid === true && JSON.stringify(call.reply.data) === JSON.stringify(expected), call ?? allowed);
    const noTags = denied?.["no-tags"]?.calls?.[name];
    suite.check(`${name} without tags is refused by the broker before execution`, noTags?.thrown === true &&
      noTags.code === "permission-denied" && noTags.outcome === "not-executed" && noTags.unanswered === false &&
      !!noTags.message?.includes(`auth.${name} was REFUSED BY THE BROKER`), noTags ?? denied?.["no-tags"]);
    const noRead = denied?.["no-read"]?.calls?.[name];
    suite.check(`${name} without channel read returns a service refusal before execution`, noRead?.outcome === "error-reply" &&
      noRead.reply?.ok === false && noRead.reply.error?.code === "permission-denied" && noRead.reply.error.outcome === "not-executed" &&
      noRead.reply.error.message === "You are not authorized to use display labels on that channel.", noRead ?? denied?.["no-read"]);
  }
  const published = [allowed?.sent, denied?.["no-tags"]?.sent, denied?.["no-read"]?.sent];
  suite.check("the page publishes each allowed or denied command once, on the issued class rail",
    published.every((sent, i) => sent?.label === (i === 0 ? 7 : 4) && sent.nonClassLabel === 0), published);
  for (const [i, channel] of invalidChannelNames().entries()) {
    const invalid = allowed?.invalidNames?.[i];
    suite.check(`the generated browser schema refuses ${channel} before publish`, invalid?.channel === channel &&
      invalid.valid === false && invalid.result.code === "bad-request" && invalid.result.outcome === "not-executed" && invalid.published === 0, invalid);
  }
}

function invalidChannelNames() { return [`.${CHANNEL}`, `${CHANNEL}.bad..name`, `${CHANNEL}.`]; }

async function checkNodeChannels(server: string, space: string, sentinelCreds: string, response: Response, caller: { owner: string; actor: string; uid: string }) {
  assert.equal(response.status, 200);
  const { token: bearer } = await response.json() as { token: string };
  const opts = standaloneConnectOpts({ bearer, sentinelCreds, tls: false });
  const nc = await dialerFor(server)({ servers: server, ...opts, reconnect: false });
  try {
    const { answer } = await describeEndpoint(nc, space, "auth", caller);
    const [registered] = answer.descriptor.clusters;
    const commands = ["retire-lifecycle", "label-add", "label-remove", "label-set", "label-list", "label-list-many", "label-purge"];
    suite.check("the browser source matches the digest and full surface served by Auth", answer.public && answer.descriptor.clusters.length === 1 &&
      registered?.digest === source.clusterDigest && source.document.revision === 5 &&
      JSON.stringify(registered.commands) === JSON.stringify(commands) &&
      JSON.stringify(source.document.commands.map(row => row.name)) === JSON.stringify(commands), registered);
    const call = await resolveDisplayLabelCall(nc, space, { bearer, caller, connId: String(opts.name) }, "list");
    let published = 0;
    const publish = nc.publish.bind(nc);
    nc.publish = (subject, data, options) => {
      if (subject.includes(".auth.label-list.")) published++;
      return publish(subject, data, options);
    };
    for (const channel of invalidChannelNames()) {
      const before = published;
      const observation = await Promise.resolve().then(() => call({ channel })).catch((error: unknown) => error);
      suite.check(`the Node client refuses ${channel} before publish`, observation instanceof EpEnvelopeError &&
        observation.code === "bad-request" && observation.outcome === "not-executed" && published === before, { observation, published: published - before });
    }
  } finally { await nc.close(); }
}

function gradeBatch(batch: Batch | undefined, reads: string[]) {
  const expected = { channels: [{ channel: CHANNEL, labelVersion: 3, labels: [] }] };
  suite.check("browser batch receives identical wire bytes with a missing or present unreadable channel",
    batch?.absent?.reply?.ok === true && batch.hidden.reply?.ok === true &&
    JSON.stringify(batch.hidden.reply.data) === JSON.stringify(expected) && batch.wire.length === 2 &&
    Buffer.from(batch.wire[0]!).equals(Buffer.from(batch.wire[1]!)) && !reads.some(read => read.includes(HIDDEN)), batch);
  suite.check("an oversized visible batch refuses the whole browser reply",
    batch?.large?.outcome === "error-reply" && batch.large.reply?.ok === false && batch.large.reply.data === undefined &&
    batch.large.reply.error?.code === "resource-exhausted" && batch.large.reply.error.outcome === "not-executed" &&
    batch.large.reply.error.details?.some(detail => detail.kind === "ai.cotal.tags.channel-label-batch-limit") === true, batch?.large);
  suite.check("browser batch rejects 51 names before publish or discovery",
    batch?.over?.thrown === true && batch.over.code === "bad-request" && batch.over.outcome === "not-executed" &&
    batch.publishedOver === 0 && !reads.some(read => read.includes("batch.extra-")), batch?.over);
}

async function live() {
  const browser = browserExecutable();
  const script = await buildPage();
  const require = createRequire(new URL("../../auth/package.json", import.meta.url));
  const { SignJWT, generateKeyPair, exportJWK } = await import(require.resolve("jose")) as typeof import("../../auth/node_modules/jose/dist/types/index.d.ts");
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const jwk = { ...await exportJWK(pair.publicKey), kid: "browser-idp", alg: "EdDSA", use: "sig" };
  const idp = createServer((req, res) => {
    if (req.url !== "/api/auth/jwks") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ keys: [jwk] }));
  });
  const origin = await listen(idp);
  try {
    const fx = await startHostedAuthFixture("browser-labels", 1, { websocket: true, maxPayload: MAX_PAYLOAD, idpUrl: `${origin}/api/auth` });
    try {
      const account = fx.accounts[0]!;
      const { space, stateDir, store, sentinelCreds } = account;
      const wsServers = fx.wsServers;
      assert.ok(wsServers);
      const ownerSecret = await loadOwnerSecret(store, space);
      assert.ok(ownerSecret);
      const people = new Map<string, { token: string; owner: string; uid: string }>();
      for (const [kind, scope, allowSubscribe] of [["allowed", ["tags"], [CHANNEL, ...LARGE]], ["no-tags", [], [CHANNEL]], ["no-read", ["tags"], []], ["release", ["tags"], [RELEASE_CHANNEL]]] as const) {
        const owner = deriveOwnerForIdpSubject(ownerSecret, origin, kind), uid = mintLifecycleUid();
        grantActor(stateDir, { owner, actor: "web", lifecycleUid: uid, scope: [...scope], allowSubscribe: [...allowSubscribe], allowPublish: [] });
        const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin)
          .setAudience(origin).setSubject(kind).setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
        people.set(kind, { token, owner, uid });
      }
      const creds = await mintCreds(account.auth, newIdentity(), "provisioner");
      const broker = { servers: fx.servers, space, creds };
      await setupSpaceStreams(broker);
      await seedChannelRegistry({ ...broker, file: { channels: { [CHANNEL]: {}, [RELEASE_CHANNEL]: {}, ...Object.fromEntries(LARGE.map(name => [name, {}])) } } });
      const reads: string[] = [];
      const bootAuth = () => startAuthService({ context: { accountPublicKey: account.accountPublicKey, lifecycleUid: mintLifecycleUid() },
        space, servers: fx.servers, stateDir, store, storeIdentity: store.identity, probeDisplayLabelWriter: nc => {
          watchBatchReads(nc, space, reads);
          revokeReadAfterCommit(nc, space, stateDir, people.get("release")!);
        }, publicFace: { port: 0, trustedProxy: false } });
      let service = await bootAuth();
      try {
        const exchange = (kind: string, requestOrigin?: string) => {
          const person = people.get(kind);
          if (!person) throw new Error("missing fixture person");
          return fetch(`${service.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json", ...(requestOrigin ? { origin: requestOrigin } : {}) },
            body: JSON.stringify({ idpToken: person.token, actor: "web" }) });
        };
        const direct = await exchange("allowed", origin);
        const expected = people.get("allowed")!;
        const missingActor = await fetch(`${service.publicUrl}/exchange`, { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: expected.token }) });
        suite.check("the public human exchange requires an actor", missingActor.status === 400 &&
          /actor: string/.test(await missingActor.text()), missingActor.status);
        await checkNodeChannels(fx.servers, space, sentinelCreds, await exchange("allowed"), { ...expected, actor: "web" });
        const retirement = await stageRetirementTarget(account, fx.servers, expected.owner);
        const replies = await startLabelReplyFixture(CHANNEL);
        try {
          const node = await nodeLabelReplies(replies, CHANNEL);
          const marker = join(fx.dir, "browser-writer-finished");
          const restartAuth = async () => { await service.close(); service = await bootAuth(); };
          const result = await driveBrowser(browser, script, { space, wsServers, sentinelCreds, channel: CHANNEL, retirement: retirement.config, replies: replies.browser },
            exchange, principal => seedBatchRows(account, fx.servers, principal), restartAuth, marker);
          gradeReplies(node, result.fixtureReplies, replies.seen);
          const budget = await nodeLabelBudget(replies);
          suite.check("slow Node discovery leaves only the remaining budget for the accepted read", budget.result instanceof EpEnvelopeError &&
            budget.result.code === "deadline-exceeded" && budget.result.outcome === "not-executed" &&
            budget.readCount === 1 && budget.timeout !== undefined && budget.timeout > 0 && budget.timeout < 500 &&
            budget.elapsedMs < budget.deadlineMs + 250, budget);
          grade(result);
          gradeBatch(result.allowed?.batch, reads);
          await gradeRetirement(result, retirement);
          gradeReview(suite, result, { directStatus: direct.status, wrapperFinished: existsSync(marker), channel: CHANNEL });
          await checkAudit(account, fx.servers, result, { owner: expected.owner, actor: "web", uid: expected.uid });
        } finally { try { await replies.close(); } finally { await retirement.close(); } }
      } finally { await service.close(); }
    } finally { await fx.close(); }
  } finally { await close(idp); }
}

function gradeReplies(node: unknown[], browser: BrowserResult["fixtureReplies"], seen: string[]) {
  const wanted = ["label-list", "label-add", "label-list", "label-add", ...Array<string>(4).fill("label-list-many"), "label-add", "label-list", "label-list-many"];
  suite.check("the fixture service received all eleven label calls", JSON.stringify(seen.filter(name => name.startsWith("label-"))) === JSON.stringify(wanted), seen);
  for (const [i, action] of ["list", "add"].entries()) {
    const error = node[i];
    suite.check(`Node refuses a wrong-channel ${action} reply`, error instanceof EpEnvelopeError && error.code === "internal" &&
      error.outcome === (action === "add" ? "unknown" : undefined) && error.message.includes("does not match the request"), error);
  }
  const observations = browser?.replies ?? [];
  for (const [i, scenario] of ["wrong-channel list", "wrong-channel add", "unrequested batch", "repeated batch", "reordered batch"].entries()) {
    const error = observations[i];
    suite.check(`browser refuses a ${scenario} reply`, error?.thrown === true && error.code === "internal" &&
      error.outcome === (i === 1 ? "unknown" : undefined) && error.message?.includes("does not match the request") === true, error ?? browser);
  }
  const valid = observations[5];
  suite.check("browser accepts a batch that omits an earlier requested channel", valid?.outcome === "replied" && valid.reply?.ok === true &&
    JSON.stringify(valid.reply.data) === JSON.stringify({ channels: [{ channel: CHANNEL, labelVersion: 1, labels: [] }] }), valid ?? browser);
  const row = { channel: "restored", labelVersion: 1, labels: [] };
  for (const [index, data] of [{ ...row, restore: restoredReply }, { channels: [row], restore: restoredReply }].entries()) {
    const restored = browser?.restored?.[index];
    suite.check(`browser preserves the top-level restore member on ${index === 0 ? "single" : "batch"} reads`,
      restored?.outcome === "replied" && restored.reply?.ok === true && JSON.stringify(restored.reply.data) === JSON.stringify(data), restored);
  }
  for (const [i, host] of ["current", "also has revision 1"].entries()) {
    const older = browser?.older?.[i];
    suite.check(`revision 1 Auth tells the browser host (${host}) to update the service`, older?.code === "unimplemented" &&
      older.outcome === "not-executed" && /update the auth service/i.test(older.message ?? "") &&
      seen.filter(name => name === "older:describe").length >= 2 && !seen.some(name => name.startsWith("older:label-")), older);
  }
  const [partial, overlap] = browser?.scoped ?? [];
  suite.check("browser open names a visible command missing from its registered cluster", partial?.thrown === true &&
    partial.code === "failed-precondition" && partial.outcome === "not-executed" &&
    !!partial.message?.includes("label-absent") && partial.message.includes(closureDigest), partial);
  suite.check("each browser cluster keeps its own visible commands", overlap?.capability === "tags" &&
    JSON.stringify(overlap.names) === JSON.stringify(["label-list", "retire-lifecycle"]), overlap);
  const timeout = browser?.timeout;
  suite.check("a browser edit with no reply throws an unknown outcome", timeout?.thrown === true &&
    timeout.code === "deadline-exceeded" && timeout.outcome === "unknown" && timeout.unanswered === true, timeout);
}

async function gradeRetirement(result: BrowserResult, fixture: Retirement) {
  const refusal = result.allowed?.retirement;
  const after = await fixture.read();
  const { target } = fixture.config;
  suite.check("tags-only browser can edit a label but its exact native retirement is broker-refused and leaves the lifecycle unchanged",
    result.allowed?.calls?.["label-add"]?.reply?.ok === true && refusal?.thrown === true &&
    refusal.code === "permission-denied" && refusal.outcome === "not-executed" && refusal.unanswered === false &&
    !!refusal.message?.includes(`.ep.one.auth.retire-lifecycle.exact.${target.owner}.${target.actor}.${target.lifecycleUid}.`) &&
    refusal.message.includes("REFUSED BY THE BROKER") && JSON.stringify(after) === JSON.stringify(fixture.before), { refusal, after });
}

async function checkAudit(account: HostedAuthAccount, server: string, result: BrowserResult, expected: { owner: string; actor: string; uid: string }) {
  const audit = await readAudit(account, server).catch((error: unknown) => ({ error: String(error) }));
  const caller = result.allowed?.caller as (typeof expected & { generation: string }) | undefined;
  suite.check("the broker records only the three successful edits, with the signed-in person and accepted generation",
    Array.isArray(audit) && audit.length === 3 && caller?.owner === expected.owner && caller.actor === expected.actor &&
    caller.uid === expected.uid && /^[a-f0-9]{32}$/.test(caller.generation) && audit.every((row, i) => {
      const p = row.audit.principal as typeof caller & { kind: string };
      return row.version === i + 1 && JSON.stringify(row.labels) === JSON.stringify([["status:old"], ["status:new"], []][i]) &&
        row.audit.operation === ["add", "set", "remove"][i] &&
        p.owner === caller.owner && p.actor === caller.actor && p.uid === caller.uid && p.kind === "person" && p.generation === caller.generation;
    }), audit);
}
