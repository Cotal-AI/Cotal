/**
 * THE EMITTER MUST NEVER REPUBLISH A BODY THIS PRINCIPAL DID NOT AUTHOR.
 *
 * `events.<owner>.<actor>` carries a DIFFERENT read ACL from the channel a peer message arrived on.
 * Re-emitting an injected mesh message's text there is a republication across an ACL boundary. §3.1
 * states the property as already true — *"a `RUN_STARTED` attributed to a peer republishes no
 * message body"* — and it was NOT: the mapper emitted `TEXT_MESSAGE_CONTENT` carrying the peer's
 * `content` verbatim, measured at 240 bytes in and 240 bytes out on a real session.
 *
 * **THIS IS A HOSTILE FIXTURE, NOT A HAPPY PATH.** Every record below is peer-authored or carries
 * another principal's text, and the suite's job is to prove none of it reaches the wire.
 *
 * **THE CLAIM IS JOINED, SO IT GETS A DECOY PER FACT (§57).** "No peer content is emitted" is
 * satisfied completely by a mapper that emits nothing at all, so a one-armed suite would go green
 * against a filter that had broken everything. The two arms are therefore:
 *
 *   A. SAFETY  — a peer record emits `RUN_STARTED` and **no `TEXT_MESSAGE_*` whatsoever**.
 *   B. LIVENESS — a self-authored record still emits its content in full.
 *
 * A mutation that suppresses all bodies reddens B while A stays green; a mutation that removes the
 * authorship check reddens A while B stays green. If one mutation reddened both, they would be
 * testing one axis under two names (§57) rather than two facts.
 *
 * **AND THE SAFETY CELL ASSERTS ABSENCE OF THE BYTES, NOT ABSENCE OF AN EVENT TYPE.** Checking only
 * that no `TEXT_MESSAGE_CONTENT` appears would pass a mapper that moved the peer's text into a
 * `delta` on some other event, or into `cotal` metadata. So the corpus is searched for the secret
 * itself, over every event, serialized — the property is "these bytes do not leave", and only a
 * search for those bytes expresses it.
 *
 * Run: npx tsx extensions/connector-claude-code/smoke/agui-authorship.smoke.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnImagesPrompt } from "@cotal-ai/connector-core";
import { createClaudeMapper, type ClaudeEntry } from "../src/agui-map.js";
import { promptWithImages } from "../src/turn-images.js";
/** The unit a record mapped to, or `null`: a turn the mapper opens no run for maps to none. */
const unitOf = (r: ReturnType<ReturnType<typeof createClaudeMapper>["map"]>) => (r !== null && "runId" in r ? r : null);

