import type { FlagSpec, FlagValues, ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, jsonFlag, mcpConsent, mcpConsentPath, plainFlag, presentationOf, setMcpConsent, writeResult } from "@cotal-ai/workspace";

export const hostFlags = [jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];

/**
 * `cotal host mcp [allow | deny]`: this computer's consent to MCP servers from Cloud. With no word it
 * reads the setting; `allow` turns it on and `deny` off. It is off until the computer's user allows it.
 * The Manager pins it into each seat at launch, so a change applies to agents started after it.
 */
export async function host(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values as FlagValues<typeof hostFlags>);
  const [topic, word, extra] = args.positionals;
  if (topic !== "mcp" || extra !== undefined || (word !== undefined && word !== "allow" && word !== "deny"))
    throw new CommandFailure("refused", "USAGE_INVALID", "usage: cotal host mcp [allow | deny]");
  if (word !== undefined) setMcpConsent(word === "allow");
  const allow = mcpConsent();
  writeResult(presentation, {
    command: "host mcp",
    target: { path: mcpConsentPath() },
    result: { allow },
    completeness: "complete",
    warnings: [],
  }, () => ({ sections: [{ title: "MCP servers from Cloud", blocks: [{ kind: "lines", lines: [
    allow
      ? "Allowed. Agents started from now on accept them. A server runs as this computer account, with what the account can reach, like the agent's own tools."
      : "Not allowed. Run `cotal host mcp allow` to allow them.",
    ...(word !== undefined ? ["Agents already running keep the setting they started with; restart them to apply it."] : []),
  ] }] }] }));
}
