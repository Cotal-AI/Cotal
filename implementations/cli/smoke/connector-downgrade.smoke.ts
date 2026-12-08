import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// No npm downloads or live brokers: the fixture's authority records deliberate removal of every
// built-in. A verified reconcile must preserve those removals, while committing the actual generation.
const version = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")).version;
const newer = "99.0.0";
const workspace = pathToFileURL(join(import.meta.dirname, "../../../packages/workspace/src/index.ts")).href;
const reconcile = pathToFileURL(join(import.meta.dirname, "../src/seed/reconcile.ts")).href;
const root = mkdtempSync(join(tmpdir(), "connector-downgrade-"));
let passed = 0;
const fixture = (name: string) => {
  const dir = join(root, name);
  for (const sub of ["home", "config", "cotal", "tmp"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  const installed = join(dir, "prefix/lib/node_modules/cotal-ai"), checkout = join(dir, "checkout/bin"), other = join(dir, "other/lib/node_modules/cotal-ai");
  for (const path of [installed, checkout, other]) {
    mkdirSync(join(path, "dist"), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "package.json"), JSON.stringify({ name: "cotal-ai", version, bin: { cotal: "./dist/cotal.js" } }));
    writeFileSync(join(path, "dist/cotal.js"), "// installed fixture\n");
  }
  mkdirSync(join(dir, "checkout/implementations"), { mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:COTAL_|XDG_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  Object.assign(env, { HOME: join(dir, "home"), COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: join(dir, "tmp"), DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1" });
  return { dir, installed, checkout, other, env };
};

const refusal = /is at generation 99\.0\.0, .* does not move it back to an older one/;
const shared = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const {retainConnectorConfig,connectorConfigDir,SEEDED_EXTENSIONS,claimUpdateClosureAccess,updateClosureOwner,updateClosureChildEnv,writeUpdateRecovery,clearUpdateRecovery}=await import(${JSON.stringify(workspace)});
const current=${JSON.stringify(version)}, newer=${JSON.stringify(newer)};
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600});
function seed(root, generation, fail=false){
  for(const folder of ['seed','extensions'])fs.mkdirSync(join(root,folder),{recursive:true,mode:0o700});
  write(join(root,'seed/stamp.json'),{generation,writtenBy:entry,writtenAt:new Date().toISOString()});
  write(join(root,'seed/witness.json'),{initialized:true,firstGeneration:generation});
  if(!fail){for(const f of ['authority.json','authority.bak.json'])write(join(root,'seed',f),{everSeeded:Object.keys(SEEDED_EXTENSIONS)});}
  write(join(root,'extensions/extensions.json'),{extensions:[]});
}
function snapshot(root){
  const rows=[];function walk(path,relative){const s=fs.lstatSync(path);rows.push([relative,s.mode,s.isFile()?createHash('sha256').update(fs.readFileSync(path)).digest('hex'):undefined]);if(s.isDirectory())for(const n of fs.readdirSync(path).sort())walk(join(path,n),join(relative,n));}walk(root,'.');return rows;
}
const identity=()=>Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:entry,loadedEntry:entry})});
const loaded=v=>Object.defineProperty(globalThis,Symbol.for('cotal.execution.loaded.version'),{value:v});
const meta=v=>write(join(dirname(dirname(entry)),'package.json'),{name:'cotal-ai',version:v,bin:{cotal:'./dist/cotal.js'}});
const run=async flags=>{process.argv[1]=entry;const {runSeed}=await import(${JSON.stringify(reconcile)});await runSeed(flags);};
`;

try {
  if (process.platform !== "linux") {
    console.log("connector downgrade recovery requires Linux; platform gate not exercised here");
  } else {
    for (const name of ["recover", "failed-copy", "checkout", "other-install", "stale-loaded", "update-snapshot", "force", "reset"] as const) {
      const f = fixture(name);
      const installedEntry = join(f.installed, "dist/cotal.js");
      const entry = name === "checkout" || name === "force" || name === "reset" ? join(f.checkout, "dist/cotal.js") : name === "other-install" ? join(f.other, "dist/cotal.js") : installedEntry;
      const setup = `const entry=${JSON.stringify(entry)};\n` + shared;
      let body: string;
      if (name === "update-snapshot") {
        body = `identity();meta(newer);const source=retainConnectorConfig();seed(source,newer);meta(current);
