/**
 * `cotal agent-bearer` makes one more attempt at its exchange when nobody answers the first one or its
 * connection, or when it is answered 503 with a Retry-After of 1 to 10 whole seconds, and for nothing else. One retry in
 * total: a timeout then a 503, or the reverse, gets no third attempt. A fake exchange on a loopback
 * address holds a request past the limit, or answers 503, and then answers.
 *
 *   R1  the retry logic with short limits and real timers: a held first request and an answered
 *       second one, the same request twice, the wait (a random wait is a fraction of a millisecond,
 *       so one cell passes one), the total budget, the time left for the second
 *       attempt, no retry with too little time left, a connection that nobody answers, a 503 with Retry-After waited out and retried
 *       once, one retry across both reasons, and no retry of any other failure or answer (a 503 with
 *       a Retry-After over the cap, of 0, as a date or absent, a 502, a 429, a 500).
 *   R2  the real command (`bin/cotal.ts agent-bearer`) against the same fake: one cell holds the
 *       first request past the real 15 s limit and answers the second, one answers 503 with a
 *       Retry-After of 1 and then 200, and every other failure is attempted exactly once. The hold
 *       cell takes about 17 s (the 15 s limit, a wait of 1 to 2 s, and the answer) and the 503 cell
 *       about 1 s. On Linux one more cell meets an exchange that answers no connection for the 10 s
 *       that Node gives one, which takes about 12 s. The other cells wait for nothing.
 *
 *   R3  the options of the command that an agent keeps from its start: a later release still takes them.
 *
 * The bearer here is a fixed fake. Cells report lengths and booleans, never the token or the secret.
 *
 * Run: pnpm smoke:agent-bearer-retry:auth  (needs a build: pnpm build)
 */
import { spawn } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { agentBearerCommand } from "../src/agent-bearer.js";

type RetryModule = typeof import("../src/exchange-retry.js");

const { check, finish } = createSuite();
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const root = mkdtempSync(join(tmpdir(), "cotal-bearer-retry-"));
const SPACE = "bearer-retry", ACTOR = "probe_agent", OWNER = `u_${"a".repeat(26)}`;
const ACTOR_TOKEN = "fixture-actor-secret", TOKEN = "b".repeat(40);
const BODY = JSON.stringify({ owner: OWNER, actor: ACTOR, actorToken: ACTOR_TOKEN });
const tokenFile = join(root, "actor-token"), healthFile = join(root, "health.json");
mkdirSync(join(root, ".cotal"));
mkdirSync(join(root, "home"));
writeFileSync(tokenFile, ACTOR_TOKEN, { mode: 0o600 });
const env = {
  PATH: process.env.PATH, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: join(root, "home", ".cotal"),
  COTAL_NO_PROMPT: "1", ...smokeTelemetryOff,
};

interface Seen { method?: string; url?: string; rawHeaders: string[]; body: string; at: number }
type Behave = (n: number, res: ServerResponse) => void;

/** A loopback exchange. `behave` gets the 1-based request number; a request it leaves alone is held. */
async function fakeExchange(behave: Behave) {
  const seen: Seen[] = [];
  const server = createHttpServer((req: IncomingMessage, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, rawHeaders: req.rawHeaders, body, at: Date.now() });
      behave(seen.length, res);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    seen,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

/** Both requests name the same URL, with the same method, headers and body bytes. */
const sameRequest = (seen: Seen[]): boolean => seen.length === 2 && seen[0]!.method === seen[1]!.method && seen[0]!.url === seen[1]!.url &&
  JSON.stringify(seen[0]!.rawHeaders) === JSON.stringify(seen[1]!.rawHeaders) && seen[0]!.body === seen[1]!.body;

const caught = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e ?? new Error("rejected with nothing"));
const errorName = (e: unknown): string | undefined => (e as { name?: unknown } | undefined)?.name as string | undefined;

