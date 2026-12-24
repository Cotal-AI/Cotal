/**
 * The Manager's check on the endpoints the delivery daemon serves, with the daemon, the store and the lease as
 * plain functions: when it renews, when it must not, and what makes it count again. The same check against a real
 * Manager, daemon and broker is `smoke:files-after-lost-renewal:live`.
 *
 * Run: pnpm smoke:daemon-endpoint-check
 */
import type { DaemonEndpointAnswer } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { DaemonEndpointCheck } from "../src/daemon-endpoint-check.js";

const { check, finish, passed, failed } = createSuite();
const EXPECTED_CELLS = 17;

/** One endpoint, `files`, whose world the cell sets. `renewed` and `asked` count what the check did. */
function world() {
  const w = {
    registration: "one" as string | undefined, answer: "lease-lost" as DaemonEndpointAnswer, owns: true, admitted: true, notReady: false,
    unreadable: 0, renewed: 0, asked: 0, inWork: 0, log: [] as string[],
    onOwns: (): void => {}, onRenew: async (): Promise<void> => { w.answer = "bound"; },
  };
  const c = new DaemonEndpointCheck({
    endpoints: ["files"],
    registration: async () => { if (w.unreadable > 0) { w.unreadable--; throw new Error("the store can't be read"); } return w.registration; },
    ask: async () => { w.asked++; if (w.inWork) throw new Error("asked as Manager work"); return w.answer; },
    begin: () => { if (!w.admitted) return undefined; w.inWork++; return () => { w.inWork--; }; },
    owns: async () => { w.onOwns(); return w.owns; },
    renew: async () => { w.renewed++; await w.onRenew(); },
    notReady: () => w.notReady,
    log: (line) => w.log.push(line),
  });
  const rounds = async (n: number) => { for (let i = 0; i < n; i++) await c.run(); return w.renewed; };
  return { w, c, rounds };
}

{
  const { w, rounds } = world();
  const first = await rounds(1), second = await rounds(1), later = await rounds(3);
  check("the second lost answer in a row renews the endpoint once, and a bound one is left alone", first === 0 && second === 1 && later === 1 && w.inWork === 0, { first, second, later });
}
for (const between of ["bound", "other"] as const) {
  const { w, rounds } = world();
  await rounds(1); w.answer = between; await rounds(1); w.answer = "lease-lost";
  const one = await rounds(1), two = await rounds(1);
  check(`the answer "${between}" between two lost ones starts the count again`, one === 0 && two === 1, { one, two });
}
{
  const { w, rounds } = world();
  w.answer = "other";
  check("a daemon that did not lose the endpoint to its lease is never sent a renewal", await rounds(6) === 0 && w.asked === 6, w);
}
{
  const { w, rounds } = world();
  w.registration = undefined;
  check("an endpoint the space never registered is neither asked about nor registered", await rounds(4) === 0 && w.asked === 0, w);
}
{
  const { w, rounds } = world();
  await rounds(1); w.registration = "two";
  const one = await rounds(1), two = await rounds(1);
  check("another registration starts the count again", one === 0 && two === 1, { one, two });
}
for (const [what, next] of [["changed", "two"], ["removed", undefined]] as const) {
  const { w, rounds } = world();
  w.onOwns = () => { w.registration = next; };
  check(`a registration ${what} while the ownership is read again is not renewed`, await rounds(2) === 0 && w.inWork === 0, w);
}
{
  const { w, c, rounds } = world();
  w.owns = false; const lost = await rounds(2);
  w.owns = true; const one = await rounds(1); c.reset(); const reset = await rounds(1), two = await rounds(1);
  check("a Manager that lost the renewal does not renew, and counts again once it owns it", lost === 0 && one === 0 && reset === 0 && two === 1, { lost, one, reset, two });
}
{
  const { w, rounds } = world();
  w.admitted = false;
  check("a Manager that takes no work does not renew", await rounds(4) === 0, w);
}
{
  const { w, c, rounds } = world();
  w.onRenew = async () => { w.registration = "stored by the renewal"; throw new Error("no"); };
  const once = await rounds(8), said = w.log.at(-1);
  w.registration = "registered again"; const again = await rounds(2);
  w.onRenew = async () => { w.answer = "bound"; };
  await c.exclusive(() => c.renew("files")); await rounds(1); w.answer = "lease-lost";
  const afterPass = await rounds(2);
  check("a refused renewal is not repeated until the endpoint is registered again or a credential pass renewed it",
    once === 1 && /was not renewed \(no\); the next credential pass or registration tries again/.test(said ?? "") && again === 2 && afterPass === 4, { once, said, again, afterPass });
}
for (const [when, unread] of [["once", 1], ["for several checks", 4]] as const) {
  const { w, rounds } = world();
  w.onRenew = async () => { w.registration = "stored by the renewal"; w.unreadable = unread; throw new Error("no"); };
  const once = await rounds(12);
  w.registration = "registered again"; const again = await rounds(2);
  check(`a refusal holds when the registration can't be read after it ${when}, until the endpoint is registered again`, once === 1 && again === 2, { once, again });
}
{
  const { w, c, rounds } = world();
  w.onRenew = async () => { throw new Error("no"); };
  await rounds(2); w.notReady = true;
  await c.exclusive(() => c.renew("files")).catch(() => {});
  check("a credential pass that met a daemon that was not ready leaves an earlier refusal in place", await rounds(6) === 2, w);
}
{
  const { w, rounds } = world();
  w.notReady = true; w.onRenew = async () => { throw new Error("no answer"); };
  const first = await rounds(2), one = await rounds(1), two = await rounds(1);
  check("a renewal that met a daemon that was not ready is tried again after two fresh answers", first === 1 && one === 1 && two === 2, { first, one, two });
}
{
  const { w, c, rounds } = world();
  await rounds(1);
  let end!: () => void; const order: string[] = [];
  const pass = c.exclusive(async () => { await new Promise<void>((r) => { end = r; }); order.push("pass"); });
  await rounds(3); const during = w.renewed, asked = w.asked; end(); await pass;
  w.onRenew = async () => { order.push("check starts"); await new Promise((r) => setTimeout(r, 20)); order.push("check ends"); w.answer = "bound"; };
  const running = c.run(); await c.exclusive(async () => { order.push("next pass"); }); await running;
  check("the check does nothing while a credential pass runs, and a pass waits for a renewal of the check",
    during === 0 && asked === 1 && order.join() === "pass,check starts,check ends,next pass", { during, asked, order });
}
{
  const { w, c, rounds } = world();
  await rounds(1);
  let release!: () => void; const real = w.onRenew;
  w.onRenew = async () => { await new Promise<void>((r) => { release = r; }); await real(); };
  const one = c.run(); await new Promise((r) => setTimeout(r, 5)); await c.run(); release(); await one;
  check("a round that begins while another still renews does nothing", w.renewed === 1 && w.inWork === 0, w);
}

if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
finish();
