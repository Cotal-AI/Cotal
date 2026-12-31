// @ts-check
/**
 * Write the published release the Claude turn suite installs as its baseline into bin/smoke/claude-load-pin.json:
 * every first-party package of that version, each with the sha512 integrity the public registry gives for it. The
 * suite serves those archives through the same loopback overlay as the candidate, so nothing first-party is fetched
 * unpinned, and the overlay takes only the whole fixed group (.changeset/config.json), so every one is pinned.
 *
 * A person moving the baseline runs this, reads the diff and commits it. Nothing runs it on its own.
 * Usage: node scripts/pin-claude-turn-baseline.mjs <version>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMainEntry } from './main-entry.mjs';

const root = resolve(import.meta.dirname, '..');

/** @param {string} version @returns {Promise<Record<string, string>>} */
export async function baselineIntegrity(version) {
  const names = /** @type {string[][]} */ (JSON.parse(readFileSync(resolve(root, '.changeset/config.json'), 'utf8')).fixed).flat().sort();
  /** @type {Record<string, string>} */
  const pinned = {};
  for (const name of names) {
    const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}/${version}`, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`${name}@${version}: the registry answered ${response.status}`);
    const integrity = (await response.json())?.dist?.integrity;
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new Error(`${name}@${version}: the registry gives no sha512 integrity`);
    pinned[name] = integrity;
  }
  return pinned;
}

if (isMainEntry(import.meta.url)) {
  const version = process.argv[2];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('usage: node scripts/pin-claude-turn-baseline.mjs <version>');
  const file = resolve(root, 'bin/smoke/claude-load-pin.json');
  const pin = JSON.parse(readFileSync(file, 'utf8'));
  pin.turnBaseline = { version, integrity: await baselineIntegrity(version) };
  writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`pinned ${Object.keys(pin.turnBaseline.integrity).length} packages of ${version}`);
}
