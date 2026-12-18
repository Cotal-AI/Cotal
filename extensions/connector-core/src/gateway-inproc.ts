/**
 * The gateway tools for a host that loads its tools in process rather than over MCP, such as an
 * OpenCode plugin. The same registration that serves stdio and HTTP records each tool here, and a
 * call runs its handler with the native metadata the host itself supplied, never the model's
 * arguments.
 */
import type { z } from "zod";
import { registerCotalGatewayTools, type GatewayHost, type GatewayOptions, type GatewayToolServer } from "./gateway.js";

/** One gateway tool, ready for an in-process host. */
export interface InProcessGatewayTool {
  name: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  /** Run the call. `meta` is what the host observed about the caller; it reaches
   *  {@link GatewayHost.account} as a request's `_meta` does. */
  call(args: unknown, meta: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>;
}

type Handler = (args: Record<string, unknown>, extra: { authInfo: undefined; _meta: Readonly<Record<string, unknown>>; signal: AbortSignal }) =>
  Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;

/** The gateway tools `host` serves, as {@link registerCotalGatewayTools} registers them. */
export function inProcessGatewayTools(host: GatewayHost, source: string, options: GatewayOptions = {}): InProcessGatewayTool[] {
  const tools: InProcessGatewayTool[] = [];
  const record = (name: string, config: { description?: string; inputSchema?: unknown }, handler: Handler) => {
    const input = config.inputSchema as z.ZodObject<z.ZodRawShape>;
    tools.push({
      name,
      description: config.description ?? "",
      input,
      async call(args, meta, signal) {
        const parsed = input.safeParse(args ?? {});
        if (!parsed.success) return { text: `${name}: ${parsed.error.issues.map((i) => i.message).join("; ")}`, isError: true };
        const r = await handler(parsed.data as Record<string, unknown>, { authInfo: undefined, _meta: meta, signal: signal ?? new AbortController().signal });
        return { text: r.content.map((c) => c.text ?? "").join("\n"), isError: r.isError === true };
      },
    });
    return {};
  };
  registerCotalGatewayTools({ registerTool: record } as unknown as GatewayToolServer, host, source, options);
  return tools;
}