// ── R1 ── the retry logic, short limits, real timers ─────────────────────────────────────────────
const retry: RetryModule | undefined = await import("../src/exchange-retry.js").catch((e: unknown) => {
  const code = (e as { code?: unknown }).code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return undefined;
  throw e;
});
const SCALED = { attemptMs: 300, budgetMs: 560, minLeftMs: 100, retryAfterCapSeconds: 10 };
/** Room for a Retry-After of one whole second inside the budget. */
const ROOMY = { ...SCALED, budgetMs: 3_000 };
const post = (base: string) => (signal: AbortSignal) =>
  fetch(`${base}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, redirect: "manual", body: BODY, signal });

async function internal(name: string, run: (m: RetryModule) => Promise<{ ok: boolean; extra?: unknown }>): Promise<void> {
  if (!retry) { check(name, false, "src/exchange-retry.ts does not exist"); return; }
  const r = await run(retry).catch((e: unknown) => ({ ok: false, extra: `threw ${errorName(e) ?? "an error"}: ${e instanceof Error ? e.message : String(e)}` }));
  check(name, r.ok, r.extra);
}

await internal("R1 a held first request is retried once, with the same request, after the wait", async (m) => {
  const fx = await fakeExchange((n, res) => { if (n === 2) json(res, 200, { token: TOKEN }); });
  let waits = 0;
  const calls: number[] = [];
  const send = post(fx.base);
  try {
    const res = await m.exchangeWithRetry((signal) => { calls.push(Date.now()); return send(signal); }, { ...SCALED, waitMs: () => { waits++; return 30; } });
    await res.body?.cancel();
    // The interval between the two calls of the attempt function is the first attempt's timeout plus the
    // wait, by construction: a timer fires no sooner than it was set for, bar a millisecond of rounding.
    // It is measured on the client, where it is exact. The requests' arrival times at the fake include
    // the first connection's setup, which the second request does not pay, so they are not compared.
    const interval = calls.length === 2 ? calls[1]! - calls[0]! : -1;
    return { ok: res.status === 200 && sameRequest(fx.seen) && waits === 1 && interval >= SCALED.attemptMs + 30 - 2, extra: { status: res.status, seen: fx.seen.length, waits, interval } };
  } finally { await fx.close(); }
});

await internal("R1 a wait that is not a whole number of milliseconds, as the real one is, still gives a second attempt", async (m) => {
  const fx = await fakeExchange((n, res) => { if (n === 2) json(res, 200, { token: TOKEN }); });
  let waits = 0;
  try {
    const res = await m.exchangeWithRetry(post(fx.base), { ...SCALED, waitMs: () => { waits++; return 30.7; } });
    await res.body?.cancel();
    return { ok: res.status === 200 && fx.seen.length === 2 && waits === 1, extra: { status: res.status, seen: fx.seen.length, waits } };
  } finally { await fx.close(); }
});

await internal("R1 an attempt limit that is not a whole number of milliseconds still times out and retries", async (m) => {
  const fx = await fakeExchange((n, res) => { if (n === 2) json(res, 200, { token: TOKEN }); });
  try {
    const res = await m.exchangeWithRetry(post(fx.base), { ...SCALED, attemptMs: 300.5, waitMs: () => 30 });
    await res.body?.cancel();
    return { ok: res.status === 200 && fx.seen.length === 2, extra: { status: res.status, seen: fx.seen.length } };
  } finally { await fx.close(); }
});

await internal("R1 two held attempts end in the timeout error inside the total budget, after exactly two requests", async (m) => {
  const fx = await fakeExchange(() => {});
  const started = Date.now();
  try {
    const e = await caught(m.exchangeWithRetry(post(fx.base), { ...SCALED, waitMs: () => 30 }));
    const ms = Date.now() - started;
    return { ok: errorName(e) === "TimeoutError" && fx.seen.length === 2 && ms >= SCALED.attemptMs && ms < SCALED.budgetMs + 120, extra: { name: errorName(e), seen: fx.seen.length, ms } };
  } finally { await fx.close(); }
});

await internal("R1 the second attempt gets only the time left of the budget", async (m) => {
  const fx = await fakeExchange(() => {});
  const started = Date.now();
  try {
    const e = await caught(m.exchangeWithRetry(post(fx.base), { ...SCALED, budgetMs: 450, waitMs: () => 30 }));
    const ms = Date.now() - started;
    return { ok: errorName(e) === "TimeoutError" && fx.seen.length === 2 && ms < 450 + 120, extra: { name: errorName(e), seen: fx.seen.length, ms } };
  } finally { await fx.close(); }
});

await internal("R1 no second attempt when less than the minimum is left", async (m) => {
  const fx = await fakeExchange(() => {});
  const started = Date.now();
  try {
    const e = await caught(m.exchangeWithRetry(post(fx.base), { ...SCALED, budgetMs: 380, waitMs: () => 30 }));
    const ms = Date.now() - started;
    return { ok: errorName(e) === "TimeoutError" && fx.seen.length === 1 && ms < SCALED.attemptMs + 100, extra: { name: errorName(e), seen: fx.seen.length, ms } };
  } finally { await fx.close(); }
});

await internal("R1 a 503 with Retry-After of 1 is waited out and retried once, with the same request", async (m) => {
  const fx = await fakeExchange((n, res) => json(res, n === 1 ? 503 : 200, n === 1 ? { error: "busy" } : { token: TOKEN }, n === 1 ? { "retry-after": "1" } : {}));
  let waits = 0;
  try {
    const res = await m.exchangeWithRetry(post(fx.base), { ...ROOMY, waitMs: () => { waits++; return 30; } });
    await res.body?.cancel();
    const gap = fx.seen.length === 2 ? fx.seen[1]!.at - fx.seen[0]!.at : -1;
    // The first stamp is taken before the 503 is sent and the pause starts after it is read, so the gap is at
    // least the one second Retry-After, less a millisecond of timer rounding; 975 allows 25 ms. The ceiling is slack.
    return { ok: res.status === 200 && sameRequest(fx.seen) && waits === 0 && gap >= 975 && gap < 2_500, extra: { status: res.status, seen: fx.seen.length, waits, gap } };
  } finally { await fx.close(); }
});

await internal("R1 a 503 whose Retry-After does not fit the budget, or passes the cap, is attempted once", async (m) => {
  const fit = await fakeExchange((_n, res) => json(res, 503, { error: "busy" }, { "retry-after": "1" }));
  const over = await fakeExchange((_n, res) => json(res, 503, { error: "busy" }, { "retry-after": "2" }));
  try {
    const tight = await m.exchangeWithRetry(post(fit.base), { ...SCALED, budgetMs: 900, waitMs: () => 30 });
    const capped = await m.exchangeWithRetry(post(over.base), { ...ROOMY, retryAfterCapSeconds: 1, waitMs: () => 30 });
    await tight.body?.cancel();
    await capped.body?.cancel();
    return { ok: tight.status === 503 && fit.seen.length === 1 && capped.status === 503 && over.seen.length === 1, extra: { tight: [tight.status, fit.seen.length], capped: [capped.status, over.seen.length] } };
  } finally { await fit.close(); await over.close(); }
});

await internal("R1 a timeout then a 503 with Retry-After gets no third attempt and no wait for the header", async (m) => {
  const fx = await fakeExchange((n, res) => { if (n === 2) json(res, 503, { error: "busy" }, { "retry-after": "1" }); });
  const started = Date.now();
  try {
    const res = await m.exchangeWithRetry(post(fx.base), { ...ROOMY, waitMs: () => 30 });
    await res.body?.cancel();
    const ms = Date.now() - started;
    return { ok: res.status === 503 && fx.seen.length === 2 && ms < 900, extra: { status: res.status, seen: fx.seen.length, ms } };
  } finally { await fx.close(); }
});

await internal("R1 a 503 with Retry-After then a timeout gets no third attempt", async (m) => {
  const fx = await fakeExchange((n, res) => { if (n === 1) json(res, 503, { error: "busy" }, { "retry-after": "1" }); });
  try {
    const e = await caught(m.exchangeWithRetry(post(fx.base), { ...ROOMY, waitMs: () => 30 }));
    return { ok: errorName(e) === "TimeoutError" && fx.seen.length === 2, extra: { name: errorName(e), seen: fx.seen.length } };
  } finally { await fx.close(); }
});

await internal("R1 an answer that is not a retried 503 comes back after one request, and no wait is taken", async (m) => {
  const later = new Date(Date.now() + 5_000).toUTCString();
  const rows: Array<{ status: number; headers: Record<string, string> }> = [
    { status: 503, headers: {} }, { status: 500, headers: {} }, { status: 429, headers: { "retry-after": "7" } }, { status: 502, headers: { "retry-after": "1" } },
    { status: 503, headers: { "retry-after": "11" } }, { status: 503, headers: { "retry-after": "0" } }, { status: 503, headers: { "retry-after": later } },
    { status: 503, headers: { "retry-after": "1.5" } }, { status: 503, headers: { "retry-after": "abc" } },
  ];
  const seenStatus: Array<{ status: number; requests: number; waits: number }> = [];
  for (const row of rows) {
    const fx = await fakeExchange((_n, res) => json(res, row.status, { error: "no" }, row.headers));
    let waits = 0;
    try {
      const res = await m.exchangeWithRetry(post(fx.base), { ...SCALED, waitMs: () => { waits++; return 30; } });
      await res.body?.cancel();
      seenStatus.push({ status: res.status, requests: fx.seen.length, waits });
    } finally { await fx.close(); }
  }
  return { ok: seenStatus.every((s, i) => s.status === rows[i]!.status && s.requests === 1 && s.waits === 0), extra: seenStatus };
});

await internal("R1 a connection that nobody answered is tried once more", async (m) => {
  const codes: Array<{ code: string; status: number; attempts: number; waits: number }> = [];
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"]) {
    let attempts = 0, waits = 0;
    const res = await m.exchangeWithRetry(async () => {
      if (++attempts === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("no answer"), { code }) });
      return new Response("{}");
    }, { ...SCALED, waitMs: () => { waits++; return 30; } });
    codes.push({ code, status: res.status, attempts, waits });
  }
  return { ok: codes.every((row) => row.status === 200 && row.attempts === 2 && row.waits === 1), extra: codes };
});

await internal("R1 a refused connection, a reset and a non-timeout abort are each attempted once", async (m) => {
  const closed = createNetServer();
  await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
  const closedPort = (closed.address() as AddressInfo).port;
  await new Promise<void>((done) => closed.close(() => done()));
  let waits = 0;
  const limits = { ...SCALED, waitMs: () => { waits++; return 30; } };
  let resets = 0;
  const reset = createNetServer((socket) => { resets++; socket.destroy(); });
  await new Promise<void>((done) => reset.listen(0, "127.0.0.1", done));
  try {
    const refused = await caught(m.exchangeWithRetry(post(`http://127.0.0.1:${closedPort}`), limits));
    const resetErr = await caught(m.exchangeWithRetry(post(`http://127.0.0.1:${(reset.address() as AddressInfo).port}`), limits));
    let aborts = 0;
    const aborted = await caught(m.exchangeWithRetry(async () => { aborts++; throw new DOMException("stopped", "AbortError"); }, limits));
    return {
      ok: errorName(refused) === "TypeError" && errorName(resetErr) === "TypeError" && resets === 1 && errorName(aborted) === "AbortError" && aborts === 1 && waits === 0,
      extra: { refused: errorName(refused), reset: errorName(resetErr), resets, aborted: errorName(aborted), aborts, waits },
    };
  } finally { await new Promise<void>((done) => reset.close(() => done())); }
});

