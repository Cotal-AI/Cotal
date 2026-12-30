/**
 * Tools an embedder adds to the remote gateway beside Cotal's own, for what only its service can do.
 *
 * The gateway keeps the door: it authenticates the account, finds the connection the call names and runs the tool
 * only when that connection lists it. It decides nothing about what the tool does. A tool that reaches the mesh calls
 * it as the connection's own agent, so whatever serves that call decides it from the connection's own grant.
 *
 * What a tool throws never reaches the caller or the log: a failed fetch can name an address that opens a file.
 */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { GatewayConnection } from "./gateway.js";

/** One block of a host tool's answer. Each stays a block of its own, so text from somebody else cannot pass for the
 *  tool's own words beside it. */
export type GatewayHostToolBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

/** What a host tool answers. A refusal the caller should read is an answer with `isError`, never a throw. */
export interface GatewayHostToolResult {
  readonly content: readonly GatewayHostToolBlock[];
  readonly isError?: boolean;
}

export interface GatewayHostTool {
  /** Lowercase letters, digits and underscores, starting with a letter. `cotal_` names are Cotal's own. A published
   *  name is kept: a client can store the tool list, and a renamed tool breaks the stored one. */
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  /** The declaration's `_meta`, for what one chat app wants to know of a tool. The gateway passes it on and reads nothing in it. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** The arguments, without `connection_id`, which the gateway adds. Any other argument is refused. */
  readonly schema: Readonly<Record<string, z.ZodType>>;
  /** Runs for a connection the caller owns and whose {@link GatewayConnection.tools} lists this tool, with arguments
   *  the schema accepted. `signal` aborts when the client goes away or the call reaches its time limit. The tool then
   *  stops and gives back what it holds. */
  run(connection: GatewayConnection, args: Record<string, unknown>, call: { readonly signal: AbortSignal }): Promise<GatewayHostToolResult>;
}

/** Makes a host's tools with the zod the gateway checks them with, so a host's own version cannot disagree with it.
 *  A client can store the list for all its accounts, so it is the same for every caller and names no space. */
export type GatewayHostTools = (zod: typeof z) => readonly GatewayHostTool[];

const NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The tools of `make`. Throws on a name or an argument that is the gateway's own. */
export function hostTools(make: GatewayHostTools | undefined): readonly GatewayHostTool[] {
  const tools = make?.(z) ?? [];
  for (const { name, schema } of tools) {
    if (!NAME.test(name) || name.startsWith("cotal_")) throw new Error(`a host tool cannot be named ${JSON.stringify(name)}`);
    if ("connection_id" in schema) throw new Error(`the host tool ${name} cannot take connection_id, which the gateway adds itself`);
  }
  return tools;
}

const failed = (text: string) => ({ content: [{ type: "text" as const, text: `${text} Check whether it did anything before you call it again.` }], isError: true as const });

function copy(block: GatewayHostToolBlock) {
  if (block.type === "text") return { type: block.type, text: block.text };
  if (block.type === "image") return { type: block.type, data: block.data, mimeType: block.mimeType };
  throw new TypeError("not a text or image block");
}

/** Run a host tool for at most `seconds`, and answer also when it throws or never returns. */
export async function runHostTool(tool: GatewayHostTool, connection: GatewayConnection, args: Record<string, unknown>, client: AbortSignal, seconds: number) {
  const limit = AbortSignal.timeout(seconds * 1000);
  const signal = AbortSignal.any([client, limit]);
  const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  try {
    signal.throwIfAborted();
    // An async call, so that a tool that throws at once also loses this race and does not skip it.
    const result = await Promise.race([(async () => tool.run(connection, args, { signal }))(), stopped]);
    return { content: result.content.map(copy), ...(result.isError ? { isError: true as const } : {}) };
  } catch (e) {
    const why = limit.aborted ? "time limit" : e instanceof Error ? e.constructor.name : typeof e;
    if (!client.aborted) console.error(`cotal gateway: the host tool ${tool.name} failed (${why})`);
    if (limit.aborted) return failed(`${tool.name} did not finish within ${seconds} seconds and was told to stop.`);
    return failed(`${tool.name} failed.`);
  }
}
