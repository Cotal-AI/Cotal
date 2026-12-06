import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

const identityStatement = /Symbol\.for\('cotal\.execution\.identity'\), \{value:Object\.freeze\((\{.*\})\)\}\);/;

/** A foreground Manager runs from the copy it keeps. The product attributes the process to an installation from the
 *  launcher beside that copy, and the launcher states the entry it loaded, so the loaded package is read from that
 *  statement the way the product reads it. `attribute` is the product's own attribution of a process to its installation. */
export function keptManagerRuntime({ pid, argv, installedRoot, attribute }) {
  const launcher = realpathSync(argv.slice(1).find(arg => !arg.startsWith('-')));
  const logicalEntry = attribute(pid, argv);
  assert.equal(logicalEntry, join(installedRoot, 'dist/cotal.js'), 'the product does not attribute this Manager to the installation under test');
  const stated = identityStatement.exec(readFileSync(launcher, 'utf8'));
  assert(stated, 'the kept launcher does not state its execution identity');
  const identity = JSON.parse(stated[1]);
  assert.equal(identity.logicalEntry, logicalEntry);
  const kept = dirname(launcher), loadedRoot = dirname(dirname(identity.loadedEntry));
  assert.equal(identity.loadedEntry, join(loadedRoot, 'dist/cotal.js'));
  assert.equal(loadedRoot, join(kept, 'runtime'), 'the loaded package is not the copy beside the launcher');
  const node = join(kept, 'cotal-node');
  assert.equal(argv[0], node, 'the Manager is not running the Node it kept');
  return { launcher, logicalEntry, loadedRoot, node, nodeSha256: createHash('sha256').update(readFileSync(node)).digest('hex') };
}
