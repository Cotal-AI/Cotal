/**
 * What a service says about itself (SPEC 13.7): one line on its service record. A person who approves the
 * registration and a caller who lists the service see it as a quotation. It gives no right.
 */

/** The most characters a description has, counted as Unicode code points like the contract's `maxLength`. */
export const SERVICE_DESCRIPTION_MAX_CHARACTERS = 200;

/** One line of 1 to 200 characters. Refused are control characters, line and paragraph separators, unpaired surrogates,
 *  every format or other invisible character, and whitespace at either end. An agent would read an invisible character
 *  that the person who approved the text never saw. The rule also refuses joined emoji, emoji variant selectors and the
 *  zero-width non-joiner. */
export const SERVICE_DESCRIPTION_SCHEMA = Object.freeze({
  type: "string", minLength: 1, maxLength: SERVICE_DESCRIPTION_MAX_CHARACTERS,
  pattern: "^[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}\\p{Default_Ignorable_Code_Point}]+$",
  not: Object.freeze({ pattern: "^(?:\\s|.*\\s$)" } as const),
} as const);
const ONE_LINE = new RegExp(SERVICE_DESCRIPTION_SCHEMA.pattern, "u");
const OUTER_SPACE = new RegExp(SERVICE_DESCRIPTION_SCHEMA.not.pattern, "u");

export function isServiceDescription(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length <= 2 * SERVICE_DESCRIPTION_MAX_CHARACTERS
    && [...raw].length <= SERVICE_DESCRIPTION_MAX_CHARACTERS && ONE_LINE.test(raw) && !OUTER_SPACE.test(raw);
}

export interface ShownServiceDescription {
  description?: string;
  /** The record holds a text that breaks the rule above. It is not shown, shortened or repaired. */
  descriptionUnreadable?: true;
}

/** What a reader may show of a stored service record. A record without a description gives neither field. */
export function serviceDescriptionOf(spec: { description?: unknown }): ShownServiceDescription {
  if (spec.description === undefined) return {};
  return isServiceDescription(spec.description) ? { description: spec.description } : { descriptionUnreadable: true };
}

/** The line a person is shown: the service's name, then its own words in quotation marks. */
export function quotedServiceDescription(service: string, shown: ShownServiceDescription): string | undefined {
  if (shown.descriptionUnreadable) return `${service} carries a description that cannot be shown.`;
  return shown.description === undefined ? undefined : `${service} says about itself: ${JSON.stringify(shown.description)}`;
}
