import { createHash } from 'node:crypto';
import { join } from 'node:path';

export function routePath(directory: string, root: string, cwd: string): string {
  return join(directory, createHash('sha256').update(JSON.stringify([cwd, root])).digest('hex').slice(0, 40));
}
