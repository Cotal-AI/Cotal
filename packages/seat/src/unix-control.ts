import { lstatSync, mkdirSync } from "node:fs";

type UnixControlProblem = "DIR_SYMLINK" | "DIR_NOT_DIRECTORY" | "DIR_WRONG_OWNER" | "DIR_WRONG_MODE"
  | "SOCKET_NOT_SOCKET" | "SOCKET_WRONG_OWNER" | "SOCKET_WRONG_MODE";
type Refuse = (code: UnixControlProblem, message: string) => Error;
const refusal: Refuse = (_code, message) => new Error(message);

export function checkUnixControlDir(dir: string, uid: number, refuse = refusal): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) throw refuse("DIR_SYMLINK", `${dir} is a symlink; the daemon directory must be a real directory`);
  if (!st.isDirectory()) throw refuse("DIR_NOT_DIRECTORY", `${dir} exists and is not a directory`);
  if (st.uid !== uid) throw refuse("DIR_WRONG_OWNER", `${dir} is owned by uid ${st.uid}, not ${uid}`);
  const mode = st.mode & 0o777;
  if (mode !== 0o700) throw refuse("DIR_WRONG_MODE", `${dir} has mode ${mode.toString(8).padStart(4, "0")}, not 0700`);
}

export function checkUnixControlSocket(path: string, uid: number, refuse = refusal): void {
  const st = lstatSync(path);
  if (!st.isSocket()) throw refuse("SOCKET_NOT_SOCKET", `${path} exists and is not a socket`);
  if (st.uid !== uid) throw refuse("SOCKET_WRONG_OWNER", `${path} is owned by uid ${st.uid}, not ${uid}`);
  const mode = st.mode & 0o777;
  if (mode !== 0o600) throw refuse("SOCKET_WRONG_MODE", `${path} has mode ${mode.toString(8).padStart(4, "0")}, not 0600`);
}

export function ensureUnixControlDir(dir: string, uid: number, refuse = refusal): "created" | "existing" {
  let created = false;
  try { mkdirSync(dir, { mode: 0o700 }); created = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  checkUnixControlDir(dir, uid, refuse);
  return created ? "created" : "existing";
}

export function unixControlUid(): number {
  if ((process.platform !== "linux" && process.platform !== "darwin") || typeof process.geteuid !== "function")
    throw new Error("local control requires Unix peer credentials");
  return process.geteuid();
}
