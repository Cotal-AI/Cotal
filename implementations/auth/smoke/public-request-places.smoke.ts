/**
 * The public listener's places. Run: pnpm smoke:public-request-places
 *
 * The listener works on a fixed number of requests at a time. This drives its real handler over real
 * sockets and shows who may hold a place: a request that is here whole keeps it until it is answered,
 * and one that is still arriving gives it up, the longest-arriving first, when another request needs it.
 */
import { createServer, request } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { makePublicPolicy } from "../src/service-exchange-routes.js";
import { makePublicHandler, PUBLIC_DEADLINE_MS } from "../src/service.js";

const PLACES = 64;
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, extra?: unknown): void => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra === undefined ? "" : JSON.stringify(extra)); }
};
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (holds: () => boolean, ms = 5_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10)) if (holds()) return true;
  return holds();
};

/** Exchanges that are whole and wait here for their answer. */
let working: (() => void)[] = [];
let received = 0;
const ctx = {
  space: "places",
  issuer: { issuer: "https://places.test", jwks: () => ({ keys: [] }) },
  bridge: { exchange: () => new Promise((resolve) => { working.push(() => resolve({ token: "answered" })); }) },
  failures: { byPeer: new Map(), all: [] },
} as unknown as Parameters<typeof makePublicHandler>[0];
const handler = makePublicHandler(ctx, makePublicPolicy(false), { mesh: "places" });
const server = createServer((req, res) => { received++; handler(req, res); });
await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
const { port } = server.address() as AddressInfo;

const ask = (method: string, path: string, body?: string): Promise<{ status: number; body: string }> => new Promise((resolve) => {
  const req = request({ host: "127.0.0.1", port, method, path, agent: false, headers: body === undefined ? {} : { "content-type": "application/json", "content-length": body.length } }, (res) => {
    let text = "";
    res.on("data", (chunk) => { text += chunk; });
    res.on("end", () => { resolve({ status: res.statusCode!, body: text }); });
  });
  req.on("error", (e) => { resolve({ status: 0, body: e.message }); });
  req.end(body);
});
const exchange = (): Promise<{ status: number; body: string }> => ask("POST", "/exchange", JSON.stringify({ idpToken: "t", actor: "a" }));

/** A request whose body has begun and does not end. */
interface Arriving { socket: Socket; got: string; closed: boolean }
const arriving = async (count: number): Promise<Arriving[]> => {
  const held: Arriving[] = [];
  for (let i = 0; i < count; i++) {
    const before = received;
    const one: Arriving = { socket: connect(port, "127.0.0.1"), got: "", closed: false };
    one.socket.on("data", (chunk) => { one.got += chunk; });
    one.socket.on("error", () => {});
    one.socket.on("close", () => { one.closed = true; });
    one.socket.write("POST /exchange HTTP/1.1\r\nHost: places.test\r\nContent-Type: application/json\r\nContent-Length: 900\r\n\r\n{");
    await until(() => received > before); // in this order
    held.push(one);
  }
  return held;
};
const cutOnes = (held: Arriving[]): string => held.flatMap((one, i) => one.closed ? [i] : []).join();

console.log("A. every place is held by a request that is still arriving");
{
  const held = await arriving(PLACES);
  check(`fixture: ${PLACES} requests are arriving`, held.every((one) => !one.closed));
  const health = await ask("GET", "/health");
  check("a whole request is answered", health.status === 200, health);
  check("…for the place of the longest-arriving one, which is told and cut", await until(() => held[0].closed) && held[0].got.startsWith("HTTP/1.1 503") && cutOnes(held) === "0", { cut: cutOnes(held), got: held[0].got.slice(0, 40) });
  const more = await arriving(1);
  check("the place is free again after the answer: the next request cuts nobody", (await wait(100), cutOnes(held)) === "0", cutOnes(held));
  const answered = exchange();
  await until(() => working.length === 1);
  check("a sign-in cuts the next one in line", await until(() => held[1].closed) && cutOnes(held) === "0,1", cutOnes(held));
  working.pop()?.();
  const signIn = await answered;
  check("…and is answered", signIn.status === 200 && signIn.body.includes("answered"), signIn);
  for (const one of [...held, ...more]) one.socket.destroy();
  await wait(100);
}

console.log("B. a whole request keeps its place until it is answered");
{
  const answers = Array.from({ length: PLACES - 1 }, exchange);
  await until(() => working.length === PLACES - 1);
  const [slow] = await arriving(1);
  const last = exchange();
  check("a request that is still arriving gives its place to a whole one", await until(() => working.length === PLACES) && await until(() => slow.closed), { working: working.length, closed: slow.closed });
  const over = await ask("GET", "/health");
  check("with every place at work the next request is refused as before", over.status === 503 && over.body.includes("busy"), over);
  for (const finish of working) finish();
  working = [];
  const all = await Promise.all([...answers, last]);
  check(`all ${PLACES} requests at work are answered`, all.filter((one) => one.status === 200).length === PLACES, all.filter((one) => one.status !== 200));
  const after = await ask("GET", "/health");
  check("the places are free again", after.status === 200, after);
}

console.log("C. a request that does not end is still cut at the deadline");
{
  const from = Date.now();
  const [slow] = await arriving(1);
  const cut = await until(() => slow.closed, PUBLIC_DEADLINE_MS + 3_000);
  check("it is answered and cut after ten seconds, without another request", cut && slow.got.includes("request deadline exceeded") && Date.now() - from >= PUBLIC_DEADLINE_MS - 100, { cut, after: Date.now() - from });
}

server.closeAllConnections();
server.close();
console.log(`\npublic-request-places: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
