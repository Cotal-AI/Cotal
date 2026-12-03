// Time out or pause just the second matching registry read. Other requests stay live.
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { NatsConnectionImpl } from "@nats-io/transport-node";

const { SMOKE_FREEZE_TRACE: trace, SMOKE_FREEZE_SUBJECT: subject, SMOKE_FREEZE_FILTER: filter, SMOKE_FREEZE_FIELD: field = "subjects_filter", SMOKE_FREEZE_RELEASE: release } = process.env;
if (!trace || !subject || !filter) throw new Error("the registry fault requires an exact fixture read and trace");
const request = NatsConnectionImpl.prototype.request;
let reads = 0;
NatsConnectionImpl.prototype.request = function (target, data, ...args) {
  if (target !== subject || !data || JSON.parse(new TextDecoder().decode(data))[field] !== filter)
    return request.call(this, target, data, ...args);
  if (++reads !== 2) {
    appendFileSync(trace, "forwarded\n");
    return request.call(this, target, data, ...args);
  }
  if (release) return (async () => {
    appendFileSync(trace, "paused\n");
    const deadline = Date.now() + 7_000;
    while (!existsSync(release)) {
      if (Date.now() >= deadline) throw new Error("the fixture did not release the second registry read");
      await wait(20);
    }
    appendFileSync(trace, "forwarded\n");
    return request.call(this, target, data, ...args);
  })();
  const protocol = this.protocol, publish = protocol.publish;
  protocol.publish = function (destination, ...values) {
    if (destination !== target) return publish.call(this, destination, ...values);
    appendFileSync(trace, "unanswered\n");
  };
  // NATS creates the reply timer and publishes synchronously before returning the promise.
  try { return request.call(this, target, data, ...args); }
  finally { protocol.publish = publish; }
};
