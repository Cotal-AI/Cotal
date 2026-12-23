import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// Connector copies live in the shared config folder, but the update closure belongs to one Cotal home. A process of
// another home must not prune the copy a Manager has just selected and is about to hold, and a first read before any
// retained set exists must not create one.
const module = pathToFileURL(join(import.meta.dirname, "../src/connector-retention.ts")).href;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("SKIP connector copy homes: retention runs on Linux and macOS");
  emitSentinel({ passed: 0, failed: 0 });
  process.exit(0);
}
const setup = (root: string) => `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {spawnSync} from 'node:child_process';
import {dirname,join,relative,sep} from 'node:path';
const root=${JSON.stringify(root)};
const entry=join(root,'node_modules/cotal-ai/dist/cotal.js');
fs.mkdirSync(dirname(entry),{recursive:true,mode:0o700});fs.writeFileSync(entry,'');
fs.writeFileSync(join(root,'node_modules/cotal-ai/package.json'),'{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
process.env.XDG_CONFIG_HOME=join(root,'config');process.env.COTAL_HOME=join(root,'manager-home');
fs.mkdirSync(process.env.XDG_CONFIG_HOME,{mode:0o700});
Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:entry,loadedEntry:entry})});
const w=await import(${JSON.stringify(module)});
`;
const cells: Record<string, (root: string) => string> = {
  // A first start before any retained set: it gets the fresh installation's answer and creates nothing.
  "first pin": root => `${setup(root)}
let pinned;
assert.doesNotThrow(()=>{pinned=w.pinConnectorConfig();},'a first read with no retained set does not throw');
assert.match(pinned,/[\\\\/]installs[\\\\/][a-f0-9]{64}[\\\\/]sets[\\\\/]1\\.0\\.0[\\\\/]cotal$/,'it names the future retained copy, as before');
assert.equal(fs.existsSync(join(process.env.XDG_CONFIG_HOME,'cotal','installs')),false,'a first read creates no retained set');
console.log('PASS');`,
  // Another home writes the set while this process is between reading the selection and writing its holder.
  "two homes": root => `${setup(root)}
import {spawn} from 'node:child_process';
const original=w.retainConnectorConfig();
const open=fs.openSync;
let other;
fs.openSync=(path,flags,...args)=>{
  if(!other&&flags==='wx'&&typeof path==='string'&&dirname(path)===join(dirname(original),'holders')){
    const childEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('COTAL_UPDATE_CLOSURE_')));
    childEnv.COTAL_HOME=join(root,'repair-home');
    // The other home runs a whole connector write (copy, publish, cleanup) concurrently, as a second process does.
    other=spawn(process.execPath,['--import','tsx','--input-type=module','-e',\`
      const entry=\${JSON.stringify(entry)};
      Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:entry,loadedEntry:entry})});
      const w=await import(\${JSON.stringify(${JSON.stringify(module)})});
      await w.withConnectorWrite(async()=>{});
    \`],{env:childEnv,stdio:['ignore','ignore','pipe']});
    other.stderrText='';other.stderr.on('data',d=>{other.stderrText+=d;});
    // Give it time to reach its cleanup while this process has not written its holder yet.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4000);
    assert.ok(fs.existsSync(original),'the copy being pinned is still on disk while the other home writes');
  }
  return open(path,flags,...args);
};
syncBuiltinESMExports();
let pinned;
try{pinned=w.pinConnectorConfig();}finally{fs.openSync=open;syncBuiltinESMExports();}
assert.ok(other,'the other home wrote while this process was pinning');
const code=await new Promise(done=>other.once('exit',done));
assert.equal(code,0,other.stderrText);
assert.equal(pinned,original);
assert.notEqual(JSON.parse(fs.readFileSync(join(dirname(original),'selection.json'),'utf8')).root,original,'the other home published a new copy');
assert.ok(fs.existsSync(original),'a Manager pin refers to a copy still on disk');
const holderDir=join(dirname(original),'holders');
const holders=fs.readdirSync(holderDir).filter(name=>name.endsWith('.json')).map(name=>JSON.parse(fs.readFileSync(join(holderDir,name),'utf8')));
assert.ok(holders.some(holder=>holder.root===original&&holder.custody?.pid===process.pid),'this process holds the copy it pinned: '+JSON.stringify(holders));
console.log('PASS');`,
};
let passed = 0;
for (const [name, script] of Object.entries(cells)) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "copy-homes-")));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script(root)], { env, encoding: "utf8", timeout: 90_000 });
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    console.log(`PASS ${name}`);
    passed++;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
emitSentinel({ passed, failed: 0 });
