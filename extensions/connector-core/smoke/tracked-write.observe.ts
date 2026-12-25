/** Print-only observations for tracked native option writes.
 * Run: pnpm exec tsx extensions/connector-core/smoke/tracked-write.observe.ts */
import { mock } from "node:test";
import { OPTION_WRITE_MS, OptionLane, OptionRefused, type OptionDispatcher, type OptionRead, type SessionOption } from "../src/option-lane.js";

mock.timers.enable({ apis: ["setTimeout", "Date"] });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };
const gate = () => { let open!: () => void, shut!: (error: unknown) => void; const promise = new Promise<void>((resolve, reject) => { open = resolve; shut = reject; }); return { promise, open, shut }; };
const option = (): SessionOption => ({ id: "mode", name: "Mode", type: "select", applies: "now", value: "x", choices: [{ value: "x", name: "X" }, { value: "y", name: "Y" }] });
const dispatcher = (): OptionDispatcher => ({ options: async (): Promise<OptionRead> => ({ supported: true, options: [option()] }), watchOptions: () => {} });
const facts = (value: Record<string, boolean | number | string>) => JSON.stringify(value);
const budget = { deadlineMs: 30_000, receivedAt: 0 };

{
  const lane = new OptionLane({ runtime: { id: "f3-immediate", startedAt: 1 }, now: () => 0 });
  lane.attach(dispatcher());
  const first = await lane.runTrackedWrite("mode", "y", async () => { throw new Error("plain failure"); }).then(() => "ok", () => "error");
  const read = await lane.options(budget);
  const unsettled = read.ok && read.data.supported && read.data.options.some((entry) => entry.unsettled !== undefined);
  let secondRan = false;
  const second = await lane.runTrackedWrite("mode", "x", async () => { secondRan = true; }).then(() => "admitted", () => "refused");
  console.log(`OBS F3 immediate ${facts({ first, unsettled, second, secondRan })}`);
}

{
  const lane = new OptionLane({ runtime: { id: "f3-late-refusal", startedAt: 1 }, now: () => Date.now() });
  lane.attach(dispatcher());
  const held = gate();
  const first = lane.runTrackedWrite("mode", "y", () => held.promise).then(() => "ok", () => "error");
  await tick(OPTION_WRITE_MS);
  held.shut(new OptionRefused("late refusal"));
  await flush();
  await first;
  const read = await lane.options({ deadlineMs: 30_000, receivedAt: Date.now() });
  const recordRemains = read.ok && read.data.supported && read.data.options.some((entry) => entry.unsettled === "y");
  console.log(`OBS F3 late-refusal ${facts({ recordRemains })}`);
}

{
  const lane = new OptionLane({ runtime: { id: "f3-detached", startedAt: 1 }, now: () => Date.now() });
  const detach = lane.attach(dispatcher());
  const busy = gate();
  const occupied = lane.runExclusive(() => busy.promise);
  await flush();
  detach();
  let ran = false;
  const waiting = lane.runTrackedWrite("mode", "y", async () => { ran = true; }).then(() => "ok", () => "refused");
  const sameSetting = await lane.runTrackedWrite("mode", "x", async () => {}).then(() => "admitted", () => "reserved");
  lane.attach(dispatcher());
  busy.open();
  await occupied;
  const result = await waiting;
  console.log(`OBS F3 detached ${facts({ sameSetting, ran, result })}`);
}
