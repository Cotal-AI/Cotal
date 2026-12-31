import { CotalEndpoint, durableCovers, subjectMatches, type DeliveryClass, type FlagValues, type MembershipChange, type MembershipSnapshot } from "@cotal-ai/core";
import { brokerAddressForDisplay, codeSpan, CommandFailure, exitCode, isCommandFailure, isConnectRefusal, isMeshRegistryError, streamRecord, writeStreamRecord, writeResult, renderReport, userViewAuthOrThrow, type ConnectRefusal, type Presentation, type Report } from "@cotal-ai/workspace";
import { targetWords } from "../lib/confirmation-required.js";
import { connectOrThrow, credentialEnded } from "../lib/connect.js";
import { onRerun } from "../lib/control.js";
import { dialEnded } from "../lib/dial-ended.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { exitAfterStreamSetupFailure, membershipSetupFailureRecords } from "../lib/stream-setup-failure.js";
import { registryFailure } from "../lib/registry-errors.js";
import { missingStreams } from "../lib/transient.js";
import { recordTelemetryFailure } from "../telemetry.js";
import { refuseUnknownChannel, type channelFlags } from "./channels.js";

type Values = FlagValues<typeof channelFlags>;
interface Members {
  space: string;
  channel: string;
  asOf: number | null;
  members: { id: string; name: string | null; live: boolean; durable: boolean; observedAt: number }[];
}

/** An invisible reader of the broker-derived feed, never an input to channel authorization. */
export async function channelMembers(values: Values, channel: string, presentation: Presentation): Promise<void> {
  if (!values.follow || presentation !== "json") return readMembers(values, channel, presentation);
  const state: { space?: string; streaming?: boolean } = {};
  try {
    await readMembers(values, channel, presentation, state);
  } catch (error) {
    if (state.streaming) throw error;
    const refusal = isConnectRefusal(error) ? error : undefined;
    const failure = refusal?.failure() ?? (isCommandFailure(error) ? error : isMeshRegistryError(error) ? registryFailure(error)
      : new CommandFailure("unknown", "OPERATION_UNKNOWN", error instanceof Error ? error.message : String(error)));
    recordTelemetryFailure(failure.outcome, failure.code, error);
    const refusedSpace = refusal?.target?.space;
    const target = { space: state.space ?? (typeof refusedSpace === "string" ? refusedSpace : values.space ?? null), channel };
    exitAfterStreamSetupFailure(membershipSetupFailureRecords(target, failure), exitCode(failure.outcome, failure.code));
  }
}

