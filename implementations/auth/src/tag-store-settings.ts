import { parseTag, sameTagObject, type TagAssignment } from "./tag-store-records.js";

/** Deployment settings applied at write admission before commit (SPEC 15.1, informative). They never change evaluation. */
export type TagSettings = {
  readonly values: Readonly<Record<string, readonly string[]>>;
  readonly oneValue: readonly string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function component(value: unknown, what: string): string {
  if (typeof value !== "string" || value.includes(":")) throw new Error(`tag-settings-${what}: expected one tag component`);
  try { return parseTag(value); }
  catch (cause) { throw new Error(`tag-settings-${what}: ${JSON.stringify(value)} is not a tag ${what} name`, { cause }); }
}

/** Check a configuration at load. An empty or absent configuration restricts nothing; anything not a tag category refuses to load. */
export function loadTagSettings(raw: unknown = {}): TagSettings {
  if (!isRecord(raw) || Object.keys(raw).some(key => key !== "values" && key !== "oneValue"))
    throw new Error("tag-settings: expected only values and oneValue");
  const rawValues = raw.values ?? {}, rawOne = raw.oneValue ?? [];
  if (!isRecord(rawValues) || !Array.isArray(rawOne)) throw new Error("tag-settings: values is an object and oneValue an array");
  const values: Record<string, string[]> = {};
  for (const [category, list] of Object.entries(rawValues)) {
    component(category, "category");
    if (!Array.isArray(list) || list.length === 0 || new Set(list).size !== list.length)
      throw new Error(`tag-settings-values: ${category} needs a nonempty list of distinct values`);
    values[category] = list.map(value => component(value, "value"));
  }
  const oneValue = rawOne.map(category => component(category, "category"));
  if (new Set(oneValue).size !== oneValue.length) throw new Error("tag-settings-category: duplicate one-value category");
  return { values, oneValue };
}

/** Why `added` may not join `result`, or undefined. Only the assignment a write creates is tested, so earlier rows stay valid. */
export function tagSettingsRefusal(settings: TagSettings, result: readonly TagAssignment[], added: TagAssignment): string | undefined {
  const split = added.tag.indexOf(":");
  if (split === -1) return undefined;
  const category = added.tag.slice(0, split), value = added.tag.slice(split + 1);
  const allowed = Object.hasOwn(settings.values, category) ? settings.values[category]! : undefined;
  if (allowed && !allowed.includes(value)) return `${category} takes only ${allowed.join(", ")}`;
  if (!settings.oneValue.includes(category)) return undefined;
  const held = new Set(result.filter(a => sameTagObject(a.object, added.object) && a.tag.startsWith(`${category}:`)).map(a => a.tag));
  return held.size > 1 ? `${category} takes one value for an object` : undefined;
}
