/** Run with `pnpm smoke:offline-dm-address:auth`. All identities, grants, and messages belong
 * to this private loopback fixture. The issuer stands in for a host, not a deployed service. */
import assert from 'node:assert/strict';
import { createSuite, teardownPathOnSignal, withDeadline } from '@cotal-ai/smoke-kit';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {request} from 'node:https';
import type {ApprovalAuthority} from './_approval-authority.js';
import { checkAddressRecovery } from './_offline-dm-recovery.js';
import { join } from 'node:path';
import { exportJWK, generateKeyPair } from 'jose';
import { mintConnectionEvictorCreds, mintMembershipObserverCreds } from '@cotal-ai/core';
import { connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey } from '@cotal-ai/workspace';
import { startDeliveryService } from '../../delivery/src/index.js';
import { jetstream, jetstreamManager, DeliverPolicy } from '@nats-io/jetstream';
import { dmStream, dmDurable } from '@cotal-ai/core';
import { dialerFor, standaloneConnectOpts, openDmAddressFence, CotalEndpoint, mintCreds, mintLifecycleUid, newIdentity, setupSpaceStreams, provisionAgentDurables } from '@cotal-ai/core';
import { deriveOwnerForIdpSubject, grantActor, grantManagedActor, newActorToken, findManagedActor, loadOwnerSecret, startAuthService, type AuthServiceHandle } from '@cotal-ai/auth';
import { startHostedAuthFixture } from './_hosted-auth-fixture.js';
import { MeshAgent } from '../../../extensions/connector-core/dist/agent.js';
import type { MeshAgentOptions } from '../../../extensions/connector-core/dist/agent-support.js';
import { cotalToolSpecs } from '../../../extensions/connector-core/dist/tool-specs.js';
const suite = createSuite();
const home = mkdtempSync(join(tmpdir(), 'offline-address-'));
const releaseHome = teardownPathOnSignal(home);
for (const key of Object.keys(process.env)) if (key.startsWith('COTAL_')) delete process.env[key];
Object.assign(process.env, { HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') });
const {startApprovalAuthority,EMPTY}=await import('./_approval-authority.js');
let issuer:ApprovalAuthority|undefined;
const fx = await startHostedAuthFixture("listua", 1);
const a = fx.accounts[0]!;

const { publicKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "listua-idp", alg: "EdDSA" };
const idp: Server = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const ISS = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${ISS}/api/auth`, issuer: ISS, audience: ISS, jwksUri: `${ISS}/jwks` }), { mode: 0o600 });
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, ISS, "lister-human");

let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
let service: AuthServiceHandle | undefined;
let provisioner: CotalEndpoint | undefined;
const agents: MeshAgent[]=[];
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(f:()=>boolean | Promise<boolean>){for(let i=0;i<100;i++){if(await f())return;await sleep(100)}throw new Error('fixture state timeout')}
try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  service = await startAuthService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers,
    stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false },
  });
  const composition={injected:true as const};
  await a.store.put(deliveryCredsKey(a.space,composition),await mintCreds(a.auth,newIdentity(),'delivery'));
  await a.store.put(membershipRwCredsKey(a.space,composition),await mintCreds(a.auth,newIdentity(),'membership-rw'));
  await a.store.put(membershipObserverCredsKey(a.space,composition),await mintMembershipObserverCreds(a.auth,newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space,composition),await mintConnectionEvictorCreds(a.auth,newIdentity()));
  delivery=await startDeliveryService({context:{accountPublicKey:a.accountPublicKey,lifecycleUid:mintLifecycleUid()},space:a.space,servers:fx.servers,stateDir:a.stateDir,store:a.store,storeIdentity:a.store.identity});
  await until(async()=>(await delivery!.readiness()).state==='ready');
  const auth=service;
  provisioner=new CotalEndpoint({space:a.space,servers:fx.servers,creds:await mintCreds(a.auth,newIdentity(),'provisioner'),channels:[],registerPresence:false,watchPresence:false,consume:false,card:{name:'provisioner',kind:'endpoint'}});
  await provisioner.start();
  grantActor(a.stateDir,{owner,actor:'cli',scope:['spawn'],allowSubscribe:[],allowPublish:['events.>']});
  async function prepare(actor:string){const lifecycleUid=mintLifecycleUid();const {actorToken,tokenHash}=newActorToken();grantManagedActor(a.stateDir,{owner,actor,lifecycleUid,scope:[],allowSubscribe:[],allowPublish:[],tokenHash,parent:`${owner}.cli`,custody:{kind:'foreground'}});await provisionAgentDurables(provisioner!,{owner,actor,lifecycleUid});
    const bearer=async()=>{const r=await fetch(`${auth.url}/exchange`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth.cap}`},body:JSON.stringify({actor,owner,actorToken})});assert(r.ok,`fixture exchange: ${r.status}`);const b=await r.json() as {token:string};assert(typeof b.token==='string');return b.token};
    return {space:a.space,servers:fx.servers,name:actor,kind:'agent' as const,lifecycleUid,userAuth:{owner,actor,bearer,sentinelCreds:a.sentinelCreds},subscribe:[],allowSubscribe:[],allowPublish:[],tls:false};}
  async function start(config:Awaited<ReturnType<typeof prepare>>, opts:MeshAgentOptions={}){const agent=new MeshAgent(config,{}, {eventsArmed:false,...opts});agents.push(agent);agent.on('error',()=>{});const started = agent.start(); await Promise.all([started, agent.waitUntilConnected(10_000)]); return agent;}
  let withholdOpenAck = false, withheldAfterStorage = false;
  const human=randomUUID(); issuer=await startApprovalAuthority({home,human,reuseTerminalNameActor:true,openDmAddress:async ({actor,lifecycleUid})=>{
    const revision = await marker(actor,lifecycleUid);
    if (withholdOpenAck) { withholdOpenAck = false; withheldAfterStorage = true; throw Error('fixture withheld activation acknowledgement'); }
    return revision;
  }});const directory=issuer, ca=readFileSync(issuer.caFile);
  const root=join(home,'workspace');mkdirSync(root);
  directory.addMesh({space:a.space,server:fx.servers,root,owner,userAuth:{provider:'cotal',idp:{url:`${ISS}/api/auth`,issuer:ISS,audience:ISS}},sentinelCreds:a.sentinelCreds,local:{stateDir:a.stateDir,provisioner,auth:a.auth,servers:fx.servers}});
  const issueUrl=`${directory.base}/api/spaces/${a.space}/conversation-identities`;
  // Only test setup uses the fixture human credential. Neither sender nor address resolver receives it.
  const issueCall=(method:string,url:string,body?:object)=>new Promise<{status:number;value:Record<string,unknown>}>((ok,fail)=>{
    const req=request(url,{method,ca,headers:{authorization:`Bearer ${human}`,'content-type':'application/json'}},res=>{let b='';res.on('data',d=>b+=d);res.on('error',fail);res.on('end',()=>{try{ok({status:res.statusCode!,value:JSON.parse(b)})}catch(e){fail(e)}})});req.on('error',fail);req.end(body?JSON.stringify(body):undefined);
  });
  async function marker(actor:string,uid:string){
    const creds=await mintCreds(a.auth,newIdentity(),'provisioner',{dmAddressFence:{owner,actor,lifecycleUid:uid}});
    const nc=await dialerFor(fx.servers)({servers:fx.servers,...standaloneConnectOpts({creds,tls:false})});
    try {const js=jetstream(nc);return await openDmAddressFence(js,a.space,owner,actor,uid);} finally {await nc.close()}
  }
  async function issueTarget(name:string){const {actorToken,tokenHash}=newActorToken();const requestId=randomUUID();const body={v:1,label:name,requestId,tokenHash};
    assert.equal((await issueCall('POST',issueUrl,body)).status,202);assert(!directory.requests.get(requestId)?.actor);directory.decide(requestId,{approve:EMPTY});const {status,value}=await issueCall('POST',issueUrl,body);assert.equal(status,201);
    const {actor,lifecycleUid}=value;assert(typeof actor==='string' && /^pa_/.test(actor) && typeof lifecycleUid==='string' && value.owner===owner && value.space===a.space);
    const nc = await dialerFor(fx.servers)({servers:fx.servers,...standaloneConnectOpts({creds:await mintCreds(a.auth,newIdentity(),'provisioner'),tls:false})});
    try {
      const config = (await (await jetstreamManager(nc)).consumers.info(dmStream(a.space), dmDurable(owner, actor, lifecycleUid))).config;
      const firstSequence = config.deliver_policy === DeliverPolicy.All ? 1 : config.opt_start_seq;
      const activation = directory.requests.get(requestId)!.dmAddressFenceSequence!;
      assert(firstSequence !== undefined && firstSequence > activation, `issuer returned a binding with inbox start ${firstSequence} at or before address activation ${activation}`);
    } finally { await nc.close(); }
    const bearer=async()=>{const r=await fetch(`${auth.url}/exchange`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth.cap}`},body:JSON.stringify({actor,owner,actorToken})});assert(r.ok,`fixture exchange: ${r.status}`);return (await r.json() as {token:string}).token};
    return {space:a.space,servers:fx.servers,name,kind:'agent' as const,lifecycleUid,userAuth:{owner,actor,bearer,sentinelCreds:a.sentinelCreds},subscribe:[],allowSubscribe:[],allowPublish:[],tls:false};}
  // A normal re-provision preserves the first inbox cut. It must not turn a too-early inbox
  // into a valid replacement on retry. No grant, private message, or recipient is needed here.
  const tooEarly = 'early_inbox', earlyUid = mintLifecycleUid();
  await provisioner.provisionDmInbox(owner, tooEarly, earlyUid);
  const boundary = await marker(tooEarly, earlyUid);
  await provisioner.provisionDmInbox(owner, tooEarly, earlyUid);
  await assert.rejects(provisioner.assertDmAddressInbox(owner, tooEarly, earlyUid, boundary), /does not start after address activation/);
  await assert.rejects(provisioner.assertDmAddressInbox(owner, tooEarly, earlyUid, 0), /positive activation revision/);
  console.log('FRONTIER: too-early inbox still refused after idempotent provisioning; no grant issued');
  const target=await issueTarget('offline_recipient'), first=await start(target), early=await start(await prepare('early'));
  await until(async()=>(await early.readRoster()).roster.some(r=>r.card.id===first.id));
  const send=(agent:MeshAgent,text:string)=>cotalToolSpecs(agent.config).find(s=>s.name==='cotal_dm')!.run(agent,agent.config,{to:target.name,text});
  assert(!(await send(early,'online')).isError);await until(()=>first.peekInbox('all').some(r=>r.text==='online'));
  await first.stop();assert(!(await send(early,'early-offline')).isError);await sleep(8500);
  // This fixture stands in for the hosting authority. Its lookup is deliberately separate from
  // publish: the broker must refuse a binding retired after lookup. Agents cannot read the ledger.
  let wrongOwner=false, ambiguous=false, resolves=0;
  const ownDmAddress: NonNullable<MeshAgentOptions['ownDmAddress']> = async q=>{
    resolves++; if(q.space!==a.space || q.owner!==owner)return;
    const matches=[...directory.requests.values()].filter(r=>r.space===q.space && r.label===q.name && r.state==='issued' && r.phase==='live');
    if(matches.length>1 || ambiguous)throw Error('ambiguous fixture binding');
    const row=matches[0];if(!row?.actor || !row.lifecycleUid)return;
    const enrolled=findManagedActor(a.stateDir,owner,row.actor);
    if(enrolled?.lifecycleUid!==row.lifecycleUid || enrolled.custody?.kind!=='foreground')return;
    return {space:q.space,owner:wrongOwner?'local':owner,actor:row.actor,lifecycleUid:row.lifecycleUid,name:row.label,sequence:row.dmAddressFenceSequence!};
  };
  const withoutLookup = await start(await prepare('without_lookup'));
  const unseen = await withoutLookup.readRoster();
  assert(!unseen.failure && !unseen.roster.some(r => r.card.id === first.id));
  let unverifiedWrites = 0;
  const normalSend = withoutLookup.ep.unicastAttributed.bind(withoutLookup.ep);
  withoutLookup.ep.unicastAttributed = (...args) => { unverifiedWrites++; return normalSend(...args); };
  const refused = await send(withoutLookup, 'unverified address');
  suite.check('a fresh signed-in sender without lookup refuses an unknown name before publishing',
    refused.isError === true && refused.text.includes('no peer') && unverifiedWrites === 0);
  await withoutLookup.stop();
  const late=await start(await prepare('fresh'),{ownDmAddress});const roster=await late.readRoster();assert(!roster.failure&&!roster.roster.some(r=>r.card.id===first.id));
  let publishes=0;const actual=late.ep.unicastAttributed.bind(late.ep);late.ep.unicastAttributed=(...args)=>{publishes++;return actual(...args)};
  {
    const spec=cotalToolSpecs(late.config).find(s=>s.name==='cotal_dm')!;
    const missing=await spec.run(late,late.config,{to:'absent',text:'must not send'});assert(missing.isError);
    // Lose the initial write receipt before the authority can persist a revision. The same
    // approval must neither acquire a grant nor become an address by guessing a revision.
    const pending = { v: 1, label: 'unconfirmed_activation', requestId: randomUUID(), tokenHash: newActorToken().tokenHash };
    assert.equal((await issueCall('POST',issueUrl,pending)).status,202);
    directory.decide(pending.requestId,{approve:EMPTY}); withholdOpenAck = true;
    assert.equal((await issueCall('POST',issueUrl,pending)).status,500);
    assert(withheldAfterStorage);
    assert.equal((await issueCall('POST',issueUrl,pending)).status,500);
    const row = directory.requests.get(pending.requestId)!;
    assert(row.actor && !row.material && row.state === 'approved' && row.dmAddressFenceSequence === undefined);
    assert(!findManagedActor(a.stateDir,owner,row.actor));
    const unavailable = await spec.run(late,late.config,{to:pending.label,text:'must not send'});
    assert(unavailable.isError && publishes === 0);
    console.log('OPEN: lost activation receipt and replay exposed no grant or address; zero DM publications');
    wrongOwner=true;assert((await send(late,'wrong binding')).isError);wrongOwner=false;
    ambiguous=true;assert((await send(late,'ambiguous binding')).isError);ambiguous=false;

    assert.equal(publishes,0);
  }
  const sent=await send(late,'late-offline');const resumed=await start(target);await until(()=>resumed.peekInbox('all').some(r=>r.text==='early-offline'));
  assert(!sent.isError,`fresh signed-in sender should store DM: ${sent.text}`);assert(sent.text.includes('stored; delivery is not confirmed'));assert.equal(publishes,1);
  await until(()=>resumed.peekInbox('all').filter(r=>r.text==='late-offline' && r.fromId===late.id).length===1);
  suite.check('the original lifecycle receives the verified DM and no unverified send',
    publishes === 1 && !resumed.peekInbox('all').some(r => r.text === 'unverified address'));
  // Act on the issuer's real retirement path, not a local 'retired' flag.
  await resumed.stop();
  // Hold a real signed sender AFTER it resolves the original binding but BEFORE bytes reach NATS.
  // Retirement proceeds while it is held. Publication must then be refused by the broker itself.
  await sleep(8500); const racer=await start(await prepare('racing_sender'),{ownDmAddress});
  let observed!:()=>void, release!:()=>void; const observedLookup=new Promise<void>(r=>observed=r), ready=new Promise<void>(r=>release=r);
  const emit=racer.ep.unicastAttributed.bind(racer.ep);let attempts=0;
  racer.ep.unicastAttributed=async(...args)=>{attempts++;observed();await ready;return emit(...args)};
  const racing=send(racer,'stale racing note');
  assert(await withDeadline(observedLookup.then(() => true), 10_000, 'sender resolving the original address'));
  const deleted=await issueCall('DELETE',`${issueUrl}/${target.userAuth.actor}?lifecycleUid=${target.lifecycleUid}`);assert.equal(deleted.status,200);assert.equal(deleted.value.complete,true);assert(!findManagedActor(a.stateDir,owner,target.userAuth.actor));
  // The approval fixture revoked the grant and removed the inbox. Complete the stock retirement
  // barrier too: the next normal exchange must not see the original active lifecycle head.
  const retired=await fetch(`${auth.url}/managed-lifecycle/retire`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth.cap}`},body:JSON.stringify({owner,actor:target.userAuth.actor,lifecycleUid:target.lifecycleUid})});
  assert.equal(retired.status,200,'fixture managed retirement');assert.equal((await retired.json() as {retired:boolean}).retired,true);
  const next=await start(await prepare('late_after_retirement'),{ownDmAddress});await sleep(8500);
  // A brand new reader (no cached live or offline row) is essential for the retired case.
  const clean=await start(await prepare('final_after_retirement'),{ownDmAddress});let retiredWrites=0;const native=clean.ep.unicastAttributed.bind(clean.ep);clean.ep.unicastAttributed=(...args)=>{retiredWrites++;return native(...args)};
  const gone=await send(clean,'retired');assert(gone.isError);assert.equal(retiredWrites,0);
  const replacement=await issueTarget(target.name);assert.notEqual(replacement.lifecycleUid,target.lifecycleUid);assert.equal(replacement.userAuth.actor,target.userAuth.actor);
  release();const rejected=await racing;assert(rejected.isError && rejected.text.includes('changed or expired'), rejected.text);assert.equal(attempts,1);console.log('RACE: held after lookup; broker rejected original revision after retirement and replacement at the SAME principal; one attempt');
  // Lose the ACK *after* the real broker stores the DM, not before calling publish.
  clean.ep.unicastAttributed=async(...args)=>{retiredWrites++; await native(...args); throw Error('the send outcome is unknown: check before resending')};
  const unknown=await send(clean,'uncertain');assert(unknown.isError && unknown.text.includes('outcome is unknown'));assert.equal(retiredWrites,1);
  clean.ep.unicastAttributed=native;
  const replacementSeat=await start(replacement);await until(()=>replacementSeat.peekInbox('all').some(r=>r.text==='uncertain' && r.fromId===clean.id));
  assert(!(await send(next,'to the newly approved session')).isError);await until(()=>replacementSeat.peekInbox('all').some(r=>r.text==='to the newly approved session'));
  const notes=replacementSeat.peekInbox('all');
  suite.check('the replacement receives one uncertain send and none addressed to its predecessor',
    notes.filter(r => r.text === 'uncertain').length === 1 && !notes.some(r => ['late-offline','retired','stale racing note'].includes(r.text)));
  console.log(`SIGNED: approval-issued opaque address; cold DM stored and received once from its sender; actual issuer retirement refused before publish; new approved lifecycle got its own message; lost acknowledgement stayed unknown without a duplicate (${resolves} lookups)`);
  await checkAddressRecovery(fx.servers, a.space, owner, a.auth, clean.ep);
} finally {for(const agent of agents)await agent.stop().catch(()=>{});await provisioner?.stop();await issuer?.close();await service?.close();await delivery?.close();await new Promise<void>(r=>idp.close(()=>r()));await fx.close();rmSync(home,{recursive:true,force:true});releaseHome();}
suite.finish();
