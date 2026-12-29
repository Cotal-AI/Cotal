import { renameSync } from "node:fs";

/** How a {@link fileReplacer} moves the new file over the old one. Production passes none; tests inject a rename that
 *  refuses, a sleep that records and the platform, to drive the Windows retry without Windows or a real wait. */
export interface ReplaceFileIo {
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => void;
  platform?: NodeJS.Platform;
}

/** The codes Windows gives a rename over a file another handle holds open, until that handle closes. */
const WIN32_HELD_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** A rename that puts a new file in the place of an old one. On Windows it fails with EPERM, EACCES or EBUSY while
 *  another handle holds either file open, such as a reader of the old one or a virus scanner. As graceful-fs
 *  does for `fs.rename` on Windows, those codes are retried with a backoff that grows from 0 by 10 ms to 100 ms.
 *  graceful-fs gives up when the destination exists; here the destination is always the file being replaced, so the
 *  retry goes on until `budgetMs` of backoff is spent, counted across every rename this one replacer makes, and then
 *  the last error is thrown. The wait blocks this process. Any other error, and any error on another platform, is
 *  thrown at once. */
export function fileReplacer(budgetMs: number, io: ReplaceFileIo = {}): (from: string, to: string) => void {
  const rename = io.rename ?? renameSync;
  const sleep = io.sleep ?? sleepSync;
  const platform = io.platform ?? process.platform;
  let spent = 0;
  return (from, to) => {
    for (let backoff = 0; ; backoff = Math.min(backoff + 10, 100)) {
      try {
        rename(from, to);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (platform !== "win32" || code === undefined || !WIN32_HELD_RENAME_CODES.has(code) || spent + backoff > budgetMs) throw e;
        sleep(backoff);
        spent += backoff;
      }
    }
  };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