const snap=fs.mkdtempSync(join(source,'.update-snapshot-'));seed(snap,newer);
const sets=dirname(dirname(source)), before=snapshot(sets), release=claimUpdateClosureAccess();
try{writeUpdateRecovery({previous:newer,target:current,installed:newer,phase:'replacing',reason:'test update',owner:updateClosureOwner(),snapshot:snap});
const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',${JSON.stringify(setup + `identity();loaded(current);await assert.rejects(run({}),${refusal});`)}],{env:{...updateClosureChildEnv(process.env),COTAL_UPDATE_PARENT:String(process.pid)},encoding:'utf8'});
assert.equal(child.status,0,child.stdout+child.stderr);assert.deepEqual(snapshot(sets),before);clearUpdateRecovery();}finally{release();}`;
      } else if (name === "other-install") {
        const foreignKey = createHash("sha256").update(installedEntry).digest("hex");
        body = `identity();loaded(current);
const foreignSet=join(process.env.XDG_CONFIG_HOME,'cotal/installs',${JSON.stringify(foreignKey)},'sets',newer);
const foreignRoot=join(foreignSet,'cotal');seed(foreignRoot,newer);
const foreign={v:1,entry:${JSON.stringify(installedEntry)},version:newer,root:foreignRoot};write(join(foreignSet,'selection.json'),foreign);write(join(dirname(foreignSet),'current.json'),foreign);
const shared=join(process.env.XDG_CONFIG_HOME,'cotal');seed(shared,newer);
const before=snapshot(process.env.XDG_CONFIG_HOME);
await assert.rejects(run({}),${refusal});assert.deepEqual(snapshot(process.env.XDG_CONFIG_HOME),before);`;
      } else if (name === "checkout" || name === "force" || name === "reset") {
        body = `identity();loaded(current);const own=connectorConfigDir();seed(own,newer);const before=snapshot(process.env.XDG_CONFIG_HOME);
await assert.rejects(run(${JSON.stringify(name === "force" ? { force: true } : name === "reset" ? { reset: true } : {})}),${refusal});assert.deepEqual(snapshot(process.env.XDG_CONFIG_HOME),before);`;
      } else {
        body = `identity();meta(newer);const source=retainConnectorConfig();seed(source,newer,${name === "failed-copy"});meta(current);loaded(${name === "stale-loaded" ? "newer" : "current"});
const sets=dirname(dirname(source)), lineage=join(sets,'current.json'), selection=join(dirname(source),'selection.json');
const sourceBefore=snapshot(source), lineageBefore=fs.readFileSync(lineage), selectionBefore=fs.readFileSync(selection);
${name === "recover" ? `await run({});const selected=connectorConfigDir();assert.notEqual(selected,source);assert.equal(JSON.parse(fs.readFileSync(join(selected,'seed/stamp.json'),'utf8')).generation,current);assert.equal(JSON.parse(fs.readFileSync(lineage,'utf8')).version,current);assert.deepEqual(snapshot(source),sourceBefore);assert.deepEqual(fs.readFileSync(selection),selectionBefore);` : `await assert.rejects(run({}),${name === "stale-loaded" ? refusal : "/authority is missing or corrupt/"});assert.deepEqual(fs.readFileSync(lineage),lineageBefore);assert.deepEqual(fs.readFileSync(selection),selectionBefore);assert.deepEqual(snapshot(source),sourceBefore);const destination=join(sets,current);assert(!fs.existsSync(destination)||!fs.readdirSync(destination).some(n=>/^cotal(?:-|$)/.test(n)),'no unpublished working copy survives');`}`;
      }
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", setup + body], { env: f.env, encoding: "utf8", timeout: 60_000 });
      assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
      if (name === "recover") assert(result.stderr.includes(`Reconciled connectors from ${newer} to installed release ${version} in a separate connector set.`), result.stderr);
      console.log(`✓ connector downgrade: ${name}`);
      passed++;
    }
  }
  emitSentinel({ passed, failed: 0 });
} finally { rmSync(root, { recursive: true, force: true }); }
