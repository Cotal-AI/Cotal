import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, relative, sep } from "node:path";

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

/**
 * Serves the built front end from memory. Every file under `root` is read once, before the server listens,
 * so a build or typecheck rewriting `root` during a long run cannot turn a page load into a failed read.
 * `extra` maps more paths to their content. A path that is not held answers 404 and says so on stderr.
 */
export async function serveDist(root, headers, extra = {}) {
  const files = new Map(Object.entries(extra));
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(`/${relative(root, path).split(sep).join("/")}`, await readFile(path));
  }
  const server = createServer((request, response) => {
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
    try {
      const { pathname } = new URL(request.url, "http://localhost");
      const name = pathname === "/" ? "/index.html" : pathname;
      const body = files.get(name);
      if (body === undefined) throw new Error("not in the built front end");
      response.setHeader("Content-Type", types[extname(name)] ?? "application/octet-stream");
      response.end(body);
    } catch (error) {
      console.error(`render server: 404 for ${request.url}: ${error.message}`);
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server;
}
