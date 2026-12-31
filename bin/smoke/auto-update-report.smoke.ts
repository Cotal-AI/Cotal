import "@cotal-ai/smoke-kit";
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { serveDaemon } from "../daemon/server.js";
import { daemonPaths } from "../daemon/endpoint.js";
const root=mkdtempSync(join(tmpdir(),"autoupd-report-"));const home=join(root,"home"),runtime=join(root,"run");mkdirSync(home);mkdirSync(runtime,{mode:0o700});mkdirSync(join(root,".cotal"));
const env:NodeJS.ProcessEnv={...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),HOME:home,COTAL_HOME:home,XDG_CONFIG_HOME:join(root,"config"),XDG_RUNTIME_DIR:runtime,npm_config_prefix:join(root,"prefix"),npm_config_cache:join(root,"cache"),COTAL_SKIP_CONNECTOR_SEED:"1",COTAL_NO_UPDATE_CHECK:"1"};
const paths=daemonPaths(env,home);
const update={current:"1.0.0",latest:"2.0.0",lastCheck:new Date().toISOString(),lastResult:"config folder protection: <config path> is writable by every local account",nextAttempt:new Date(Date.now()+60000).toISOString(),automatic:true,failures:1};
const daemon=await serveDaemon({paths,version:"1.0.0",sessionDir:home,updateStatus:()=>update});
async function cli(args:string[]){const child=spawn(process.execPath,[fileURLToPath(new URL("../dist/cotal.js",import.meta.url)),"daemon","status",...args],{cwd:root,env,stdio:["ignore","pipe","pipe"]});let out="",err="";child.stdout.on("data",c=>out+=c);child.stderr.on("data",c=>err+=c);const code=await new Promise(r=>child.once("exit",r));assert.equal(code,0,err+out);return out;}
try{
  const json=JSON.parse(await cli(["--json"]));assert.deepEqual(json.result.update,{...update,restartEvidence:{prepared:false,managers:[]}});
  const human=await cli(["--plain"]);for(const text of ["Updates","Latest seen","2.0.0","<config path> is writable by every local account","Automatic updates"])assert.ok(human.includes(text),human);
 assert.match(human,/Automatic updates\W+on\b/);
 const next = Date.now() + 60 * 60 * 1000 + 0.125, attempt = join(home, "update-attempt.json");
 const cases = [
   ["2.0.0", "the running Manager check stopped the update (DEPENDENCY_UNAVAILABLE); see update-attempt.log", "Cotal couldn't confirm that your agents would keep running"],
   ["2.0.0", "waiting for registry access", "couldn't reach the npm registry"],
   ["2.0.0", "waiting for agents to stop", "waits until your running agents have stopped"],
   ["1.0.0", "waiting for npm availability", "npm was not available"],
   ["1.0.0", "waiting for npm offline mode to be disabled", "npm is in offline mode"],
   ["1.0.0", "waiting for registry availability", "couldn't reach the npm registry"],
   ["1.0.0", "waiting for agents to stop", undefined],
   ["2.0.0", "staged pre-install check refused: PRIVATE", "the new installation failed its pre-install check"],
   ["2.0.0", "update snapshot refused: PRIVATE", "Cotal could not save its recovery snapshot"],
   ["2.0.0", "Automatic update timed out; retrying automatically", "stopped: it took too long"],
   ["2.0.0", "Automatic update timed out; updater stopped", "stopped: it took too long"],
   ["1.9.0", "waiting for agents to stop", undefined],
   ["2.0.0", "updated to 2.0.0", undefined],
 ] as const;
 for (const [version, result, sentence] of cases) {
   writeFileSync(attempt, JSON.stringify({ version, result, next, failures: 0 }), { mode: 0o600 });
   const rendered = JSON.parse(await cli(["--json"])).result;
   assert.deepEqual(rendered.update, { ...update, restartEvidence: { prepared: false, managers: [] } });
   const typed = rendered.automaticUpdate;
   const line = await cli(["--plain"]);
   if (sentence) {
     // A wait that came before the updater knew the new version names none.
     assert.equal(typed.version, version === "2.0.0" ? "2.0.0" : undefined);
     assert.ok(line.includes(version === "2.0.0" ? "The automatic update to 2.0.0" : "The last automatic update"), line);
     if (version !== "2.0.0") assert.doesNotMatch(line, /The automatic update to /);
     assert.equal(typed.nextAttempt, new Date(next).toISOString());
     assert.ok(line.includes(sentence), line);
     assert.doesNotMatch(line, /PRIVATE/);
   } else {
     assert.equal(typed, undefined);
     assert.doesNotMatch(line, /The automatic update to |The last automatic update/);
   }
 }
 writeFileSync(attempt, JSON.stringify({ version: "2.0.0", result: "Automatic updater ended before completing", next, failures: 1,
   checkRefusal: "the running Manager check stopped the update (DEPENDENCY_UNAVAILABLE); see update-attempt.log" }), { mode: 0o600 });
 assert.deepEqual(JSON.parse(await cli(["--json"])).result.automaticUpdate, {
   version: "2.0.0", state: "check", check: "the running Manager check", code: "DEPENDENCY_UNAVAILABLE", nextAttempt: new Date(next).toISOString(),
 });
 writeFileSync(attempt, JSON.stringify({ version: "2.0.0", result: update.lastResult, next, failures: 0,
   checkRefusal: "config folder protection stopped the update (PERMISSION_DENIED); see update-attempt.log" }), { mode: 0o600 });
 const detailed = await cli(["--plain"]);
 assert.match(detailed, /is writable by every local account/);
 assert.match(detailed, /the configuration folder could not be verified as private/);
 if (process.platform !== "win32") {
   chmodSync(attempt, 0o644);
   try { assert.deepEqual(JSON.parse(await cli(["--json"])).result.automaticUpdate, { state: "unreadable" }); }
   finally { chmodSync(attempt, 0o600); }
 }
 writeFileSync(attempt, "unreadable PRIVATE", { mode: 0o600 });
 assert.deepEqual(JSON.parse(await cli(["--json"])).result.automaticUpdate, { state: "unreadable" });
 const unreadable = await cli(["--plain"]);
 assert.doesNotMatch(unreadable, /PRIVATE/);
 assert.match(unreadable, /The automatic update attempt record could not be read\./);
 for (const row of ["Last result", "Failures", "Next attempt"]) assert.ok(!unreadable.includes(row), `${row} repeats a record that is not trusted`);
 writeFileSync(attempt, JSON.stringify({ version: "2.0.0", result: "Automatic updater ended before completing", next, failures: 1 }), { mode: 0o600 });
 const unexplained = await cli(["--plain"]);
 assert.match(unexplained, /The automatic update to 2\.0\.0 didn't finish\. To update now, run/);
 for (const row of ["Last result", "Failures", "Next attempt"]) assert.ok(unexplained.includes(row), row);
 // `cotal status` says the same from the records alone.
 writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: true, notify: false }), { mode: 0o600 });
 writeFileSync(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: "99.0.0", attemptedAt: Date.now(), checkedAt: Date.now(), firstSeenAt: Date.now() }), { mode: 0o600 });
 const status = async (result: string, failures: number) => {
   writeFileSync(attempt, JSON.stringify({ version: "99.0.0", result, next, failures }), { mode: 0o600 });
   const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/cotal.js", import.meta.url)), "status", "--plain"], { cwd: root, env: { ...env, COTAL_NO_UPDATE_CHECK: undefined }, stdio: ["ignore", "pipe", "pipe"] });
   let said = "";
   child.stdout.on("data", chunk => said += chunk); child.stderr.on("data", chunk => said += chunk);
   await new Promise(done => child.once("close", done));
   return said.replace(/\s+/g, " ");
 };
 assert.match(await status("Automatic update timed out; retrying automatically", 1), /The automatic update to 99\.0\.0 stopped: it took too long\. It tries again at \S+, if the background service is running\./);
 assert.match(await status("waiting for agents to stop", 0), /The automatic update to 99\.0\.0 waits until your running agents have stopped\./);
 const done = await status("updated to 99.0.0", 0);
 assert.match(done, /This machine/);
 assert.doesNotMatch(done, /The automatic update to /);
 Object.assign(update,{automatic:false});assert.match(await cli(["--plain"]),/Automatic updates\W+off\b/);
 assert.equal(JSON.parse(await cli(["--json"])).result.automaticUpdate, undefined);
 Object.assign(update,{channel:"desktop"});assert.match(await cli(["--plain"]),/Automatic updates\W+set in Cotal Desktop/);
 emitSentinel({ passed: counted.cells(), failed: 0 });
}finally{await daemon.close();rmSync(root,{recursive:true,force:true});}
