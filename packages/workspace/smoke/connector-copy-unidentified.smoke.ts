import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// A selection record that can't be read is set aside, and a new copy is selected beside the one it named. That
// earlier copy is no longer named by anything readable. The cleanup of earlier copies must leave it: it may hold
// the only copy of the connectors the damaged record pointed at. Copies that writes replace are still freed.
const module = pathToFileURL(join(import.meta.dirname, "../src/connector-retention.ts")).href;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("SKIP unidentified connector copy: retention runs on Linux and macOS");
  emitSentinel({ passed: 0, failed: 0 });
  process.exit(0);
}
const setup = (root: string) => `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {dirname,join} from 'node:path';
const root=${JSON.stringify(root)};
const entry=join(root,'node_modules/cotal-ai/dist/cotal.js');
fs.mkdirSync(dirname(entry),{recursive:true,mode:0o700});fs.writeFileSync(entry,'');
fs.writeFileSync(join(root,'node_modules/cotal-ai/package.json'),'{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
process.env.XDG_CONFIG_HOME=join(root,'config');process.env.COTAL_HOME=join(root,'home');
fs.mkdirSync(process.env.XDG_CONFIG_HOME,{mode:0o700});
Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:entry,loadedEntry:entry})});
const w=await import(${JSON.stringify(module)});
const original=w.retainConnectorConfig();
const set=dirname(original), sets=dirname(set);
const selected=()=>JSON.parse(fs.readFileSync(join(set,'selection.json'),'utf8')).root;
const copies=()=>fs.readdirSync(set).filter(name=>/^cotal(-[a-f0-9]{16})?$/.test(name)).length;
fs.mkdirSync(join(original,'seed'),{recursive:true,mode:0o700});
fs.writeFileSync(join(original,'seed','kept.json'),'{"only":"copy"}');
`;
const cells: Record<string, (root: string) => string> = {
  // The lineage record is damaged and the set has no record of its own: nothing readable names the copy.
  "set-aside record": root => `${setup(root)}
fs.rmSync(join(set,'selection.json'));
fs.writeFileSync(join(sets,'current.json'),'{"v":2,"futureSelection":true}\\n',{mode:0o600});
const aside=w.repairConnectorSelection();
assert.equal(aside.length,1,'the unreadable record is set aside');
assert.ok(aside[0].startsWith(join(sets,'current.json.corrupt.')),aside[0]);
assert.notEqual(selected(),original,'the copy the damaged record named is not selected');
await w.withConnectorWrite(async()=>{});
await w.withConnectorWrite(async()=>{});
assert.ok(fs.existsSync(original),'the copy no readable record names is kept');
assert.equal(fs.readFileSync(join(original,'seed','kept.json'),'utf8'),'{"only":"copy"}','with its contents');
console.log('PASS');`,
  // After a record was set aside, later writes still free the copies they replace: nothing piles up.
  "later writes": root => `${setup(root)}
fs.rmSync(join(set,'selection.json'));
fs.writeFileSync(join(sets,'current.json'),'{"v":2,"futureSelection":true}\\n',{mode:0o600});
w.repairConnectorSelection();
for(let i=0;i<4;i++)await w.withConnectorWrite(async()=>{});
assert.ok(fs.existsSync(original),'the copy no readable record names is kept');
assert.equal(copies(),2,'beside it there is only the selected copy');
console.log('PASS');`,
  // Control: with every record readable, a write frees the copy it replaced.
  "readable records": root => `${setup(root)}
await w.withConnectorWrite(async()=>{});
assert.notEqual(selected(),original,'the write published a new copy');
await w.withConnectorWrite(async()=>{});
assert.equal(copies(),1,'earlier copies are freed once nothing holds them');
assert.ok(!fs.existsSync(original),'including the first one');
console.log('PASS');`,
};
let passed = 0;
for (const [name, cell] of Object.entries(cells)) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "copy-unidentified-")));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", cell(root)], { env, encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /PASS/, name);
    console.log(`PASS ${name}`);
    passed++;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
emitSentinel({ passed, failed: 0 });
