/** Real endpoint connector and public spawn path shared by desktop upgrade acceptance suites. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { smokeTelemetryEnv, smokeTelemetryOff } from '@cotal-ai/smoke-kit';

const readText = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

// `harness` names the connector. A Manager keeps the first connector it loaded under a name, so a second fixture seat
// with another launch command on the same running Manager needs its own name.
export async function installFixtureSeat({ root, runtime, node, env: callerEnv, cwd, space, managerInstanceId, echo = false, seatBearerUrl, harness = 'fixture-seat', bareNode = false }) {
  const env = smokeTelemetryEnv(callerEnv);
  const cli = join(runtime, 'dist', 'cotal.js');
  const connector = join(root, 'fixture-seat-connector');
  const ready = join(root, 'fixture-seat-ready.json');
  const release = join(root, 'fixture-seat-release');
  const nodeCheck = join(root, 'fixture-seat-check-node');
  const nodeResult = join(root, 'fixture-seat-node-result');
  const launchOutput = join(root, 'fixture-seat-output.log');
  const transport = join(root, 'fixture-seat-transport.log');
  const seatEnvironmentNames = join(root, 'fixture-seat-environment-names.txt');
  const managerEnvironmentNames = join(root, 'fixture-manager-environment-names.json');
  const launchCommand = process.platform === 'win32' ? join(connector, 'seat.cmd') : node;
  const launchArgs = process.platform === 'win32' ? [] : [join(connector, 'seat.mjs')];
  mkdirSync(connector, { recursive: true });
  const core = pathToFileURL(join(runtime, 'node_modules', '@cotal-ai', 'core', 'dist', 'index.js')).href;
  const connectorCore = pathToFileURL(join(runtime, 'node_modules', '@cotal-ai', 'connector-core', 'dist', 'index.js')).href;
  writeFileSync(join(connector, 'package.json'), JSON.stringify({ name: `cotal-${harness}`, version: '1.0.0', type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '>=0.1.0' } }));
  writeFileSync(join(connector, 'seat.mjs'), `import {CotalEndpoint,partsToText} from ${JSON.stringify(core)};import {appendFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';import {execFile} from 'node:child_process';import {setTimeout as delay} from 'node:timers/promises';
const readText=p=>readFileSync(p,'utf8').replace(/\\r\\n/g,'\\n');
const command=JSON.parse(process.env.COTAL_BEARER_CMD);const bearer=async()=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith('COTAL_')));
  let token=await new Promise((resolve,reject)=>execFile(command[0],command.slice(1),{env:{...env,...${JSON.stringify(smokeTelemetryOff)}},windowsHide:true},(error,out)=>error?reject(error):resolve(out.trim())));
  ${seatBearerUrl ? `const response=await fetch(${JSON.stringify(seatBearerUrl)},{method:'POST',headers:{authorization:'Bearer '+token}});if(!response.ok)throw new Error('Fixture bearer exchange: '+response.status);token=(await response.json()).token;` : ''}
  ${echo ? `const {iat,exp}=JSON.parse(Buffer.from(token.split('.')[1],'base64url'));appendFileSync(${JSON.stringify(transport)},JSON.stringify({at:Date.now(),bearerIssued:iat,bearerExpires:exp})+'\\n');` : ''}
  return token;
};
const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,bearer,sentinelCreds:readText(process.env.COTAL_SENTINEL_CREDS),lifecycleUid:process.env.COTAL_LIFECYCLE_UID,channels:[],consume:${echo},card:{owner:process.env.COTAL_OWNER,actor:process.env.COTAL_ACTOR,name:process.env.COTAL_NAME,kind:'agent'}});ep.on('error',()=>{});
${echo ? `ep.on('transport',state=>{appendFileSync(${JSON.stringify(transport)},JSON.stringify({at:Date.now(),...state})+'\\n');});
ep.on('error',error=>{appendFileSync(${JSON.stringify(transport)},JSON.stringify({at:Date.now(),error:error.message})+'\\n');});
ep.on('message',(message,delivery)=>{const text=partsToText(message.parts);if(!text.startsWith('hosted-update:')){delivery.ack();return;}void ep.unicast(message.from.id,process.pid+':'+text,{replyTo:message.id}).then(()=>delivery.ack());});` : ''}
await ep.start();writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid,${bareNode ? 'execPath:process.execPath,' : ''}name:process.env.COTAL_NAME,version:JSON.parse(readText(${JSON.stringify(join(runtime, 'package.json'))})).version,startedAt:new Date().toISOString()}));
while(!existsSync(${JSON.stringify(release)})){
  ${bareNode ? `if(existsSync(${JSON.stringify(nodeCheck)})&&!existsSync(${JSON.stringify(nodeResult)})){
    await new Promise(resolve=>execFile('node.exe',['-p','process.execPath'],{windowsHide:true},(error,out)=>{writeFileSync(${JSON.stringify(nodeResult)},JSON.stringify({pid:process.pid,execPath:out.trim(),error:error?.message}));resolve();}));
  }` : ''}
  await delay(100);
}await ep.close();`);
  if (process.platform === 'win32') writeFileSync(launchCommand, `@echo off\r\necho Cotal fixture terminal ready\r\n(for /f "tokens=1 delims==" %%N in ('set') do @echo %%N) > "${seatEnvironmentNames}"\r\nset "SEAT_SUFFIX="\r\nif not "%COTAL_NAME%"=="upgrade_fixture" set "SEAT_SUFFIX=.%COTAL_NAME%"\r\n"${bareNode ? 'node.exe' : node}" "${join(connector, 'seat.mjs')}" > "${launchOutput}%SEAT_SUFFIX%" 2>&1\r\nexit /b %errorlevel%\r\n`);
  writeFileSync(join(connector, 'index.js'), `import {registry} from '@cotal-ai/core';import {launchEnv} from ${JSON.stringify(connectorCore)};import {writeFileSync} from 'node:fs';registry.register({kind:'connector',name:${JSON.stringify(harness)},requires:['node'],buildLaunch:o=>{writeFileSync(${JSON.stringify(managerEnvironmentNames)},JSON.stringify(Object.keys(process.env).sort()));return ({command:${JSON.stringify(launchCommand)},args:${JSON.stringify(launchArgs)},env:{...launchEnv(),COTAL_SKIP_CONNECTOR_SEED:'1',COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid}});}});`);
  const call = args => new Promise((resolve, reject) => execFile(node, [cli, ...args], { env, cwd, windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) {
      const failure = new Error(`${args.join(' ')}\nstdout:\n${stdout}\nstderr:\n${stderr}\n${error.message}`);
      failure.observation = { args, code: error.code, signal: error.signal, stdout, stderr, seatOutput: existsSync(launchOutput) ? readText(launchOutput) : null };
      reject(failure);
    } else resolve(stdout);
  }));
  await call(['ext', 'add', connector]);
  return {
    async spawn(instance = managerInstanceId) {
      assert.ok(instance, 'A real daemon-hosted Manager instance is required');
      rmSync(ready, { force: true });
      const result = JSON.parse(await call(['spawn', '--on', instance, '--space', space, '--harness', harness, '--name', 'upgrade_fixture', '--no-events', '--detach', '--json']));
      assert.equal(result.result?.readiness, 'joined', JSON.stringify(result));
      const deadline = Date.now() + 30_000;
      while (!existsSync(ready) && Date.now() < deadline) await delay(100);
      assert.ok(existsSync(ready), 'The endpoint agent must actually join inside its PTY');
      return { ...JSON.parse(readText(ready)), spawnResult: result };
    },
    release() { writeFileSync(release, 'release\n'); },
    async checkNode() {
      assert.ok(bareNode, 'This seat does not measure bare Node');
      writeFileSync(nodeCheck, 'check\n');
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (existsSync(nodeResult)) {
          try { return JSON.parse(readText(nodeResult)); } catch { /* The seat is writing the result. */ }
        }
        await delay(100);
      }
      throw new Error('The original seat did not answer the post-update Node check');
    },
    ready,
    launchOutput,
    transport,
    seatEnvironmentNames,
    managerEnvironmentNames,
    async stop(instance = managerInstanceId) { await call(['stop', 'upgrade_fixture', '--on', instance, '--space', space, '--json']); },
  };
}
