/**
 * Fixed options (SPEC 13.6 `spawn.fixedOptions`, 13.22 Settings): the values a launcher allows an
 * owner to choose for a setting that widens what a harness may do, such as its approval policy or
 * sandbox.
 *
 * Every widening setting is locked unless the launch names it. A launch names a setting with the values
 * the owner may choose, and only those are writable. A launch that names nothing, `{}` or no map at all,
 * lets nothing widen: no reader treats a missing map as open. The Manager records the map with the
 * launch and writes it fresh into each launch's material, on resume and restart too, so the record is
 * the source and never a file the seat could have changed. It reaches the seat only in that material
 * file (see `launch-material.ts`), never in the environment or on the agent endpoint, so neither a
 * caller of the agent's commands nor a process the agent starts can set it. The seat then enforces it
 * on every path with that effect it can see: `set-option`, a client of the harness such as an attached
 * terminal, and the next launch.
 */

/** The setting ids and values a fixed-options map uses: the `options` id and value tokens. */
const OPTION_ID = /^[a-z0-9-]{1,64}$/;
const VALUE = /^[^\s\p{C}]{1,64}$/u;
/** At most this many settings, each with at most this many allowed values. */
export const FIXED_OPTIONS_MAX = 16;

/** Setting id to the values the owner may choose for it. */
export type FixedOptions = Readonly<Record<string, readonly string[]>>;

/** The map checked, or a sentence naming what is wrong. */
export function parseFixedOptions(raw: unknown, where = "fixedOptions"): FixedOptions {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${where} must be an object of setting ids to lists of allowed values`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > FIXED_OPTIONS_MAX) throw new Error(`${where} names ${entries.length} settings, more than ${FIXED_OPTIONS_MAX}`);
  const out: Record<string, readonly string[]> = {};
  for (const [id, values] of entries) {
    if (!OPTION_ID.test(id)) throw new Error(`${where} names the setting ${JSON.stringify(id)}, which is not a setting id (a-z, 0-9 and -, at most 64)`);
    if (!Array.isArray(values) || values.length === 0 || values.length > FIXED_OPTIONS_MAX)
      throw new Error(`${where}.${id} must list 1 to ${FIXED_OPTIONS_MAX} allowed values`);
    for (const v of values)
      if (typeof v !== "string" || !VALUE.test(v)) throw new Error(`${where}.${id} holds ${JSON.stringify(v)}, which is not a value token`);
    if (new Set(values).size !== values.length) throw new Error(`${where}.${id} lists a value twice`);
    out[id] = Object.freeze([...(values as string[])]);
  }
  return Object.freeze(out);
}

/** Why the owner may not set a widening setting to `value`, or undefined when the launch allows it.
 *
 *  THE ONE PLACE THIS POLICY IS DECIDED. A setting is writable only to a value its launch named. A
 *  seat under a role's model policy is governed at launch and stays locked whatever the map says. */
export function widenRefusal(fixed: FixedOptions | undefined, id: string, value: string, opts: { policed?: string } = {}): string | undefined {
  if (opts.policed !== undefined)
    return `this agent launched under modelPolicy.${opts.policed}, which judges what it may do at launch only`;
  const allowed = fixed?.[id];
  if (allowed === undefined) return "its launch did not name this setting, so it stays as launched";
  return allowed.includes(value) ? undefined : `its launch allows only ${allowed.join(", ")} for this setting`;
}

/** The values of a widening setting the owner may choose, among `known`, the harness's own list, in
 *  that order. Empty when the setting is locked. */
export function allowedValues(fixed: FixedOptions | undefined, id: string, known: readonly string[], opts: { policed?: string } = {}): string[] {
  return known.filter((v) => widenRefusal(fixed, id, v, opts) === undefined);
}
