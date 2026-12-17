/** Run a setup command on the host's application PATH without changing other requests in the same process. */
export function setupCommandEnv(resolvedPath?: string): NodeJS.ProcessEnv {
  if (resolvedPath === undefined) return process.env;
  const key = process.platform === "win32" ? Object.keys(process.env).find(name => name.toLowerCase() === "path") ?? "PATH" : "PATH";
  return { ...process.env, [key]: resolvedPath };
}
