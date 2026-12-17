import type { UserAuthLaunch } from "@cotal-ai/core";
import { qualifiedOpenCode2Version } from "./opencode-line.js";

// Match the selected provider, never the presence of some other provider's key.
const providerKeys = new Map([
  ["opencode", "OPENCODE_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
]);

const refusal = {
  owner: "the seat and its hosted Manager are not proven to have the same owner",
  openCode: "private credentials require OpenCode 2.4.3",
  platform: "private credential file ownership is not supported on this platform",
  node: "private credentials require Node 22.13 or later",
  provider: "the selected model does not have a supported provider key in the seat's env vars",
} as const;

export type CredentialCustodyRefusal = keyof typeof refusal;

export function credentialCustodyRefusalText(cause: CredentialCustodyRefusal): string {
  return refusal[cause];
}

export function readCredentialCustodyRefusal(raw: string | undefined): CredentialCustodyRefusal | undefined {
  return raw !== undefined && Object.hasOwn(refusal, raw) ? raw as CredentialCustodyRefusal : undefined;
}

export function credentialCustodyCause(
  userAuth: UserAuthLaunch,
  version: string,
  env: NodeJS.ProcessEnv,
  uid: number | undefined,
  nodeVersion = process.versions.node,
): CredentialCustodyRefusal | undefined {
  if (userAuth.managerOwnerMatch !== true || !env.COTAL_MANAGER_INSTANCE)
    return "owner";
  if (qualifiedOpenCode2Version(version) !== "2.4.3") return "openCode";
  if (uid === undefined) return "platform";
  // Node's SQLite built-in requires an experimental flag before 22.13.
  const [major, minor] = nodeVersion.split(".").map(Number);
  if (!(major > 22 || (major === 22 && minor >= 13))) return "node";
  const [provider, model] = env.COTAL_MODEL?.split("/", 2) ?? [];
  const key = provider && providerKeys.get(provider);
  if (!model || !key || !env[key]?.trim()) return "provider";
  return undefined;
}
