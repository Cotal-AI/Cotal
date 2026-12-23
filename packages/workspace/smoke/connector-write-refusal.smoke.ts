import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// A connector write records a holder for the copy this process works on. When that record can't be written, the
// write is refused, and the refusal must not leave the process holding the set's write lock: a host that stays
// alive would make every later write on this computer wait for it to exit.
const module = pathToFileURL(join(import.meta.dirname, "../src/connector-retention.ts")).href;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("SKIP connector write refusal: retention runs on Linux and macOS");
  emitSentinel({ passed: 0, failed: 0 });
  process.exit(0);
}
const identity = `Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:entry,loadedEntry:entry})});`;
const setup = (root: string) => `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {spawnSync} from 'node:child_process';
import {dirname,join} from 'node:path';
const root=${JSON.stringify(root)};
const entry=join(root,'node_modules/cotal-ai/dist/cotal.js');
fs.mkdirSync(dirname(entry),{recursive:true,mode:0o700});fs.writeFileSync(entry,'');
fs.writeFileSync(join(root,'node_modules/cotal-ai/package.json'),'{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
process.env.XDG_CONFIG_HOME=join(root,'config');process.env.COTAL_HOME=join(root,'home');
fs.mkdirSync(process.env.XDG_CONFIG_HOME,{mode:0o700});
${identity}
const w=await import(${JSON.stringify(module)});
const original=w.retainConnectorConfig();
const set=dirname(original), holders=join(set,'holders');
const selected=()=>JSON.parse(fs.readFileSync(join(set,'selection.json'),'utf8')).root;
const copies=()=>fs.readdirSync(set).filter(name=>/^cotal(-[a-f0-9]{16})?$/.test(name)).sort().join();
const before={selected:selected(),copies:copies()};
// Every holder write stops part way and leaves what it wrote, as on a full disk.
const open=fs.openSync, write=fs.writeFileSync;
const refuseHolders=on=>{
  const opened=new Set();
  fs.openSync=on?(path,flags,...args)=>{
    const fd=open(path,flags,...args);
    if(typeof path==='string'&&dirname(path)===holders&&flags==='wx')opened.add(fd);
    return fd;
  }:open;
  fs.writeFileSync=on?(path,...args)=>{
    if(opened.delete(path)) {
      write(path,'{');
      throw Object.assign(new Error('EACCES: holder storage refused the write'),{code:'EACCES'});
    }
    if(typeof path==='string'&&dirname(path)===holders) {
      write(path,'{',...args.slice(1));
      throw Object.assign(new Error('EACCES: holder storage refused the write'),{code:'EACCES'});
    }
    return write(path,...args);
  }:write;
  syncBuiltinESMExports();
};
// Another process writes while this one stays alive. It waits five minutes on a held lock, so a held lock times out here.
const otherWrite=()=>spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',\`
  const entry=\${JSON.stringify(entry)};
  ${identity}
  const w=await import(\${JSON.stringify(${JSON.stringify(module)})});
  await w.withConnectorWrite(async()=>{});
\`],{env:process.env,encoding:'utf8',timeout:30_000});
`;
const cells: Record<string, (root: string) => string> = {
  "refused seat reservation": root => `${setup(root)}
refuseHolders(true);
try { await assert.rejects(w.retainConnectorSeat('manager','seat',true),{code:'EACCES'}); }
finally { refuseHolders(false); }
assert.deepEqual(fs.readdirSync(holders),[],'a refused reservation leaves no holder');
const holder=await w.retainConnectorSeat('manager','seat',true);
assert.equal(holder.active,true);
holder.ended();
assert.deepEqual(fs.readdirSync(holders),[],'a successful retry releases its holder');
console.log('PASS');`,
  // The holder can't be recorded when the write starts.
  "refused start": root => `${setup(root)}
refuseHolders(true);
try{assert.throws(()=>w.beginConnectorWrite(),{code:'EACCES'},'a write whose holder cannot be recorded is refused');}
finally{refuseHolders(false);}
assert.deepEqual(fs.readdirSync(holders),[],'the failed first write leaves no process holder');
assert.equal(selected(),before.selected,'the selection did not move');
assert.ok(fs.existsSync(original),'the selected copy is still on disk');
assert.equal(copies(),before.copies,'no unpublished copy is left');
assert.equal(process.env.COTAL_CONNECTOR_WRITE,undefined,'this process is not left writing');
const other=otherWrite();
assert.equal(other.status,0,'another process writes while this one is alive: '+(other.error?.code??'')+other.stderr);
const published=selected();
assert.notEqual(published,before.selected,'the other process published a new copy');
let own;
await w.withConnectorWrite(async()=>{own=process.env.COTAL_CONNECTOR_WRITE;});
assert.ok(own&&own!==published,'this process writes on a working copy of its own afterwards');
assert.equal(selected(),own,'and publishes it');
console.log('PASS');`,
  // The write started, then failed, and the holder can't be moved back while it is abandoned.
  "refused abandon": root => `${setup(root)}
let working;
await assert.rejects(w.withConnectorWrite(async()=>{working=process.env.COTAL_CONNECTOR_WRITE;refuseHolders(true);throw new Error('the write failed');}),{code:'EACCES'},'the holder refusal is reported');
refuseHolders(false);
assert.equal(fs.readdirSync(holders).length,1,'only the holder of the working copy is left');
assert.equal(selected(),before.selected,'the selection did not move');
assert.ok(fs.existsSync(original),'the selected copy is still on disk');
assert.ok(fs.existsSync(working),'the copy this process still holds is kept');
assert.equal(process.env.COTAL_CONNECTOR_WRITE,undefined,'this process is not left writing');
const other=otherWrite();
assert.equal(other.status,0,'another process writes while this one is alive: '+(other.error?.code??'')+other.stderr);
assert.notEqual(selected(),before.selected,'the other process published a new copy');
assert.ok(fs.existsSync(working),'the held copy survives the other write');
console.log('PASS');`,
};
let passed = 0;
for (const [name, cell] of Object.entries(cells)) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "copy-refusal-")));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", cell(root)], { env, encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    console.log(`PASS ${name}`);
    passed++;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
emitSentinel({ passed, failed: 0 });
