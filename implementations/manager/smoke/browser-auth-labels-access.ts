import { grantActor } from "@cotal-ai/auth";
import { displayLabelBucket } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/nats-core";

export const RELEASE_CHANNEL = "labels.release";

export function revokeReadAfterCommit(nc: NatsConnection, space: string, stateDir: string,
  person: { owner: string; uid: string }) {
  const request = nc.request;
  nc.request = async (subject, data, opts) => {
    const answer = await request.call(nc, subject, data, opts);
    if (subject === `$KV.${displayLabelBucket(space)}.channel.${RELEASE_CHANNEL}`) {
      const ack = answer.json<{ seq?: number; error?: unknown }>();
      if (ack.seq && !ack.error) {
        grantActor(stateDir, { owner: person.owner, actor: "web", lifecycleUid: person.uid,
          scope: ["tags"], allowSubscribe: [], allowPublish: [] });
      }
    }
    return answer;
  };
}
