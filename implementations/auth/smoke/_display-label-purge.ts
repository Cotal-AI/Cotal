import { isDeepStrictEqual } from "node:util";
import { jetstreamManager } from "@nats-io/jetstream";
import { DISPLAY_LABEL_CONTRACTS, displayLabelBucket, displayLabelStream, invokeCommand,
  type IssuedCaller, type ResolvedService } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";

type Caller = { nc: NatsConnection; issued: IssuedCaller; service: ResolvedService };
type Check = (name: string, cond: boolean, detail?: unknown) => void;
const command = "label-purge";
const denied = { code: "permission-denied", outcome: "not-executed", message: "You are not authorized to purge that channel." };

export function callLabelPurge(space: string, c: Caller, channel: string) {
  const contract = DISPLAY_LABEL_CONTRACTS["label-list"].input;
  const commands = new Map(c.service.commands);
  commands.set(command, { command, contract: { input: contract, output: contract },
    class: "ephemeral", capability: "admin", targeted: false, modes: [] });
  return invokeCommand(c.nc, space, { ...c.service, commands }, command, { channel },
    { caller: c.issued, noInstanceRepair: true, deadlineMs: 4000 })
    .then(result => result.reply, (error: unknown) => ({ ok: false as const, error, data: undefined }));
}

export async function checkLabelPurgeCommand({ check, space, channel, reader, admin, readerOnly }: {
  check: Check; space: string; channel: string; reader: NatsConnection; admin: Caller; readerOnly: Caller;
}) {
  const jsm = await jetstreamManager(reader);
  const row = () => jsm.streams.getMessage(displayLabelStream(space), {
    last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${channel}`,
  });
  const before = await row();
  const refused = await callLabelPurge(space, readerOnly, channel);
  const unchanged = await row();
  check("label-purge requires purge authority even with tags and read", refused.ok === false &&
    isDeepStrictEqual(refused.error, denied) && unchanged?.seq === before?.seq &&
    isDeepStrictEqual(unchanged?.data, before?.data) && before?.json<{ labels: string[] }>().labels.length === 1, refused);
  let revision = before!.seq;
  const version = before!.json<{ version: number }>().version;
  for (const step of [1, 2]) {
    const reply = await callLabelPurge(space, admin, channel);
    const stored = await row();
    const value = stored?.json<{ labels: string[]; version: number; generation: number; audit: unknown }>();
    check(`label-purge clears and advances the ${step === 1 ? "labelled" : "empty"} channel fence`,
      reply.ok === true && isDeepStrictEqual(reply.data, { channel }) && !!stored && stored.seq > revision &&
      value?.version === version + step && value.generation === value.version && isDeepStrictEqual(value.labels, []) &&
      isDeepStrictEqual(value.audit, { operation: "purge", principal: { kind: "endpoint-caller", ...admin.issued } }),
      { reply, value });
    revision = stored!.seq;
  }
}
