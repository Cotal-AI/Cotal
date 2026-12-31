/** Native side of the isolated shared Manager comparison. No seat identity here. */
import { CONTROL_PROTOCOL_VERSION, controlCall } from '@cotal-ai/core/control-exchange';
import { existsSync } from 'node:fs';
import { cotalToolSpecs } from '@cotal-ai/connector-core';
import { CODE_MODE_WITHHELD, type OpenCode2Context } from './opencode2-types.js';
import { INBOX_DESCRIPTION } from './tools.js';
import { serveLifetime } from './shared-lifetime.js';
import { routePath } from './shared-route-path.js';

const key = Symbol.for('cotal.shared.host');
const host = globalThis as { [key]?: {token: string; dirs: string[]} };
export default { id: 'cotal-shared', async setup(ctx: OpenCode2Context) {
  const dir = process.env.COTAL_SHARED_ROUTES;
  if (!host[key] && process.env.COTAL_SHARED_PROOF) {
    host[key] = {token:process.env.COTAL_SHARED_PROOF, dirs:JSON.parse(process.env.COTAL_SHARED_DIRS ?? '[]')};
    delete process.env.COTAL_SHARED_PROOF;
  }
  const state = host[key];
  const cwd = ctx.location?.directory;
  if (!dir || !state || !cwd || ctx.location?.workspaceID || !state.dirs.includes(cwd)) throw Error('shared host location mismatch');
  const {token} = state;
  const scope = new AbortController();
  const send = async (id: unknown, msg: object) => {
    if (typeof id !== 'string' || !id || !lifetime.active(id)) throw Error('active native session required');
    const socketPath = routePath(dir, id, cwd);
    if (!existsSync(socketPath)) throw Error('unbound native session');
    const response = JSON.parse(await controlCall({path:socketPath,token,version:CONTROL_PROTOCOL_VERSION},
      {...msg,sessionID:id}, {timeoutMs:30000,maxReplyBytes:4_194_304}));
    if (response?.ok !== true) throw Error('seat refused');
    return response.reply;
  };
  await ctx.session.hook('prompt', async event => {
    const text = await send(event.sessionID, {kind:'prompt', event}).catch(error => {
      lifetime.fail(event.sessionID);
      throw error;
    });
    if (typeof text !== 'string') throw Error('invalid prompt reply');
    event.prompt.text = text;
  });
  // Only metadata is common. All seats admitted here are authenticated and
  // have no extra capabilities. Execution always uses the seat's own definitions.
  const specs = cotalToolSpecs({name:'host',space:'local',servers:'',kind:'agent',tls:false,
    creds:async () => { throw Error('shared catalog has no mesh identity'); },
    subscribe:[],allowSubscribe:[],allowPublish:[],capabilities:[],connector:'opencode'}, 'opencode');
  const allowed = new Set<string>(specs.map(spec => spec.name));
  await ctx.tool.hook('execute.before', async event => {
    if (!allowed.has(event.tool)) throw Error('shared host requires a direct Cotal tool');
    await send(event.sessionID, {kind:'execute.before', event});
  });
  await ctx.tool.transform(editor => {
    if (!editor.remove) throw Error('shared host requires a removable tool catalog');
    for (const {id} of editor.list()) editor.remove(id);
    for (const spec of specs) {
      editor.add({ name:spec.name, options:CODE_MODE_WITHHELD, description:spec.name === 'cotal_inbox' ? INBOX_DESCRIPTION : spec.description, input:spec.schema, async execute(input, native) {
        const result = await send(native?.sessionID, {kind:'tool',name:spec.name,input}) as {content?: unknown};
        if (typeof result?.content !== 'string') throw Error('invalid tool reply');
        return {content:result.content};
      } });
    }
  });
  const lifetime = await serveLifetime(dir, token, cwd);
  const loop = (async () => {
    for await (const event of ctx.event.subscribe({signal:scope.signal})) {
      // Some native execution events have no location. The authenticated endpoint
      // is keyed by both the plugin context directory and the confirmed root.
      if (event.location?.workspaceID || (event.location?.directory !== undefined && event.location.directory !== cwd)) continue;
      const id = event.data?.sessionID;
      if (typeof id !== 'string' || !id || (event.durable && id !== event.durable.aggregateID)) continue;
      lifetime.dispatch(id, () => send(id, {kind:'event',event}));
    }
  })().catch(() => {}).finally(() => {
    lifetime.close();
    if (!scope.signal.aborted) console.error('shared host subscription ended');
  });
  return async () => { scope.abort(); await loop; };
} };
