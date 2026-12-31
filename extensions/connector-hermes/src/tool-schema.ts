/**
 * Render the shared Cotal tool surface as Hermes plugin-tool descriptors.
 *
 * One source of truth: {@link cotalToolSpecs} (connector-core). We do NOT hand-write the Hermes
 * tool list — we generate `{name, description, parameters}` from each spec (the spec's closed Zod
 * object → JSON Schema via Zod 4's `toJSONSchema`) so a Hermes peer gets exactly the same `cotal_*`
 * surface as Claude Code / OpenCode, and `parity.smoke.ts` fails if the two ever drift.
 *
 * The descriptors are written to a file the launcher hands the gateway (`COTAL_TOOLS_FILE`); the
 * Python plugin reads it at `register(ctx)` time so tool registration stays synchronous and never
 * has to block on the bridge. Tool *calls* still ride the bridge at runtime.
 */
import { z } from "zod";
import { cotalToolSpecs, type AgentConfig } from "@cotal-ai/connector-core";

/** A Hermes plugin tool: name + description + a JSON-Schema object for its parameters. */
interface HermesToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const PULL_INBOX_DESCRIPTION =
  "Pull and clear quiet-channel ambient waiting for you. Connector-managed automatic traffic " +
  "stays queued; in focus mode, normal channel recall is also shown read-only. With peek, also shows " +
  "the queued automatic messages without clearing anything; they are still delivered to you, " +
  "except one you answer with cotal_dm and its message_id as replyTo.";

/** Build the Hermes tool descriptors for a given agent config (rendered from the shared specs). */
export function hermesToolDescriptors(config: AgentConfig): HermesToolDescriptor[] {
  return cotalToolSpecs(config, "hermes", undefined, undefined, undefined, undefined, true).map((spec) => {
    const parameters = z.toJSONSchema(spec.schema) as Record<string, unknown>;
    return { name: spec.name, description: spec.name === "cotal_inbox" ? PULL_INBOX_DESCRIPTION : spec.description, parameters };
  });
}
