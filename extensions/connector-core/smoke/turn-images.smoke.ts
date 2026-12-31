/**
 * A turn's images held for one conversation, and `cotal_turn_images` returning them, with no broker
 * and nothing written to disk.
 *
 * Covered: the prompt a harness takes names the count and the reference and carries no image text;
 * the tool returns the held images with their count and media types; a reference from another
 * connection, one no store ever held, one whose turn ended and one past the store's time bound each
 * return no image with the same plain refusal; the byte bound refuses a turn before anything is
 * held and leaves what was already held readable; two turns held at once each return their own
 * images only; the tool is offered only where a host lists it, and a connection whose dispatcher
 * holds no store refuses it the same way; and its results never ride the event payload rail.
 *
 * A conversation is served through the gateway, so the last section calls the tool as a client
 * does, over a real MCP server and client, and reads the image parts out of the reply itself. The
 * suite reads back everything it printed and fails if any image text reached it.
 *
 * Run: pnpm smoke:turn-images
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TurnImage } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { MeshAgent } from "../src/agent.js";
import { CommandRefused, type CommandDispatcher } from "../src/agent-commands.js";
import type { AgentConfig } from "../src/config.js";
import { isCotalPayloadExcludedTool } from "../src/event-payload-policy.js";
import { GATEWAY_TOOLS, NATIVE_GATEWAY_TOOLS, registerCotalGatewayTools, type GatewayConnection, type GatewayHost } from "../src/gateway.js";
import { cotalToolSpecs } from "../src/tool-specs.js";
import type { ToolResult } from "../src/tool-specs-shared.js";
import { turnImagesSpec } from "../src/tool-specs-turn-images.js";
import { toolResultContent } from "../src/tools.js";
import {
  TURN_IMAGES_MAX_BYTES, TURN_IMAGES_NOT_HELD, TURN_IMAGES_TOOL, TurnImageStore, turnImagesPrompt, type TurnImageBounds,
} from "../src/turn-image-store.js";

const printed: string[] = [];
const say = console.log.bind(console);
const shown = (value: unknown): string => {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
};
console.log = (...args: unknown[]): void => {
  printed.push(args.map(shown).join(" "));
  say(...args);
};

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const config: AgentConfig = {
  space: "smoke", name: "conversation", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

/** Synthetic bytes, so every cell can prove no image text reached the suite's output. */
const picture = (mimeType: TurnImage["mimeType"], body: string): TurnImage => ({ mimeType, data: Buffer.from(body).toString("base64") });
const RED = picture("image/png", "red-pixels-not-really-a-png");
const BLUE = picture("image/webp", "blue-pixels-not-really-a-webp");
const GREEN = picture("image/gif", "green-pixels-not-really-a-gif");
const TINY = picture("image/png", "x");
const SECRET = [RED, BLUE, GREEN].map((image) => image.data);

/** One connection: its dispatcher, the store that dispatcher holds, and its agent. */
function conversation(bounds?: TurnImageBounds): { agent: MeshAgent; store: TurnImageStore } {
  const store = new TurnImageStore(bounds);
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    list: async () => [],
    dispatch: async () => {},
    turn: async () => {},
    images: true,
    turnImages: store,
  };
  return { agent: new MeshAgent(config, undefined, { commands: dispatcher }), store };
}

const spec = turnImagesSpec();
const read = async (agent: MeshAgent, reference: string): Promise<ToolResult> =>
  spec.run(agent, config, { reference });
const refused = (result: ToolResult): boolean =>
  result.isError === true && (result.images ?? []).length === 0 && result.text === `${TURN_IMAGES_TOOL}: ${TURN_IMAGES_NOT_HELD}`;

console.log("\nthe prompt a harness takes");
{
  const reference = "turn-images-0123456789abcdef0123456789abcdef";
  const two = turnImagesPrompt("what is this?", 2, reference);
  check(
    "the owner's words come first, then one line naming the count, the tool and the reference",
    two === `what is this?\n\n2 images came with this message. Read them with the ${TURN_IMAGES_TOOL} tool on this conversation's own connection, reference ${reference}.`,
    two,
  );
  const alone = turnImagesPrompt("", 1, reference);
  check("a turn of one image alone is the line by itself, in the singular", alone === `1 image came with this message. Read it with the ${TURN_IMAGES_TOOL} tool on this conversation's own connection, reference ${reference}.`, alone);
  check("the prompt carries no image text", !SECRET.some((data) => two.includes(data) || alone.includes(data)));
}

