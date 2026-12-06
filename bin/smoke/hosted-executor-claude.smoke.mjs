import assert from 'node:assert/strict';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deserialize, serialize} from 'node:v8';
import {executorChannel} from '../../implementations/manager/src/executor-channel.ts';
import {executorConnectorClient, executorConnectors} from '../../implementations/manager/src/executor-connectors.ts';

const root = mkdtempSync(join(tmpdir(), 'hosted-executor-claude-'));
try {
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.COTAL_HOME = join(root, 'state');
  const prefix = join(process.env.XDG_CONFIG_HOME, 'cotal', 'extensions');
  const source = new URL('../../extensions/connector-claude-code/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('package.json', source), 'utf8'));
  const {name, version} = manifest;
  const installed = join(prefix, 'node_modules', name);
  mkdirSync(installed, {recursive: true, mode: 0o700});
  cpSync(new URL('dist/', source), join(installed, 'dist'), {recursive: true});
  writeFileSync(join(installed, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(prefix, 'extensions.json'), JSON.stringify({extensions: [{
    pkg: name, version, spec: `${name}@${version}`,
    source: 'seeded', provides: [{kind: 'connector', name: 'claude'}], commands: [],
  }]}));

  const invoke = executorConnectors(version);
  const unexpected = () => assert.fail('Unexpected reverse call or event');
  const transport = (receive) => (frame, done) => {
    const copy = deserialize(serialize(frame));
    queueMicrotask(() => { receive(copy); done(null); });
  };
  const front = executorChannel(transport(frame => worker.receive(frame, invoke, unexpected)), unexpected);
  const worker = executorChannel(transport(frame => front.receive(frame, unexpected, unexpected)), error => {
    front.close(error);
  });
  const claude = await executorConnectorClient(front.call).resolveConnector('claude');
  assert.equal(claude.name, 'claude');
  assert(claude.resumeTranscript, 'Claude must keep carried transcript support');
  console.log('The stock Claude connector resolved through executor IPC with carried transcript support');
} finally {
  rmSync(root, {recursive: true, force: true});
}
