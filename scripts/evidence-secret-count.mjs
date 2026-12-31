/** Count secret-shaped strings in a cell's evidence before it is uploaded. Prints counts only. */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainEntry } from './main-entry.mjs';

// The access reviewer's patterns: a whole 58-character nkey seed of any type Cotal holds, or a PEM
// block, and a JWT. A seed cut short in a log does not count; -----BEGIN covers a whole creds file.
const patterns = { seed: /(?<![A-Z2-7])S[UOANCX][A-Z2-7]{56}(?![A-Z2-7])|-----BEGIN/g, jwt: /eyJ[A-Za-z0-9_-]{10,}\.eyJ/g };
// A pattern cannot see inside a compressed file, so gzip, zip, xz and zstd bytes are counted, not scanned.
const compressedMagic = [[0x1f, 0x8b], [0x50, 0x4b, 0x03, 0x04], [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], [0x28, 0xb5, 0x2f, 0xfd]];
const isCompressed = bytes => compressedMagic.some(magic => magic.every((byte, i) => bytes[i] === byte));

/** Every regular file under root, symlinks not followed. A missing root counts no files. */
export function countEvidenceSecrets(root) {
  const counts = { files: 0, seed: 0, jwt: 0, compressed: 0 };
  if (!existsSync(root)) return counts;
  const walk = path => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) { for (const name of readdirSync(path)) walk(join(path, name)); return; }
    if (!stat.isFile()) return;
    counts.files++;
    const bytes = readFileSync(path);
    if (isCompressed(bytes)) { counts.compressed++; return; }
    const text = bytes.toString('latin1');
    for (const [name, pattern] of Object.entries(patterns)) counts[name] += text.match(pattern)?.length ?? 0;
  };
  walk(root);
  return counts;
}

if (isMainEntry(import.meta.url)) {
  const root = process.argv[2];
  if (!root) { console.error('usage: node scripts/evidence-secret-count.mjs <evidence directory>'); process.exit(2); }
  const { files, seed, jwt, compressed } = countEvidenceSecrets(root);
  console.log(`evidence files: ${files}`);
  console.log(`seed/BEGIN matches: ${seed}`);
  console.log(`JWT matches: ${jwt}`);
  console.log(`compressed files: ${compressed}`);
  if (seed !== 0 || jwt !== 0) console.error('secret-shaped strings found; the evidence is not uploaded');
  if (compressed !== 0) console.error('compressed files are not read for secret-shaped strings; the evidence is not uploaded');
  if (seed !== 0 || jwt !== 0 || compressed !== 0) process.exit(1);
}
