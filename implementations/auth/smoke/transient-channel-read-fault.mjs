// Lose only the selected transient endpoint's channel batch request on its real broker connection.
// Its presence read, protocol deadlines, auth exchange and publish permissions stay live.
import { appendFileSync } from "node:fs";
import { CotalEndpoint, channelBucket } from "@cotal-ai/core";

const trace = process.env.SMOKE_CHANNEL_READ_TRACE;
const name = process.env.SMOKE_CHANNEL_READ_ENDPOINT;
if (!trace || !name) throw new Error("the channel fault requires a private trace path and endpoint name");
const start = CotalEndpoint.prototype.start;
CotalEndpoint.prototype.start = function (...args) {
  if (this.card.name === name) {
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
