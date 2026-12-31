import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// A connector write clones the selected copy and rebases the seeded specs that name it. The clone must keep every
// byte the inventory loader calls corrupt, so the seed's repair quarantines them unchanged, and must rewrite only
// specs that are strict descendants of the source copy, under either spelling of the config folder.
const module = pathToFileURL(join(import.meta.dirname, "../src/connector-retention.ts")).href;
const extensions = pathToFileURL(join(import.meta.dirname, "../src/extensions.ts")).href;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("SKIP connector copy rebase: retention runs on Linux and macOS");
  emitSentinel({ passed: 0, failed: 0 });
  process.exit(0);
}
let passed = 0;
const scenarios = ["invalid-utf8", "invalid-entry", "null", "aliased", "escaping", "linked", "manifest-link", "plain"] as const;
for (const scenario of scenarios) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "copy-rebase-")));
  try {
    const script = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {dirname,join} from 'node:path';
const root=${JSON.stringify(root)}, scenario=${JSON.stringify(scenario)};
const entry=join(root,'node_modules/cotal-ai/dist/cotal.js');
fs.mkdirSync(dirname(entry),{recursive:true,mode:0o700});fs.writeFileSync(entry,'');
fs.writeFileSync(join(root,'node_modules/cotal-ai/package.json'),'{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
const physical=join(root,'physical-config');fs.mkdirSync(physical,{mode:0o700});
const alias=join(root,'config');fs.symlinkSync(physical,alias);
process.env.XDG_CONFIG_HOME=alias;process.env.COTAL_HOME=join(root,'home');
Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:entry,loadedEntry:entry})});
const w=await import(${JSON.stringify(module)});
const from=w.retainConnectorConfig();
const store=join(from,'seed/store/1.0.0/claude');fs.mkdirSync(store,{recursive:true});
const ext=join(from,'extensions');fs.mkdirSync(ext,{recursive:true});
const outside=join(root,'outside-ext');fs.mkdirSync(outside);
fs.symlinkSync(outside,join(from,'linked'));
const seeded={pkg:'@cotal-ai/connector-claude-code',version:'1.0.0',source:'seeded',spec:store,commands:[]};
const physicalFrom=from.replace(alias,physical);
const manifests={
  'invalid-utf8':Buffer.from(JSON.stringify({extensions:[seeded,{pkg:'damaged-\\xff',version:'1.0.0',commands:[]}]}),'latin1'),
  'invalid-entry':Buffer.from(JSON.stringify({extensions:[seeded,{pkg:'example-extension',commands:[]}]})),
  'null':Buffer.from('null'),
  'aliased':Buffer.from(JSON.stringify({extensions:[{...seeded,spec:join(physicalFrom,'seed/store/1.0.0/claude')}]})),
  'escaping':Buffer.from(JSON.stringify({extensions:[{...seeded,spec:from+'/../../outside-ext'},{pkg:'sibling',version:'1.0.0',commands:[],spec:from+'-sibling/x'}]})),
  'linked':Buffer.from(JSON.stringify({extensions:[{pkg:'local',version:'1.0.0',commands:[],spec:join(from,'linked')}]})),
  'plain':Buffer.from(JSON.stringify({extensions:[seeded,{pkg:'local',version:'1.0.0',commands:[],spec:outside}]})),
};
const bytes=manifests[scenario==='manifest-link'?'plain':scenario];
if(scenario==='manifest-link'){
  const target=join(root,'manifest-target.json');fs.writeFileSync(target,bytes);
  fs.symlinkSync(target,join(ext,'extensions.json'));
} else fs.writeFileSync(join(ext,'extensions.json'),bytes);
assert.equal(w.beginConnectorWrite(),true,'the write opens on a working copy');
const to=process.env.COTAL_CONNECTOR_WRITE;
if(scenario==='manifest-link'){
  assert.ok(fs.lstatSync(join(to,'extensions/extensions.json')).isSymbolicLink(),'manifest-link: a linked inventory is not read through and is left as a link');
  assert.ok(fs.readFileSync(join(root,'manifest-target.json')).equals(bytes),'manifest-link: the link target is unchanged');
  w.abandonConnectorWrite();console.log('PASS');process.exit(0);
}
const copied=fs.readFileSync(join(to,'extensions/extensions.json'));
const {loadExtensionsManifest}=await import(${JSON.stringify(extensions)});
if(['invalid-utf8','invalid-entry','null'].includes(scenario)){
  assert.ok(copied.equals(bytes),scenario+': bytes the loader calls corrupt are copied unchanged');
  assert.throws(()=>loadExtensionsManifest(),/corrupt extensions manifest/,scenario+': the loader still finds them corrupt, for repair');
} else {
  const specs=JSON.parse(copied.toString('utf8')).extensions.map(e=>e.spec);
  if(scenario==='aliased'||scenario==='plain')assert.equal(specs[0],join(to,'seed/store/1.0.0/claude'),scenario+': a seeded spec in the source copy names the new copy');
  if(scenario==='plain')assert.equal(specs[1],outside,'plain: a spec outside the copy is unchanged');
  if(scenario==='escaping')assert.deepEqual(specs,[from+'/../../outside-ext',from+'-sibling/x'],'escaping: a .. escape and a sibling with the same text prefix are unchanged');
  if(scenario==='linked')assert.equal(specs[0],join(from,'linked'),'linked: a spec through a link inside the copy is unchanged');
}
w.abandonConnectorWrite();
console.log('PASS');
`;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${scenario}: ${result.stdout}${result.stderr}`);
    console.log(`PASS ${scenario}`);
    passed++;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
emitSentinel({ passed, failed: 0 });
