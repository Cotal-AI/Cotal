// How long it takes to check the app's files right after they were written, one after the other and several at once.
// It writes three copies of the installed app's runtime folder into a new folder under %TEMP%, checks them, and removes them again.
// Nothing else on the computer changes. Run with UV_THREADPOOL_SIZE=16: node check-files.mjs <the app's folder>
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const source = join(process.argv[2], 'runtime'), { version, files } = JSON.parse(readFileSync(join(source, 'desktop-runtime.json'), 'utf8'));
const root = mkdtempSync(join(tmpdir(), 'cotal-check-files-')), seconds = since => ((performance.now() - since) / 1000).toFixed(1);
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
let size = 0;
const write = name => {
  const to = join(root, name), since = performance.now(); size = 0;
  for (const { path } of files) { const bytes = readFileSync(join(source, path)), at = join(to, path); size += bytes.length; mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, bytes); }
  return { to, took: seconds(since) };
};
const oneByOne = to => { const since = performance.now(); for (const { path, sha256 } of files) if (sum(readFileSync(join(to, path))) !== sha256) throw new Error(path); return seconds(since); };
const together = async (to, count) => {
  const since = performance.now(); let next = 0;
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < files.length) {
      const { path, sha256 } = files[next++], file = await open(join(to, path));
      try { if (sum(await file.readFile()) !== sha256) throw new Error(path); } finally { await file.close(); }
    }
  }));
  return seconds(since);
};
try {
  const a = write('a'), first = oneByOne(a.to), again = oneByOne(a.to), b = write('b'), eight = await together(b.to, 8), c = write('c'), sixteen = await together(c.to, 16);
  console.log(`Cotal ${version}: ${files.length} files, ${(size / 1e6).toFixed(0)} MB, ${cpus().length} processors, Node ${process.versions.node}, ${process.env.UV_THREADPOOL_SIZE ?? 4} readers`);
  console.log(`written in ${a.took} s, ${b.took} s and ${c.took} s`);
  console.log(`new files, one after the other: ${first} s. The same files again: ${again} s`);
  console.log(`new files, 8 at once: ${eight} s. 16 at once: ${sixteen} s`);
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); }
