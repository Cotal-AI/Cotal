// Lose only the selected transient endpoint's chosen batch request on its real broker connection.
// Other reads, protocol deadlines, auth exchange and publish permissions stay live.
import { appendFileSync } from "node:fs";
import { CotalEndpoint, channelBucket, presenceBucket } from "@cotal-ai/core";

const trace = process.env.SMOKE_CHANNEL_READ_TRACE;
const name = process.env.SMOKE_CHANNEL_READ_ENDPOINT;
const dropPresence = process.env.SMOKE_PRESENCE_READ_DROP === "1";
if (!trace || !name) throw new Error("the read fault requires a private trace path and endpoint name");
const start = CotalEndpoint.prototype.start;
CotalEndpoint.prototype.start = function (...args) {
  if (this.card.name === name) {
    if (!dropPresence) {
      const presence = this.presence.readPresenceOnce.bind(this.presence);
      this.presence.readPresenceOnce = async () => {
        await presence();
        appendFileSync(trace, "presence read\n");
      };
    }
    const part = dropPresence ? this.presence : this.channelDiscovery;
    const method = dropPresence ? "readPresenceOnce" : "readChannelsOnce";
    const bucket = dropPresence ? presenceBucket : channelBucket;
    const read = part[method].bind(part);
    part[method] = async () => {
      const nc = this.conn.nc;
      const subject = `$JS.API.DIRECT.GET.KV_${bucket(this.identity.space)}`;
      const publish = nc.publish;
      nc.publish = function (target, ...values) {
        if (target !== subject) return publish.call(this, target, ...values);
        appendFileSync(trace, `${dropPresence ? "presence" : "channel"} batch dropped\n`);
      };
      try { await read(); } finally { nc.publish = publish; }
    };
  }
  return start.apply(this, args);
};