// ── R3 ── an agent keeps the command it was started with, and runs the version that is installed by then ──
{
  const taken = new Set((agentBearerCommand.flags ?? []).map((flag) => flag.name));
  const gone = ["dir", "exchange-url", "space", "owner", "actor", "token-file", "health-file", "manager-call", "manager-instance"].filter((name) => !taken.has(name));
  check("R3 every option that an agent of an earlier release can hold is still taken", taken.size >= 9 && gone.length === 0, gone);
}

// ── R2 ── the real command against the same fake ─────────────────────────────────────────────────
interface Run { code: number | null; out: string; err: string; ms: number }
function runBearer(base: string, extra: string[] = []): Promise<Run> {
  const started = Date.now();
  const child = spawn(process.execPath, [
    "--import", join(repo, "node_modules/tsx/dist/loader.mjs"), join(repo, "bin/cotal.ts"), "agent-bearer",
    "--exchange-url", base, "--space", SPACE, "--owner", OWNER, "--actor", ACTOR, "--token-file", tokenFile, ...extra,
  ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: 45_000, killSignal: "SIGKILL" });
  let out = "", err = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
  return new Promise((done, reject) => {
    child.on("error", reject);
    child.on("close", (code) => done({ code, out, err, ms: Date.now() - started }));
  });
}
const report = (r: Run) => ({ code: r.code, outLength: r.out.length, err: r.err.slice(0, 240), ms: r.ms });