console.log("\nreading a held turn");
{
  const { agent, store } = conversation();
  const reference = store.hold([RED, BLUE]);
  const result = await read(agent, reference);
  check(
    "the turn's images come back on the connection that holds them, in order, with their media types",
    result.isError === undefined && result.text === "2 images from that turn." &&
      JSON.stringify(result.images) === JSON.stringify([{ data: RED.data, mimeType: "image/png" }, { data: BLUE.data, mimeType: "image/webp" }]),
    { text: result.text, types: (result.images ?? []).map((i) => i.mimeType) },
  );
  const again = await read(agent, reference);
  check("a second read while the turn runs returns them again", (again.images ?? []).length === 2 && again.isError === undefined);
  const one = await read(agent, store.hold([GREEN]));
  check("one image reads in the singular", one.text === "1 image from that turn." && (one.images ?? []).length === 1, one.text);
}

console.log("\nreferences that hold nothing");
{
  const mine = conversation();
  const theirs = conversation();
  const reference = mine.store.hold([RED]);
  const crossed = await read(theirs.agent, reference);
  check("a reference from another connection returns no image", refused(crossed), { text: crossed.text, images: (crossed.images ?? []).length });
  check("...and it still reads on the connection that holds it", (await read(mine.agent, reference)).images?.length === 1);
  const unknown = await read(mine.agent, "turn-images-ffffffffffffffffffffffffffffffff");
  check("a reference no store ever held returns no image", refused(unknown), unknown.text);

  const ended = conversation();
  const over = ended.store.hold([RED, BLUE]);
  ended.store.clear();
  const afterTurn = await read(ended.agent, over);
  check("a reference whose turn ended returns no image", refused(afterTurn), afterTurn.text);

  const dropped = conversation();
  const never = dropped.store.hold([RED]);
  dropped.store.release(never);
  check("a reference released because its prompt was never submitted returns no image", refused(await read(dropped.agent, never)));

  const brief = conversation({ ttlMs: 20 });
  const expiring = brief.store.hold([RED]);
  await wait(120);
  const expired = await read(brief.agent, expiring);
  check("a reference past the store's time bound returns no image", refused(expired), expired.text);

  const plain: CommandDispatcher = { targets: new Set(["command"]), list: async () => [], dispatch: async () => {} };
  const noStore = new MeshAgent(config, undefined, { commands: plain });
  check("a connection whose dispatcher holds no store refuses the same way", refused(await read(noStore, reference)));
  check("...and its agent names no store", noStore.turnImages === undefined);
}

console.log("\nthe bounds");
{
  const small = conversation({ maxBytes: RED.data.length + 8 });
  const kept = small.store.hold([RED]);
  let thrown: unknown;
  try { small.store.hold([BLUE, GREEN]); } catch (e) { thrown = e; }
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  check("a turn that would pass the byte bound is refused, failed-precondition", thrown instanceof CommandRefused && thrown.code === "failed-precondition", message);
  check("...the refusal names the bound, the bytes held and the count, and no image text", /at most \d+ bytes and \d+ now; these 2 /.test(message) && !SECRET.some((data) => message.includes(data)));
  check("...nothing was held, so the turn already held still reads", (await read(small.agent, kept)).images?.length === 1);
  check("...and another turn within the bound is still taken", typeof small.store.hold([TINY]) === "string");

  const shipped = new TurnImageStore();
  let past: unknown;
  try { shipped.hold([{ mimeType: "image/png", data: "A".repeat(TURN_IMAGES_MAX_BYTES + 1) }]); } catch (e) { past = e; }
  check("a store on the shipped bound refuses a turn over it too", past instanceof CommandRefused, past instanceof Error ? past.name : past);
}

console.log("\ntwo turns at once");
{
  const { agent, store } = conversation();
  const first = store.hold([RED]);
  const second = store.hold([BLUE, GREEN]);
  const one = await read(agent, first);
  const two = await read(agent, second);
  check(
    "each reference returns its own turn's images and no other's",
    first !== second && JSON.stringify((one.images ?? []).map((i) => i.mimeType)) === '["image/png"]' &&
      JSON.stringify((two.images ?? []).map((i) => i.mimeType)) === '["image/webp","image/gif"]',
    [one.images?.length, two.images?.length],
  );
  store.release(first);
  check("dropping one turn leaves the other readable", refused(await read(agent, first)) && (await read(agent, second)).images?.length === 2);
}