async function readMembers(values: Values, channel: string, presentation: Presentation, state?: { space?: string; streaming?: boolean }): Promise<void> {
  const connection = await connectOrThrow(values, "admin");
  if (state) state.space = connection.space;
  // The delivery service writes the feed, and an open mesh runs none, so no poll would ever arrive.
  if (connection.mode === "open")
    throw new CommandFailure("refused", "UNSUPPORTED", "an open mesh runs no delivery service, so it has no membership feed", { target: { space: connection.space, channel }, remedy: `${codeSpan(onRerun("cotal who", { ...values, space: connection.space }))} lists who is present; channel membership is observed on a static-auth or user-auth space` });
  const user = connection.bearer ? await userViewAuthOrThrow(connection, "admin") : undefined;
  let opened = false;
  const ep = new CotalEndpoint({
    space: connection.space, servers: connection.server, tls: connection.tls,
    ...(user ? { bearer: user.source, sentinelCreds: user.sentinelCreds, card: { owner: user.owner, actor: user.actor, name: "channel-members", kind: "endpoint" as const } }
      : { creds: connection.creds, card: { name: "channel-members", kind: "endpoint" as const } }),
    channels: [], consume: false, registerPresence: false, watchPresence: true,
    onConnection: () => { opened = true; },
  });
  const target = { space: connection.space, channel };
  // A family follower (`team.>`) holds stored copies only on the durable-class channels under it.
  const resultOf = (snapshot: MembershipSnapshot, stored: boolean): Members => {
    const names = new Map(ep.getRoster().map((peer) => [peer.card.id, peer.card.name]));
    return {
      ...target, asOf: snapshot.asOf ?? null,
      members: snapshot.members.flatMap((member) => {
        const live = member.live.some((pattern) => subjectMatches(pattern, channel));
        const durable = durableCovers(member.durable, channel, stored);
        return live || durable ? [{ id: member.id, name: names.get(member.id) ?? null, live, durable, observedAt: member.observedAt }] : [];
      }).sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id)),
    };
  };
  // The class the last census was read under, which no membership change reports.
  let readClass: DeliveryClass | undefined;
  const read = async (): Promise<Members> => {
    const [snapshot, cls] = await Promise.all([ep.readMembership(), ep.deliveryClassFresh(channel)]);
    readClass = cls;
    return resultOf(snapshot, cls === "durable");
  };
  let streaming = false;
  let stopped = false;
  let last: Members | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> | undefined;
  let pending = false;
  let watch: { stop(): Promise<void> } | undefined;
  let reason = "interrupted";
  let refusal: ConnectRefusal | undefined;
  let checking = false;
  // While observation is interrupted, one record says so and the failed reads that follow are not shown.
  let interruption = false;
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const stop = () => { stopped = true; end(); };
  const interrupt = () => { process.exitCode = 130; stop(); };
  const terminate = () => { reason = "terminated"; process.exitCode = 143; stop(); };
  const emit = (type: "snapshot" | "event" | "gap" | "error" | "end", data: unknown) => {
    if (presentation === "json") writeStreamRecord(streamRecord("membership", type, target, data));
  };
  const show = (next: Members) => {
    emit("event", next);
    if (presentation !== "json") console.log(renderReport(membersView(next), presentation, process.stdout));
  };
  // A dropped connection or a failed read ends the follow only once its credential can no longer
  // connect, with the refusal a one-shot command with it gets. Otherwise it is reported once, and the
  // feed is read again until it answers, so a follow outlives a broker restart.
  const interrupted = (lostConnection: boolean) => {
    if (stopped || checking) return;
    checking = true;
    void credentialEnded(connection).catch(() => undefined).then((ending) => {
      checking = false;
      if (stopped) return;
      if (ending) { refusal = ending; reason = "refused"; stop(); return; }
      if (!interruption) {
        interruption = true;
        const message = lostConnection ? `the connection to ${brokerAddressForDisplay(connection.server) ?? "the broker"} was lost; re-establishing it` : "The last observations are not a current membership census; reading the feed again.";
        emit("error", { code: lostConnection ? "TARGET_UNAVAILABLE" : "OPERATION_PARTIAL", message });
        if (presentation !== "json") console.error(message);
      }
      retry ??= setTimeout(() => { retry = undefined; refresh(); }, 2_000);
    });
  };
  // A watch whose consumer closed delivers no more changes. The endpoint re-arms that watch when the
  // connection is re-established, so the close is the same interruption as a dropped connection: reported
  // once, then read again until the feed answers. Ending here is what cuts a follow short of a broker restart.
  const watchClosed = () => interrupted(true);
  const refresh = () => {
    if (stopped) return;
    pending = true;
    if (reading) return;
    reading = (async () => {
      while (pending && !stopped) {
        pending = false;
        const next = await read();
        if (stopped) continue;
        // The first read that answers after an interruption reports the gap and the census as it is now.
        if (interruption) {
          interruption = false;
          emit("gap", { reason: "Membership observation was interrupted; changes during the interruption are not shown.", lastAsOf: last?.asOf ?? null });
          if (presentation !== "json") console.error("Membership observation resumed; changes during the interruption are not shown.");
          last = next;
          show(next);
          continue;
        }
        // Each poll moves the feed's timestamps, so a read that observed the same census is not a change.
        const same = census(last) === census(next);
        last = next;
        if (!same) show(next);
      }
    })().catch(() => interrupted(false)).finally(() => { reading = undefined; });
  };
  const changed = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; refresh(); }, 40);
  };
  // A heartbeat changes no census, only the feed's `asOf` (reported in a later gap record), so it is
  // copied into the last census instead of costing a bucket re-read (#4904). After an interruption
  // the next change of any kind is read back in full, so the gap is reported against a fresh census.
  // So is a heartbeat that finds the channel's class moved: whether a family row counts turns on it.
  const onMembership = (change: MembershipChange) => {
    if (change.type === "replayed") return;
    if (change.type === "heartbeat" && change.update && last && !interruption && !reading && ep.channelDeliveryClass(channel) === readClass) {
      last = { ...last, asOf: change.asOf ?? null };
      return;
    }
    changed();
  };
  ep.on("error", () => { if (streaming) interrupted(false); });
  ep.on("transport", ({ connected }: { connected: boolean }) => {
    if (!streaming) return;
    if (connected) changed();
    else interrupted(true);
  });
  try {
    await ep.start();
    last = await read();
    if (values.follow) {
      streaming = true;
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      emit("snapshot", last);
      if (state) state.streaming = true;
      if (presentation !== "json") console.log(renderReport(membersView(last), presentation, process.stdout));
      if (last.asOf === null) emit("gap", { reason: "The membership feed has no successful poll yet." });
      watch = await ep.watchMembership(onMembership, watchClosed);
      await ended;
    }
  } catch (error) {
    const ended = opened ? undefined : dialEnded(error);
    if (ended)
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the membership reader's broker connection ${ended}`, {
        target, cause: error, remedy: "Check the broker connection, then retry.",
      });
    if (!streaming) throw await missingStreams(connection, error) ?? error;
    reason = "error";
    process.exitCode = 4;
    emit("error", { code: "OPERATION_PARTIAL", message: "The last observations are not a current membership census." });
    if (presentation !== "json") console.error("Membership observation interrupted. The last snapshot is not current.");
  } finally {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (retry) clearTimeout(retry);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    if (refusal && presentation === "json") {
      const failure = refusal.failure();
      emit("error", { code: failure.code, message: failure.message, ...(failure.remedy === undefined ? {} : { remedy: failure.remedy }) });
      process.exitCode = exitCode(failure.outcome, failure.code);
    }
    try {
      // The endpoint's stop is what settles the watch's own stop once the connection is closed for
      // good, so it must not wait behind it.
      const watchStopped = watch?.stop().then(() => undefined, (error: unknown) => error ?? new Error("membership watch stop failed"));
      await ep.stop();
      const watchError = await watchStopped;
      if (watchError) throw watchError;
    } catch (error) {
      if (!streaming) throw error;
      // After a refusal the credential cannot connect to delete the watch's consumer. That consumer
      // is ephemeral, so the broker drops it once nothing reads it, and the refusal stays the outcome.
      if (!refusal) {
        reason = "cleanup-not-confirmed";
        process.exitCode = 4;
        emit("error", { code: "OPERATION_PARTIAL", message: "Observer cleanup did not return a confirmation." });
        if (presentation !== "json") console.error("Observer cleanup was not confirmed.");
      }
    }
    if (streaming) emit("end", { reason, lastAsOf: last?.asOf ?? null });
  }
  if (refusal && presentation !== "json") throw refusal.failure();
  // An established census with no member does not show whether the name is a channel the space has.
  if (!streaming && last?.asOf != null && !last.members.length) await refuseUnknownChannel(channel, values, target, "members");
  if (!streaming && last) writeResult(presentation, {
    command: "channel", target, result: { kind: "membership", ...last },
    ...(last.asOf === null ? { completeness: "partial" as const, partial: { message: "The membership feed has no successful poll to establish a census.", remedy: "Check the selected space's delivery service." } } : {}),
  }, (result) => membersView(result, `cotal ch members ${shellWord(channel.startsWith("-") ? `#${channel}` : channel)}${targetWords({ ...values, space: result.space })} --follow`));
}

/** The name a members row shows. A blank roster name is not a participant, so the row uses the id.
 *  A member the roster has not named still says the name was not reported. */
export function memberName(name: string | null, id: string): string {
  if (name === null) return "name not reported";
  return name.trim() ? name : id;
}

/** Whether the feed has a census, and which members it observed with which membership. */
function census(result: Members | undefined): string {
  return JSON.stringify(result && [result.asOf !== null, result.members.map(({ id, name, live, durable }) => [id, name, live, durable])]);
}

/** A follow already shows each change, so its view offers no command to follow. */
function membersView(result: Members, followCommand?: string): Report {
  return { space: result.space, sections: [
    { title: `Members · #${result.channel}`, blocks: [
      { kind: "fields", rows: [["Space", result.space], ["Feed observed", result.asOf === null ? "no successful poll reported" : new Date(result.asOf).toISOString()]] },
      result.members.length ? {
        kind: "table", columns: [{ key: "name", label: "Participant" }, { key: "state", label: "Observed membership" }, { key: "id", label: "Identity" }],
        rows: result.members.map((member) => ({ name: memberName(member.name, member.id), state: member.live ? member.durable ? "live subscription · durable member" : "live subscription" : "durable member · live subscription not observed", id: member.id })),
      } : { kind: "lines", lines: [result.asOf === null ? "Membership is not established. An empty feed does not prove there are no members." : "No members in this feed snapshot."] },
      { kind: "lines", lines: [{ text: "Broker-derived observations, not access grants. This does not establish whether an agent is working or blocked.", tone: "hint" }] },
    ] },
    ...followCommand === undefined ? [] : [{ title: "Next", blocks: [{ kind: "commands" as const, items: [{ command: followCommand, description: "Follow membership observations; Ctrl-C leaves without changing members" }] }] }],
  ] };
}
