/** The most characters a model id may carry on the wire. */
const MAX_MODEL = 128;
const MODEL_CHARS = /^[A-Za-z0-9._:@+-]+$/;
const ACCOUNT_ID = /[0-9]{12}/;

/**
 * The model id as `cotal.usage.model` may carry it, or `undefined` when it may not carry one. A value
 * with a `/` is cut to the text after its last `/`, which drops every provider, project, account and
 * organisation part of a path or an ARN and keeps the model's own name; nothing after it, or an `arn:`
 * value with no `/` at all, names no model, and the cut comes first, so `provider/arn:local` is judged as `arn:local`. A value that begins `ft:` is a fine-tune and keeps `ft:`
 * and its base model only, because the fields after it name an organisation and a project. What is
 * left must be 1 to 128 characters of `A-Z a-z 0-9 . _ : @ + -`, at most one `:`, and no run of 12 or
 * more digits, which is the length of an account id. An id that fails is left out whole, never cut
 * or rewritten further, and the block keeps its counts.
 */
export function usageModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let name = value.slice(value.lastIndexOf("/") + 1);
  if (name.startsWith("arn:")) return undefined;
  if (name.startsWith("ft:")) {
    const base = name.split(":")[1];
    if (base === undefined || base === "") return undefined;
    name = `ft:${base}`;
  }
  if (name.length < 1 || name.length > MAX_MODEL || !MODEL_CHARS.test(name) || ACCOUNT_ID.test(name)) return undefined;
  return name.split(":").length > 2 ? undefined : name;
}
