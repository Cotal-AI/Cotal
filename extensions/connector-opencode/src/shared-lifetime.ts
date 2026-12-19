import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { assertControlSocketDir, clientExchange, CONTROL_PROTOCOL_VERSION, serverExchange } from '@cotal-ai/core/control-exchange';
import { routePath } from './shared-route-path.js';

// The empty session key is reserved for the directory's subscription. Keep the
// authenticated socket open for its lifetime. Neither end sends application data on it.
function endpoint(directory: string, token: string, cwd: string) {
  const path = routePath(directory, '', cwd);
  assertControlSocketDir(path);
  return { path, token, version: CONTROL_PROTOCOL_VERSION };
}

/** A seat never joins the mesh without a live subscription for its root. */
export async function watchHost(directory: string, token: string, id: string, lost: () => void) {
  const target = endpoint(directory, token, process.cwd());
  const socket = createConnection(target.path);
  socket.on('error', () => socket.destroy());
  const deadline = setTimeout(() => socket.destroy(Error('shared subscription timed out')), 5000);
  try {
    await once(socket, 'connect');
    await new Promise<void>((resolve, reject) => {
      clientExchange(socket, target, { sessionID: id }, result => {
        if (!result.ok || result.reply !== 'true') return reject(Error('shared subscription refused'));
        socket.once('close', lost);
        resolve();
      }, { maxReplyBytes: 16 });
    });
    return () => { socket.off('close', lost); socket.destroy(); };
  } catch (error) { socket.destroy(); throw error; }
  finally { clearTimeout(deadline); }
}

/** The native subscription owns one ordered event queue per authenticated seat. */
export async function serveLifetime(directory: string, token: string, cwd: string) {
  const target = endpoint(directory, token, cwd);
  const sockets = new Set<Socket>();
  const routes = new Map<string, { socket: Socket; tail: Promise<void>; pending: number }>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    serverExchange(socket, target, ({ request, seal }) => {
      let id: unknown;
      try { id = JSON.parse(request).sessionID; } catch { return socket.destroy(); }
      if (typeof id !== 'string' || !id || routes.has(id)) return socket.destroy();
      const route = { socket, tail: Promise.resolve(), pending: 0 };
      routes.set(id, route);
      socket.once('close', () => { if (routes.get(id) === route) routes.delete(id); });
      socket.write(seal('true').line);
    });
  });
  server.listen(target.path);
  await once(server, 'listening');
  return {
    active(id: string) { return routes.get(id)?.socket.destroyed === false; },
    fail(id: string) { routes.get(id)?.socket.destroy(); },
    dispatch(id: string, send: () => Promise<void>) {
      const route = routes.get(id);
      if (!route || route.socket.destroyed) return;
      if (++route.pending > 256) { route.socket.destroy(); return; }
      route.tail = route.tail.then(async () => {
        if (!route.socket.destroyed) await send();
      }).catch(() => { route.socket.destroy(); }).finally(() => { route.pending--; });
    },
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
      routes.clear();
    },
  };
}