let pass = 0;
let fail = 0;
const c = (n: string, v: boolean, extra?: unknown): void => {
  if (v) {
    pass += 1;
    return;
  }
  fail += 1;
  console.error(`  x FAIL: ${n}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};

/**
 * A canary a real session would never contain, so a hit is unambiguous.
 *
 * Distinct per record: one shared string could leak from record 1 and be reported against record 3,
 * and "something leaked" is a weaker finding than "THIS record leaked".
 */
const PEER_SECRET = "PEER-AUTHORED-CANARY-b4d9f1-DO-NOT-REPUBLISH";
const PEER_SECRET_2 = "PEER-AUTHORED-CANARY-7c2e08-ALSO-DO-NOT-REPUBLISH";
const TOOL_SECRET = "TOOL-RESULT-CANARY-3aa61c-ANOTHER-PRINCIPALS-TEXT";
const MINE = "my own words, authored by this principal";

const mk = (o: Partial<ClaudeEntry> & { uuid: string }): ClaudeEntry => o as ClaudeEntry;

/** Peer/mesh delivery — a turn, and NOT ours to republish. */
const peer = (uuid: string, text: string): ClaudeEntry =>
  mk({ uuid, type: "user", timestamp: "2026-08-15T00:00:00.000Z", origin: { kind: "channel" }, message: { role: "user", content: text } } as never);

/** The operator's own typed prompt — ours, and it stays. */
const human = (uuid: string, text: string): ClaudeEntry =>
  mk({ uuid, type: "user", timestamp: "2026-08-15T00:00:01.000Z", origin: { kind: "human" }, message: { role: "user", content: text } } as never);

const mapAll = (entries: ClaudeEntry[]) => {
  let n = 0;
  const m = createClaudeMapper({ threadId: "thread-hostile", mintRunId: () => `run-${++n}` });
  const events: Record<string, unknown>[] = [];
  for (const e of entries) {
    const out = unitOf(m.map(e));
    if (out) events.push(...(out.events as unknown as Record<string, unknown>[]));
  }
  return { events, mapper: m };
};

// ── ARM A: SAFETY — the hostile corpus ────────────────────────────────────────────────────────
{
  const { events } = mapAll([peer("u1", PEER_SECRET), peer("u2", PEER_SECRET_2)]);
  const wire = JSON.stringify(events);

  // THE PROPERTY, stated over BYTES rather than over event types.
  c("a peer record's text does NOT appear anywhere on the wire", !wire.includes(PEER_SECRET));
  c("...nor does a second, distinct peer record's text", !wire.includes(PEER_SECRET_2));

  // The run still opens: withholding the body must not cost the observer the fact of the turn.
  const types = events.map((e) => e.type);
  c("a peer-initiated turn still OPENS A RUN", types.includes("RUN_STARTED"), types);
  c("...attributed to the peer via cotal.turnSource",
    events.some((e) => e.type === "RUN_STARTED" && (e.cotal as Record<string, unknown> | undefined)?.turnSource === "channel"),
    events.find((e) => e.type === "RUN_STARTED")?.cotal);

  // No message envelope at all — not an empty one. An empty TEXT_MESSAGE_* triple would be a
  // message that exists and says nothing, which a renderer draws as a blank from a peer.
  c("NO TEXT_MESSAGE_* events are emitted for a peer record",
    !types.some((t) => typeof t === "string" && t.startsWith("TEXT_MESSAGE")), types);
}

// ── ARM B: LIVENESS — the decoy for the OTHER fact ────────────────────────────────────────────
// Without this, "emit nothing, ever" passes every cell above.
{
  const { events } = mapAll([human("u3", MINE)]);
  const wire = JSON.stringify(events);
  const types = events.map((e) => e.type);
  c("DECOY/LIVENESS — a self-authored record DOES still emit its content", wire.includes(MINE));
  c("...as a full TEXT_MESSAGE_START/CONTENT/END triple",
    types.includes("TEXT_MESSAGE_START") && types.includes("TEXT_MESSAGE_CONTENT") && types.includes("TEXT_MESSAGE_END"),
    types);
  c("...and it opens a run attributed to the human",
    events.some((e) => e.type === "RUN_STARTED" && (e.cotal as Record<string, unknown> | undefined)?.turnSource === "human"));
}

// ── ARM C: THE MIXED STREAM ───────────────────────────────────────────────────────────────────
// The two arms above are each homogeneous, and a filter keyed on the WRONG thing — position, a
// latched flag, "the first record" — can satisfy both while failing on an interleaving. This is the
// case a real session actually produces.
{
  const { events } = mapAll([
    human("u4", MINE),
    peer("u5", PEER_SECRET),
    human("u6", `${MINE} again`),
    peer("u7", PEER_SECRET_2),
  ]);
  const wire = JSON.stringify(events);
  c("MIXED — neither peer secret survives an interleaved stream",
    !wire.includes(PEER_SECRET) && !wire.includes(PEER_SECRET_2));
  c("MIXED — the human content in the SAME stream still does", wire.includes(MINE));
  // Every turn is still visible as a turn, peer ones included: 4 records, 4 runs.
  c("MIXED — all four turns open runs, so suppression cost no visibility",
    events.filter((e) => e.type === "RUN_STARTED").length === 4,
    events.filter((e) => e.type === "RUN_STARTED").length);
}

// ── ARM D: A TOOL RESULT CARRYING ANOTHER PRINCIPAL'S TEXT ────────────────────────────────────
// Named separately because it arrives by a different route: not an `origin.kind`, but a peer's
// words quoted inside this session's own tool output. Recorded as a KNOWN LIMIT rather than
// asserted as safe — see the cell name.
{
  const toolResult = mk({
    uuid: "u8",
    type: "user",
    timestamp: "2026-08-15T00:00:05.000Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: TOOL_SECRET }] },
  } as never);
  const { events } = mapAll([human("u9", MINE), toolResult]);
  const wire = JSON.stringify(events);
  // This is NOT a safety claim. A tool result is this session's own output and IS republished by
  // design; if it quotes a peer, that text rides along. Stating it as a measured limit so nobody
  // reads arm A as "no peer text can ever reach the wire".
  c("KNOWN LIMIT: a tool result IS emitted, so peer text quoted inside one is not covered by this filter",
    wire.includes(TOOL_SECRET));
}

// Native plugin prompts carry the same peer content, but arrive under the plugin's origin.
{
  const { events } = mapAll([{
    type: "user", uuid: "native-wake", origin: { kind: "plugin", name: "cotal" },
    message: { content: [{ type: "text", text: PEER_SECRET }] },
  }]);
  c("a native Cotal plugin prompt opens a channel-attributed run",
    events.some((e) => e.type === "RUN_STARTED" && (e.cotal as Record<string, unknown> | undefined)?.turnSource === "channel"));
  c("a native Cotal plugin prompt withholds its entire body", !JSON.stringify(events).includes(PEER_SECRET));
  // A prompt whose author this mapper cannot name opens its run, so the session's work stays
  // published, and its text stays off the wire. Another plugin's prompt is a program's unless the
  // plugin says the words are the person's.
  for (const [origin, turnSource, carried] of [
    [{ kind: "plugin", name: "another" }, "sdk", false],
    [{ kind: "plugin", name: "another", asUser: true }, "human", true],
    [{ kind: "unrecognised" }, "unknown", false],
  ] as const) {
    const { events } = mapAll([{ type: "user", uuid: "other-origin", origin, message: { content: MINE } }]);
    c(`a prompt of another provenance opens a ${turnSource} run: ${JSON.stringify(origin)}`,
      events.filter((e) => e.type === "RUN_STARTED").length === 1 &&
      events.some((e) => e.type === "RUN_STARTED" && (e.cotal as Record<string, unknown> | undefined)?.turnSource === turnSource));
    c(`its text is ${carried ? "carried" : "withheld"}: ${JSON.stringify(origin)}`, JSON.stringify(events).includes(MINE) === carried);
  }
}

// The owner's turn: the plugin submits the owner's own words as the user (hooks/commands.js), and
// Claude Code 2.1.330 records them under the plugin's origin with asUser.
{
  const { events } = mapAll([{
    type: "user", uuid: "owner-turn", origin: { kind: "plugin", name: "cotal", asUser: true }, promptSource: "system",
    message: { content: [{ type: "text", text: MINE }] },
  }]);
  c("an owner's turn opens a human-attributed run",
    events.some((e) => e.type === "RUN_STARTED" && (e.cotal as Record<string, unknown> | undefined)?.turnSource === "human"));
  c("an owner's turn publishes its words", JSON.stringify(events).includes(MINE));
}

// An owner's turn with images. The connector hands Claude Code the images in text it writes after
// the owner's words: one line naming the held reference on a linked conversation, one line per file
// on a launched seat. That text is the connector's and names a reference or a local path, so the
// plane publishes the owner's words alone and says how many images came with them.
{
  const ownerTurn = (uuid: string, text: string): ClaudeEntry =>
    mk({ uuid, type: "user", origin: { kind: "plugin", name: "cotal", asUser: true }, promptSource: "system", message: { content: [{ type: "text", text }] } } as never);
  const typed = (uuid: string, content: unknown): ClaudeEntry =>
    mk({ uuid, type: "user", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content } } as never);
  const said = (events: Record<string, unknown>[]): string[] =>
    events.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => String(e.delta));
  const images = (events: Record<string, unknown>[]): unknown =>
    (events.find((e) => e.type === "RUN_STARTED")?.cotal as Record<string, unknown> | undefined)?.images;
  const WORDS = "what is this?\n\nlook at the corner";
  const REFERENCE = `turn-images-${"ab".repeat(16)}`;
  const GIF = { mimeType: "image/gif" as const, data: "R0lGODlhAQABAAAAACw=" };
  const dir = mkdtempSync(join(tmpdir(), `cotal-claude-images-${"cd".repeat(16)}-`));
  try {
    const linked = mapAll([ownerTurn("linked", turnImagesPrompt(WORDS, 2, REFERENCE))]).events;
    c("a linked owner turn with images publishes the owner's words alone", JSON.stringify(said(linked)) === JSON.stringify([WORDS]), said(linked).map((t) => t.length));
    c("...and neither the reference nor the handoff line reaches the wire", !JSON.stringify(linked).includes(REFERENCE) && !JSON.stringify(linked).includes("came with this message"));
    c("...and its run says two images came with it", images(linked) === 2, images(linked));

    const linkedAlone = mapAll([ownerTurn("linked-alone", turnImagesPrompt("", 1, REFERENCE))]).events;
    c("a linked owner turn of an image alone publishes no text message",
      linkedAlone.some((e) => e.type === "RUN_STARTED") && !linkedAlone.some((e) => String(e.type).startsWith("TEXT_MESSAGE")), linkedAlone.map((e) => e.type));
    c("...and its run says one image came with it", images(linkedAlone) === 1 && !JSON.stringify(linkedAlone).includes(REFERENCE), images(linkedAlone));

    const launched = mapAll([ownerTurn("launched", promptWithImages(dir, WORDS, [GIF, GIF]))]).events;
    c("a launched owner turn with images publishes the owner's words alone", JSON.stringify(said(launched)) === JSON.stringify([WORDS]), said(launched).map((t) => t.length));
    c("...and no file path reaches the wire", !JSON.stringify(launched).includes(dir) && !JSON.stringify(launched).includes("[Image "));
    c("...and its run says two images came with it", images(launched) === 2, images(launched));

    const launchedAlone = mapAll([ownerTurn("launched-alone", promptWithImages(dir, "", [GIF]))]).events;
    c("a launched owner turn of an image alone publishes no text message and counts one image",
      images(launchedAlone) === 1 && !launchedAlone.some((e) => String(e.type).startsWith("TEXT_MESSAGE")) && !JSON.stringify(launchedAlone).includes(dir),
      launchedAlone.map((e) => e.type));

    // Only the connector's own submission is read this way. The same text typed at the keyboard is
    // the person's, and an owner's words that only resemble the connector's lines stay whole.
    const handoff = turnImagesPrompt(WORDS, 2, REFERENCE);
    const atKeyboard = mapAll([typed("typed-handoff", handoff)]).events;
    c("the same text typed at the keyboard is published as typed, with no image count",
      JSON.stringify(said(atKeyboard)) === JSON.stringify([handoff]) && images(atKeyboard) === undefined, images(atKeyboard));
    for (const [label, text] of [
      ["a count line with no reference", `${WORDS}\n\n2 images came with this message.`],
      ["a count that does not match its wording", turnImagesPrompt(WORDS, 2, REFERENCE).replace("2 images", "1 images")],
      ["an image line that names no file of a seat's image folder", `${WORDS}\n\n[Image 1: cat.png]`],
      ["image lines that do not count from one", promptWithImages(dir, WORDS, [GIF, GIF]).replace("[Image 1: ", "[Image 3: ")],
      ["the connector's line followed by more words", `${handoff}\n\nand one more thing`],
    ] as const) {
      const kept = mapAll([ownerTurn(`kept-${label}`, text)]).events;
      c(`an owner's words stay whole: ${label}`, JSON.stringify(said(kept)) === JSON.stringify([text]) && images(kept) === undefined, images(kept));
    }
    c("an owner turn with no image carries no image count", images(mapAll([ownerTurn("plain", MINE)]).events) === undefined);

    // A prompt typed with images attached: the count of its image blocks, bounded as a turn's is.
    const block = { type: "image", source: { type: "base64", media_type: "image/gif", data: GIF.data } };
    const attached = mapAll([typed("attached", [block, { type: "text", text: MINE }])]).events;
    c("a typed prompt with an image attached says one image and keeps its words", images(attached) === 1 && JSON.stringify(said(attached)) === JSON.stringify([MINE]), images(attached));
    c("a typed prompt with more images than a turn may carry reports that bound", images(mapAll([typed("many", Array.from({ length: 20 }, () => block))]).events) === 16);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Keep the cell count explicit so a deleted case cannot silently reduce coverage.
const EXPECTED = 40;
c(`every cell ran - ${EXPECTED} expected`, pass + fail === EXPECTED, `${pass + fail} cells reported`);

console.log(`agui-authorship smoke: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
