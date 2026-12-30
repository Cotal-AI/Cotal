/** One Manager-owned OpenCode 2 host, one connector process per lifecycle. The
 * Manager supplies a private socket directory; only the launch can bind a root. */
import { unlinkSync } from 'node:fs';
import { routePath } from './shared-route-path.js';
import { EventEmitter, on, once } from 'node:events';
import { createServer } from 'node:net';
import { CONTROL_PROTOCOL_VERSION, serverExchange } from '@cotal-ai/core/control-exchange';
import { setupSeat } from './plugin2.js';
import type { OpenCode2Context, OpenCode2Event, OpenCode2ToolEditor } from './opencode2-types.js';
import { watchHost } from './shared-lifetime.js';
import { SeatRoutes } from './seat-routes.js';

type Tool = Parameters<OpenCode2ToolEditor['add']>[0];
export async function serveSharedSeat(directory: string, token: string) {
  const events = new EventEmitter();
  const routes = new SeatRoutes();
  const tools: Tool[] = [];
  const hooks = new Map<string, (event: never) => void | Promise<void>>();
  let root: string | undefined;
  const ctx: OpenCode2Context = {
    location: { directory: process.cwd() },
    session: { async hook(name, fn) { hooks.set(name, fn); } },
    tool: {
      async hook(name, fn) { hooks.set(name, fn); },
      async transform(edit) { await edit({ add: tool => tools.push(tool), list: () => [] }); },
      // The shared host offers one fixed list for all its seats.
      async reload() {},
    },
    event: { async *subscribe({signal}) {
      for await (const [event] of on(events, 'native', {signal})) yield event as OpenCode2Event;
    } },
  };
  const listener = createServer(sock => {
    sock.on('error', () => sock.destroy());
    if (!root) return sock.destroy();
    const endpoint = {path:routePath(directory,root,process.cwd()), token, version:CONTROL_PROTOCOL_VERSION};
    serverExchange(sock, endpoint, ({request,seal}) => {
      void handle(request).then(reply => sock.end(seal(JSON.stringify({ok:true,reply})).line),
        () => sock.end(seal(JSON.stringify({ok:false})).line)).catch(() => sock.destroy());
    });
  });
  async function handle(request:string) {
      if (!root) throw Error();
      const msg = JSON.parse(request);
      if (msg.sessionID !== root) throw Error();
      let reply: unknown = true;
      if (msg.kind === 'event') {
        if (msg.event?.data?.sessionID !== root || !routes.dispatch(msg.event)) throw Error();
      } else if (msg.kind === 'tool') {
        reply = await routes.execute(msg.name, msg.input, {sessionID:root});
      } else {
        const hook = hooks.get(msg.kind);
        if (!hook || msg.event?.sessionID !== root) throw Error();
        await hook(msg.event as never);
        if (msg.kind === 'prompt') reply = msg.event.prompt.text;
      }
      return reply;
  }
  let detach: (() => void) | undefined;
  const stop = await setupSeat(ctx, async (id, cwd) => {
    if (root || cwd !== process.cwd()) throw Error('shared root location mismatch');
    routes.register(id, event => events.emit('native', event), tools);
    root = id;
    const path = routePath(directory, id,process.cwd());
    listener.listen(path);
    await once(listener, 'listening');
    detach = await watchHost(directory, token, id, () => {
      // Do not turn an interrupted subscription into a clean quit receipt.
      console.error('shared OpenCode event connection lost');
      process.exit(1);
    });
    process.once('exit', () => { if (listener.listening) { try { unlinkSync(path); } catch {} } });
  });
  if (!stop) throw Error('shared seat did not acquire its connector');
  const shutdown = () => { detach?.(); listener.close(); void stop().then(() => process.exit(0), () => process.exit(1)); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
