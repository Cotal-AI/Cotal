/**
 * The model id as `cotal.usage.model` may carry it. The rule is closed: a value is published only
 * when it is a name built from public model families, and anything else is `undefined`, which leaves
 * the block with its counts and no model. A name this rule does not know is lost on purpose, because
 * a rule about characters cannot tell a model's name from a deployment name, a gateway alias, an
 * inference-profile id, a key-shaped string or a credentialed host.
 *
 * This file is the only place the grammar and the lists are written; a name or a word is added here and
 * nowhere else, and SPEC.md refers to this module instead of copying the lists.
 *
 * The rule recognises names, it does not prove the provider: a deployment that someone names exactly
 * like a public model is published as that name. A family followed by a bare number of up to 8 digits
 * (`gpt-1234567`) is published. A new public model whose family or word is not on the lists is reported
 * without a model until a release changes them.
 */

/** The most characters a value may have, before and after the cut. */
const MAX_LENGTH = 128;
/** The most `-` separated tokens a name may have once its prefix and suffix are split off. */
const MAX_TOKENS = 8;

/** Public model families. A name starts with one of these, optionally followed directly by a version.
 *  Each entry has a kept cell in `agui-run-usage.smoke.ts`; `o` counts only with a version after it. */
export const MODEL_FAMILIES: ReadonlySet<string> = new Set([
  "claude", "gpt", "chatgpt", "o", "codex", "gemini", "gemma", "grok", "glm", "llama", "mistral", "codestral",
  "devstral", "magistral", "ministral", "pixtral", "qwen", "qwq", "deepseek", "kimi", "minimax", "nova", "command",
  "phi", "sonar",
]);

/** Words that may follow a family. Each entry has a kept cell in `agui-run-usage.smoke.ts`. */
export const MODEL_WORDS: ReadonlySet<string> = new Set([
  "opus", "sonnet", "haiku", "fable", "mythos", "mini", "nano", "micro", "pro", "max", "plus", "ultra", "flash",
  "lite", "turbo", "preview", "latest", "exp", "thinking", "reasoning", "reasoner", "high", "medium", "fast", "chat",
  "instruct", "coder", "code", "codex", "vision", "large", "small", "sol", "air", "long", "beta", "free", "premier", "r",
]);

/** The letters a version token may start with: `v1`, `k2`, `r1`, `m1`. */
export const MODEL_VERSION_LETTERS = "vkrm";

const REGIONS = ["us.", "eu.", "apac.", "global."];
const VENDORS = ["anthropic.", "amazon.", "meta.", "mistral.", "cohere.", "deepseek.", "openai."];

const ALLOWED = /^[a-z0-9.\-@:]+$/;
const DATE = /^@[0-9]{8}$/;
/** Every run of digits, before and after each `.`, is 1 to 8 digits. */
const NUMBER = "[0-9]{1,8}(?:\\.[0-9]{1,8})*";
/** An optional letter from the letter list, then a number, then up to two letters. */
const VERSION = new RegExp(`^[${MODEL_VERSION_LETTERS}]?${NUMBER}[a-z]{0,2}$`);
/** A family and the version that may follow it directly. */
const FAMILY_VERSION = new RegExp(`^([a-z]+?)(${NUMBER})?$`);

/** A number that no model version has the shape of: more than two dotted groups (an address, `10.24.88.199`), or two
 *  adjacent groups of 6 or more digits, whether joined by `.` or by `-` (`123456.789012`, `123456-789012`). */
const ADDRESS_SHAPED = /(?:[0-9]+\.){3,}[0-9]|[0-9]{6,}[.-][0-9]{6,}/;

const isTail = (token: string): boolean => MODEL_WORDS.has(token) || VERSION.test(token);

/** Split off the one suffix a name may carry: a date `@YYYYMMDD`, or `:` and one tail token. */
function splitSuffix(name: string): string | undefined {
  const at = name.indexOf("@");
  const colon = name.indexOf(":");
  if (at !== -1 && colon !== -1) return undefined;
  if (at !== -1) return DATE.test(name.slice(at)) ? name.slice(0, at) : undefined;
  if (colon === -1) return name;
  const tail = name.slice(colon + 1);
  return name.indexOf(":", colon + 1) === -1 && isTail(tail) ? name.slice(0, colon) : undefined;
}

/** Split off the optional region and then vendor at the front of a cloud-hosted name. */
function withoutPrefix(name: string): string {
  let rest = name;
  for (const region of REGIONS) if (rest.startsWith(region)) { rest = rest.slice(region.length); break; }
  for (const vendor of VENDORS) if (rest.startsWith(vendor)) { rest = rest.slice(vendor.length); break; }
  return rest;
}

/** Whether the first token is a listed family, with a version directly after it where `o` needs one. */
function isFamilyToken(token: string): boolean {
  const m = FAMILY_VERSION.exec(token);
  if (m === null) return false;
  const [, family, version] = m;
  if (family === undefined || !MODEL_FAMILIES.has(family)) return false;
  return family !== "o" || version !== undefined;
}

export function usageModel(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) return undefined;
  const name = value.slice(value.lastIndexOf("/") + 1);
  if (name.length === 0 || !ALLOWED.test(name)) return undefined;
  const body = splitSuffix(name);
  if (body === undefined) return undefined;
  const tokens = withoutPrefix(body).split("-");
  if (tokens.length > MAX_TOKENS || tokens.some((t) => t === "")) return undefined;
  if (ADDRESS_SHAPED.test(name)) return undefined;
  const [first, ...rest] = tokens;
  return first !== undefined && isFamilyToken(first) && rest.every(isTail) ? name : undefined;
}
