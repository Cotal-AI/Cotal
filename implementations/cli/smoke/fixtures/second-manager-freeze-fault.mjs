// Open just the second enumeration's reply timer without putting that request on the wire.
// Both connections, authentication and all other requests remain live.
import { appendFileSync } from "node:fs";
import { NatsConnectionImpl } from "@nats-io/transport-node";

const { SMOKE_FREEZE_TRACE: trace, SMOKE_FREEZE_SUBJECT: subject, SMOKE_FREEZE_FILTER: filter } = process.env;
if (!trace || !subject || !filter) throw new Error("the registry fault requires an exact fixture read and trace");
const request = NatsConnectionImpl.prototype.request;
let enumerations = 0;
NatsConnectionImpl.prototype.request = function (target, data, ...args) {
  if (target !== subject || !data || JSON.parse(new TextDecoder().decode(data)).subjects_filter !== filter)
    return request.call(this, target, data, ...args);
  if (++enumerations !== 2) {
    appendFileSync(trace, "forwarded\n");
    return request.call(this, target, data, ...args);
  }
  const protocol = this.protocol, publish = protocol.publish;
  protocol.publish = function (destination, ...values) {
    if (destination !== target) return publish.call(this, destination, ...values);
    appendFileSync(trace, "unanswered\n");
  };
  // NATS creates the reply timer and publishes synchronously before returning the promise.
  try { return request.call(this, target, data, ...args); }
  finally { protocol.publish = publish; }
};
