import assert from "node:assert/strict";
import plugin from "../src/plugin.entry.js";
import { fakeOpenCode2Context } from "./_boot-plugin.js";

const ctx = fakeOpenCode2Context();
const subscribe = ctx.event.subscribe.bind(ctx.event);
ctx.event.subscribe = (opts) => {
  opts.signal.addEventListener("abort", () => ctx.end(), { once: true });
  return subscribe(opts);
};

// Let the parent observe the real response all the way through JSON parsing. The next
// immediate runs after the resolved lookup's promise continuations, including adoption.
const fetchHttp = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const res = await fetchHttp(...args);
  const json = res.json.bind(res);
  Object.defineProperty(res, "json", { value: async () => {
    const data = await json();
    setImmediate(() => process.send?.("lookup-consumed"));
    return data;
  } });
  return res;
};

const ready = plugin.setup(ctx);
process.on("message", (msg) => {
  if (msg === "finish") process.exit(0);
  if (msg !== "dispose") return;
  void ready.then(async (dispose) => {
    assert.ok(dispose, "OpenCode did not return a disposal callback");
    await dispose();
    process.send?.("disposed");
  });
});
await ready;