try {
  {
    const fx = await fakeExchange((n, res) => { if (n === 2) json(res, 200, { token: TOKEN }); });
    try {
      const r = await runBearer(fx.base, ["--health-file", healthFile]);
      const gap = fx.seen.length === 2 ? fx.seen[1]!.at - fx.seen[0]!.at : -1;
      check("R2 a first request held past the real 15 s limit is retried: the command exits 0", r.code === 0, report(r));
      check("R2 the exchange sees exactly two requests", fx.seen.length === 2, fx.seen.length);
      check("R2 the second request has the first one's URL, method, headers and body bytes", sameRequest(fx.seen));
      check("R2 the body carries the actor secret from the token file, checked without printing it", fx.seen.length > 0 && fx.seen.every((s) => s.body.includes(ACTOR_TOKEN) && s.url === "/exchange"));
      check("R2 stdout is the token line and nothing else, by length", r.out.length === TOKEN.length + 1 && r.out === `${TOKEN}\n`, report(r));
      // The fake stamps a request when it has fully arrived, so the first stamp includes that connection's
      // setup, which the second request does not pay. By construction the gap is the 15 s limit plus a wait
      // of at least 1 s, less that setup. The floor is 15 s, which holds while the setup costs under 1 s;
      // the ceiling is slack for a loaded machine.
      check("R2 the second request comes after the 15 s limit and a wait of 1 to 2 s", gap >= 15_000 && gap < 20_000, gap);
      check("R2 the whole run stays inside the 28 s budget", r.ms < 28_000, r.ms);
      check("R2 the health file records the final outcome as ok", (() => { try { return (JSON.parse(readFileSync(healthFile, "utf8")) as { state?: string }).state === "ok"; } catch { return false; } })());
    } finally { await fx.close(); }
  }

  {
    const fx = await fakeExchange((n, res) => json(res, n === 1 ? 503 : 200, n === 1 ? { error: "busy - retry shortly" } : { token: TOKEN }, n === 1 ? { "retry-after": "1" } : {}));
    try {
      const r = await runBearer(fx.base);
      const gap = fx.seen.length === 2 ? fx.seen[1]!.at - fx.seen[0]!.at : -1;
      check("R2 a 503 with Retry-After of 1 is retried once: the command exits 0 with the token line", r.code === 0 && r.out === `${TOKEN}\n`, report(r));
      check("R2 the exchange sees exactly two requests, the second the first one's URL, method, headers and body bytes", sameRequest(fx.seen), fx.seen.length);
      check("R2 the second request comes one second or more after the first, by its Retry-After", gap >= 975 && gap < 6_000, gap);
    } finally { await fx.close(); }
  }

  {
    const fx = await fakeExchange((n, res) => { if (n === 1) json(res, 503, { error: "busy" }, { "retry-after": "1" }); });
    try {
      const r = await runBearer(fx.base);
      const gap = fx.seen.length === 2 ? fx.seen[1]!.at - fx.seen[0]!.at : -1;
      check("R2 a 503 with Retry-After followed by timeout must not mark the exchange unanswered",
        r.code === 1 && r.out === "" && /pinned exchange did not answer .*timeout/i.test(r.err) && sameRequest(fx.seen) && gap >= 975,
        { ...report(r), requests: fx.seen.length, gap });
    } finally { await fx.close(); }
  }

  const rateLimited = { code: "RATE_LIMITED", retryAfterSeconds: 7, limit: "actor", error: `actor ${ACTOR} of owner ${OWNER} is over its limit of 60 connects a minute - retry in 7s` };
  const onceOnly: Array<{ name: string; behave: Behave; code: number; out: string; err: RegExp }> = [
    { name: "401", behave: (_n, res) => json(res, 401, { error: "unknown agent or wrong secret" }), code: 1, out: "", err: /exchange refused: unknown agent or wrong secret/ },
    { name: "429 rate limit keeps its exit 2 and its retry-after line", behave: (_n, res) => json(res, 429, rateLimited, { "retry-after": "7" }), code: 2, out: "retry-after 7\n", err: /retry in 7s/ },
    { name: "500", behave: (_n, res) => json(res, 500, { error: "boom" }), code: 1, out: "", err: /exchange refused: boom/ },
    { name: "503 without Retry-After", behave: (_n, res) => json(res, 503, { error: "busy - retry shortly" }), code: 1, out: "", err: /exchange refused: busy - retry shortly/ },
    { name: "503 with Retry-After of 11, over the cap", behave: (_n, res) => json(res, 503, { error: "busy - retry shortly" }, { "retry-after": "11" }), code: 1, out: "", err: /exchange refused: busy - retry shortly/ },
    { name: "503 with Retry-After of 0", behave: (_n, res) => json(res, 503, { error: "busy - retry shortly" }, { "retry-after": "0" }), code: 1, out: "", err: /exchange refused: busy - retry shortly/ },
    { name: "503 with Retry-After as a date", behave: (_n, res) => json(res, 503, { error: "busy - retry shortly" }, { "retry-after": new Date(Date.now() + 5_000).toUTCString() }), code: 1, out: "", err: /exchange refused: busy - retry shortly/ },
    { name: "502 with Retry-After", behave: (_n, res) => json(res, 502, { error: "bad gateway" }, { "retry-after": "1" }), code: 1, out: "", err: /exchange refused: bad gateway/ },
    { name: "502 without Retry-After", behave: (_n, res) => json(res, 502, { error: "bad gateway" }), code: 1, out: "", err: /exchange refused: bad gateway/ },
    { name: "302 is not followed", behave: (_n, res) => { res.writeHead(302, { location: "/elsewhere" }); res.end(); }, code: 1, out: "", err: /answered 302 with redirect Location/ },
    { name: "200 with a body that is not JSON", behave: (_n, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>gateway</html>"); }, code: 1, out: "", err: /body that could not be read as JSON/ },
    { name: "200 without a token", behave: (_n, res) => json(res, 200, {}), code: 1, out: "", err: /returned no token/ },
  ];
  for (const row of onceOnly) {
    const fx = await fakeExchange(row.behave);
    try {
      const r = await runBearer(fx.base);
      check(`R2 ${row.name}: attempted exactly once`, fx.seen.length === 1 && fx.seen[0]!.url === "/exchange", fx.seen.map((s) => s.url));
      check(`R2 ${row.name}: the answer is today's`, r.code === row.code && r.out === row.out && row.err.test(r.err), report(r));
    } finally { await fx.close(); }
  }

  {
    let connections = 0;
    const reset = createNetServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((done) => reset.listen(0, "127.0.0.1", done));
    try {
      const r = await runBearer(`http://127.0.0.1:${(reset.address() as AddressInfo).port}`);
      check("R2 a reset connection: attempted exactly once, and the sentence names the reason", connections === 1 && r.code === 1 && /the pinned exchange did not answer .*\(fetch failed: (ECONNRESET|UND_ERR_SOCKET)\)/.test(r.err), { connections, ...report(r) });
    } finally { await new Promise<void>((done) => reset.close(() => done())); }
  }
  {
    const closed = createNetServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((done) => closed.close(() => done()));
    const r = await runBearer(`http://127.0.0.1:${port}`);
    check("R2 a refused connection fails at once, and the sentence names the reason", r.code === 1 && /the pinned exchange did not answer .*\(fetch failed: ECONNREFUSED\)/.test(r.err) && r.ms < 12_000, report(r));
  }
  if (process.platform === "linux") {
    // A server that is blocked for 12 seconds with a full queue: Linux drops every later connection until it goes on.
    const child = spawn(process.execPath, ["-e", `let served = 0;
      const server = require("node:http").createServer((req, res) => { served++; req.resume(); res.setHeader("connection", "close"); res.end(JSON.stringify({ token: "${TOKEN}", served })); });
      server.listen({ port: 0, host: "127.0.0.1", backlog: 1 }, () => { require("node:fs").writeSync(1, server.address().port + "\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000); });`], { stdio: ["ignore", "pipe", "inherit"] });
    const port = Number(await new Promise<Buffer>((done) => child.stdout.once("data", done)));
    const queued = Array.from({ length: 4 }, () => connect(port, "127.0.0.1").on("error", () => {}));
    await new Promise((done) => setTimeout(done, 300));
    try {
      const r = await runBearer(`http://127.0.0.1:${port}`);
      check("R2 an exchange that answers no connection at first is asked once more: the command exits 0 with the token line", r.code === 0 && r.out === `${TOKEN}\n` && r.ms > 10_000 && r.ms < 28_000, report(r));
    } finally { for (const socket of queued) socket.destroy(); child.kill("SIGKILL"); }
  } else console.log(`not run on ${process.platform}: the exchange that answers no connection at first`);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? String(e)}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
