import {
  assertValidChannel, chatStream, chatSubject, type credsClaims, HISTORY_READERS, historyReaderConsumer,
  isConcreteChannel, subjectMatches,
} from "@cotal-ai/core";

/** Select native query routes for a fixed credential. An unrestricted reader keeps its combined
 * query. A named reader must be able to use any slot the endpoint allocates for that channel.
 * These are routing hints; the broker still checks each read. */
export function namedHistoryFilter(space: string, claims: ReturnType<typeof credsClaims>): ((channel: string) => boolean) | undefined {
  const pub = claims.nats?.pub, reader = claims.sub;
  if (!reader || !pub?.allow?.length) return;
  const create = `$JS.API.CONSUMER.CREATE.${chatStream(space)}`;
  const permits = (route: string) => pub.allow!.some(p => subjectMatches(p, route)) && !pub.deny?.some(p => subjectMatches(p, route));
  if (permits(create)) return;
  const slots = Array.from({ length: HISTORY_READERS }, (_, i) => `${create}.${historyReaderConsumer(reader, i)}.`);
  return channel => {
    if (!isConcreteChannel(channel)) throw new Error("a listed CHAT channel is not concrete");
    const filter = chatSubject(space, "*", "*", assertValidChannel(channel));
    const matches = slots.map(prefix => permits(prefix + filter));
    if (matches.some(Boolean) && !matches.every(Boolean)) throw new Error("CHAT history reader slots have different grants");
    return matches.every(Boolean);
  };
}
