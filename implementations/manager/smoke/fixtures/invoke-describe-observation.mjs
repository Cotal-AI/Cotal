import { writeFileSync } from "node:fs";
import { parseEpSubject } from "@cotal-ai/core";
import { NatsConnectionImpl } from "@nats-io/transport-node";

const trace = process.env.SMOKE_INVOKE_DESCRIBE_TRACE;
const publish = NatsConnectionImpl.prototype.publish;
const close = NatsConnectionImpl.prototype.close;
let describe;
let caller;
NatsConnectionImpl.prototype.publish = function (subject, data, ...args) {
  if (!describe && typeof subject === "string" && subject.includes(".nosuch.describe.")) {
    const parsed = parseEpSubject(subject);
    if (parsed?.plane === "request" && parsed.endpoint === "nosuch" && parsed.command === "describe") {
      const { deadlineMs } = JSON.parse(new TextDecoder().decode(data));
      describe = { deadlineMs, atMs: performance.now() };
      caller = this;
    }
  }
  return publish.call(this, subject, data, ...args);
};

NatsConnectionImpl.prototype.close = function (...args) {
  if (this === caller && describe.closeMs === undefined) describe.closeMs = performance.now();
  return close.apply(this, args);
};

process.on("exit", () => {
  if (trace && describe) writeFileSync(trace, JSON.stringify({ ...describe, exitMs: performance.now() }), { mode: 0o600 });
});
