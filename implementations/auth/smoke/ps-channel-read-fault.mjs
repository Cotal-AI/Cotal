// Lose only the transient roster's channel batch request on its real broker connection.
// Its presence read, protocol deadlines, auth exchange and advertised Manager set stay live.
import { appendFileSync } from "node:fs";
import { CotalEndpoint, channelBucket } from "@cotal-ai/core";

const trace = process.env.SMOKE_PS_CHANNEL_READ_TRACE;
if (!trace) throw new Error("the ps channel fault requires a private trace path");
const start = CotalEndpoint.prototype.start;
CotalEndpoint.prototype.start = function (...args) {
  if (this.card.name === "ps") {
    const presence = this.presence.readPresenceOnce.bind(this.presence);
    this.presence.readPresenceOnce = async () => {
      await presence();
      appendFileSync(trace, "presence read\n");
    };
    const read = this.channelDiscovery.readChannelsOnce.bind(this.channelDiscovery);
    this.channelDiscovery.readChannelsOnce = async () => {
      const nc = this.conn.nc;
      const subject = `$JS.API.DIRECT.GET.KV_${channelBucket(this.identity.space)}`;
      const publish = nc.publish;
      nc.publish = function (target, ...values) {
        if (target !== subject) return publish.call(this, target, ...values);
        appendFileSync(trace, "channel batch dropped\n");
      };
      try { await read(); } finally { nc.publish = publish; }
    };
  }
  return start.apply(this, args);
};
