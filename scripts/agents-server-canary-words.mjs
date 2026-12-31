/** Fixed words for the agents-server canary receipt. No id, path, transcript or log text leaves through them. */

const fixed = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

/** Whether the seat's chat after a route is the one it had before, by the two ids read from OpenCode. */
export function chatWord(before, after) {
  if (typeof before !== 'string' || typeof after !== 'string' || !before || !after) return 'unread';
  return before === after ? 'same' : 'other';
}

/** The session ids of one OpenCode 2.x `GET /api/session` page, reading only each row's `id`. */
export function sessionIds(text) {
  let page;
  try { page = JSON.parse(text); } catch { return undefined; }
  if (!page || typeof page !== 'object' || Array.isArray(page) || !Array.isArray(page.data) || !page.cursor || typeof page.cursor !== 'object') return undefined;
  const ids = page.data.map(row => row?.id);
  return ids.every(id => typeof id === 'string' && id !== '') ? ids : undefined;
}

/** The line that ties the canary to the server's seats; any other version or connector licenses nothing. */
export function licenseLine({ source, connector, connectorVersion } = {}) {
  return source === '0.175.3' && connector === 'opencode' && connectorVersion === '0.175.3'
    ? 'source 0.175.3 connector opencode connector-version 0.175.3'
    : 'does not license';
}

/** The run stops at the first seat that is not back in its chat or whose message did not arrive once. */
export function stopsHere({ chat, delivered }) {
  return chat !== 'same' || delivered !== 1;
}

/** One receipt line: a fixed name and a fixed word or a non-negative count. Anything else throws. */
export function receiptLine(name, value) {
  const word = typeof value === 'string' && fixed.test(value);
  const count = Number.isSafeInteger(value) && value >= 0;
  if (typeof name !== 'string' || !fixed.test(name) || !(word || count)) throw new Error(`${String(name)}: not a fixed word`);
  return `${name} ${value}`;
}