console.log("\nwhere the tool is offered");
{
  const all = cotalToolSpecs(config).map((s) => s.name);
  check("a host that names no tool set is offered nothing, so a managed seat has no such tool", !all.includes(TURN_IMAGES_TOOL), all.length);
  const offered = cotalToolSpecs(config, "smoke", undefined, new Set([TURN_IMAGES_TOOL])).map((s) => s.name);
  check("a host that lists it is offered it", JSON.stringify(offered) === JSON.stringify([TURN_IMAGES_TOOL]), offered);
  check("it is not an ordinary gateway tool, and an embedder may register it", !GATEWAY_TOOLS.has(TURN_IMAGES_TOOL) && NATIVE_GATEWAY_TOOLS.has(TURN_IMAGES_TOOL));
  check("its result never rides the event payload rail", isCotalPayloadExcludedTool(`mcp__cotal__${TURN_IMAGES_TOOL}`) && isCotalPayloadExcludedTool(TURN_IMAGES_TOOL));
}

console.log("\nthrough the gateway, as a conversation receives it");
{
  const { agent, store } = conversation();
  const reference = store.hold([RED, BLUE]);
  const connection: GatewayConnection = { id: "conversation-1", agent, config, tools: new Set([TURN_IMAGES_TOOL]) };
  const host: GatewayHost = {
    account: () => "local",
    open: async () => { throw new Error("this suite opens no connection"); },
    find: async (_account, id) => (id === connection.id ? connection : undefined),
    close: async () => false,
  };
  const server = new McpServer({ name: "turn-images", version: "0" });
  registerCotalGatewayTools(server, host, "smoke", { tools: new Set([TURN_IMAGES_TOOL]) });
  const client = new Client({ name: "turn-images", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  type Part = { type: string; text?: string; data?: string; mimeType?: string };
  const call = async (args: Record<string, unknown>): Promise<{ parts: Part[]; isError: boolean }> => {
    const reply = await client.callTool({ name: TURN_IMAGES_TOOL, arguments: args }) as { content?: Part[]; isError?: boolean };
    return { parts: reply.content ?? [], isError: reply.isError === true };
  };
  try {
    const listed = (await client.listTools()).tools.map((t) => t.name);
    check("the gateway registers the tool for a host that lists it", listed.includes(TURN_IMAGES_TOOL), listed);
    const held = await call({ connection_id: connection.id, reference });
    const images = held.parts.filter((part) => part.type === "image");
    check(
      "the reply a conversation receives carries one image part per image, in order, with its bytes and media type",
      images.length === 2 && images[0]?.data === RED.data && images[0]?.mimeType === "image/png" &&
        images[1]?.data === BLUE.data && images[1]?.mimeType === "image/webp",
      { parts: held.parts.map((part) => part.type), types: images.map((part) => part.mimeType) },
    );
    check("...with the count as its first part, and no error", held.parts[0]?.type === "text" && held.parts[0].text === "2 images from that turn." && !held.isError, held.parts[0]?.type);
    const nothing = await call({ connection_id: connection.id, reference: "turn-images-ffffffffffffffffffffffffffffffff" });
    check("a reference the connection holds nothing for comes back as text alone", nothing.isError && nothing.parts.every((part) => part.type === "text"), nothing.parts.map((part) => part.type));
    const foreign = await call({ connection_id: "another-conversation", reference });
    check("a call naming another connection is refused and carries no image", foreign.isError && foreign.parts.every((part) => part.type === "text"), foreign.parts.map((part) => part.type));
  } finally {
    await client.close();
    await server.close();
  }
}

console.log("\nthe renderer both surfaces use");
{
  const structured = { text: "spawned", structured: { status: "starting" } };
  check(
    "a result with structured data renders as the gateway has always rendered it, text alone",
    JSON.stringify(toolResultContent(structured, false)) === JSON.stringify({ content: [{ type: "text", text: "spawned" }] }),
    toolResultContent(structured, false),
  );
  check(
    "...and a local session still gets its JSON text and structured content",
    JSON.stringify(toolResultContent(structured)) === JSON.stringify({
      content: [{ type: "text", text: "spawned" }, { type: "text", text: '{"status":"starting"}' }],
      structuredContent: { status: "starting" },
    }),
    toolResultContent(structured),
  );
}

check("no image text reached this suite's output", !printed.some((line) => SECRET.some((data) => line.includes(data))), printed.length);
finish();
