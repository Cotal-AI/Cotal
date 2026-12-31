import { anycastBucket, assertInboxConnId, chatStream, fanoutDurable, inboxStream, readerDurable, spacePrefix, taskStream } from "./subjects.js";
import { epAuthBucket, epfStreamName, epjStreamName, eprStreamName, eptReqStreamName, eptStreamName, epwStreamName, sessionsBucket, timerWriterDurable } from "./endpoint-binding.js";
import { recordsBucket } from "./endpoint-records.js";
import { BROKER_USER_INFO_SUBJECT } from "./broker-identity.js";
import { PLUGIN_FANOUT_DURABLE, pluginChannelStream } from "./plugin-channel-route.js";

/** The stock idle-work census and its one-shot credential use these same resource coordinates.
 * Retained DM/DLV mail is deliberately absent: unread mail is not runnable work. */
export function spaceQuiescenceResources(space: string, pluginChannels = false) {
  const auth = epAuthBucket(space);
  const records = recordsBucket(space);
  const sessions = sessionsBucket(space);
  const requiredConsumers = [
    { stream: chatStream(space), name: fanoutDurable() },
    { stream: inboxStream(space), name: readerDurable() },
    { stream: eptReqStreamName(space), name: timerWriterDurable(space) },
    ...(pluginChannels ? [{ stream: pluginChannelStream(space), name: PLUGIN_FANOUT_DURABLE }] : []),
  ];
  const workQueues = [taskStream(space), epwStreamName(space)];
  const ingressStreams = [epjStreamName(space), eprStreamName(space)];
  const controlStreams = [...ingressStreams, epfStreamName(space)];
  const consumerStreams = [...workQueues, ...controlStreams];
  const anycast = anycastBucket(space);
  // The session ledger lives in its own store, so the census reads it there: a session whose row
  // is live or whose terminal row is not fully collected is unsettled work, and reading only the
  // auth store would report every space as settled no matter how many sessions it holds. A key
  // stream carries `STREAM.INFO` plus the leader-served `STREAM.MSG.GET` and no consumer of any
  // kind. `MSG.GET` cannot be limited to a subject, so this grant reads every key of the sessions
  // store; that store holds the `session.` family and nothing else, which is why the family has a
  // store of its own (see `sessionsBucket`).
  const keyStreams = [`KV_${auth}`, `KV_${records}`, `KV_${anycast}`, `KV_${sessions}`];
  return {
    auth, records, sessions, anycast, requiredConsumers, workQueues, controlStreams, consumerStreams, ingressStreams, keyStreams,
    streams: [...new Set([...requiredConsumers.map(row => row.stream), ...consumerStreams, ...keyStreams, eptStreamName(space)])],
    armedStream: eptStreamName(space),
    armedFilter: `${spacePrefix(space)}.ept.*.*.*.*.armed`,
  };
}

/** Read-only host observation grants. No consumer creation, message consumption, ACK, write,
 * stream mutation or direct/follower authority read is available to this one-shot credential. */
export function spaceQuiescenceReaderGrants(space: string, inbox: string, pluginChannels = false): { pub: { allow: string[] }; sub: { allow: string[] } } {
  const resources = spaceQuiescenceResources(space, pluginChannels);
  const connId = assertInboxConnId(inbox);
  return {
    pub: { allow: [
      "$JS.API.INFO",
      BROKER_USER_INFO_SUBJECT,
      ...resources.streams.map(stream => `$JS.API.STREAM.INFO.${stream}`),
      ...resources.keyStreams.map(stream => `$JS.API.STREAM.MSG.GET.${stream}`),
      ...resources.consumerStreams.map(stream => `$JS.API.CONSUMER.LIST.${stream}`),
      ...resources.requiredConsumers.map(row => `$JS.API.CONSUMER.INFO.${row.stream}.${row.name}`),
    ] },
    sub: { allow: [`_INBOX_${connId}.>`] },
  };
}
