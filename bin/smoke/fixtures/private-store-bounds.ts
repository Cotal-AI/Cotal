/** The private unit store's bounds the service suites grade against, in one place. Each connector set under
 *  `config/cotal/installs/<key>/sets/<version>`, and everything else in the private home taken together, is bounded at
 *  PER_PART; the whole home is bounded at TOTAL. If the bound's shape changes, it changes here. */
export const PER_PART = { entries: 20_000, bytes: 1024 * 1024 * 1024 } as const;
export const TOTAL = { entries: 160_000, bytes: 8 * 1024 * 1024 * 1024 } as const;
