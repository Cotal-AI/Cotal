// The version that an update replaces. Setup keeps it until the new one has shown that it runs, and can put it back until then.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** What setup writes beside the runtime. The folder can hold the person's own Cotal data too, so nothing in it is moved that isn't named here. */
export const PROGRAMS = ['cotal-desktop.exe', 'node.exe', 'uninstall.exe', 'bin/cotal.cmd', 'setup/service-update.mjs', 'setup/service-task.ps1', 'setup/previous-version.mjs'];
const MANIFEST = 'runtime/desktop-runtime.json';
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
/** The person can choose the installation folder, and setup deletes this one with all that is in it: so nobody else may use its name. */
export const FOLDER = 'cotal-previous';
const folder = root => join(root, FOLDER);
const recordFile = directory => join(directory, 'previous.json');
const leftOutFile = directory => join(directory, 'left-out.json');
const write = (file, value) => { const temp = `${file}.${process.pid}.tmp`; writeFileSync(temp, `${JSON.stringify(value)}\n`); renameSync(temp, file); };

/** A virus scanner can hold a file for a moment after it was written, and a folder can't be renamed while anything in it is held. */
async function move(from, to) {
  for (let tries = 0; ; tries++) {
    try { return renameSync(from, to); }
    catch (error) { if (tries === 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error; }
    await delay(300);
  }
}

/** Files that a version of Cotal refuses for good when they hold a field it doesn't know, so that the account or the space stops working, each
 *  with its digest. After the new version changed one of them, the version before may not be able to read it. */
export function strictRecords(local, roaming) {
  const daemon = join(local, 'Cotal', 'daemon'), records = {};
  const add = file => { if (existsSync(file)) records[file] = digest(file); };
  const names = directory => existsSync(directory) ? readdirSync(directory) : [];
  for (const entry of names(daemon).filter(name => name.startsWith('space.'))) {
    for (const name of ['service-identity.json', 'manager-cleanup.json']) add(join(daemon, entry, name));
    const manager = join(daemon, entry, 'manager', '.cotal');
    add(join(manager, 'auth', entry, 'manager-authority-route.json'));
    for (const name of names(manager).filter(name => name.startsWith('manager-execution.'))) add(join(manager, name));
  }
  for (const account of names(join(daemon, 'accounts'))) add(join(daemon, 'accounts', account, 'computer.json'));
  add(join(roaming, 'Cotal', 'seed', 'stamp.json'));
  return records;
}

/** Keep the installed version aside, when nothing runs from it any more and before setup writes the first file. The runtime is renamed, which
 *  takes no time, and the few programs are copied: the app has to stay where it is, because it opens after a setup that stopped partway.
 *  Where that isn't possible, everything is as it was, and the error says why. `ready` runs right before the runtime is set aside. */
export async function keep({ root, directory, version, records, ready }) {
  const previous = folder(root);
  rmSync(recordFile(directory), { force: true });
  rmSync(previous, { recursive: true, force: true, maxRetries: 3 });
  try {
    const programs = {};
    for (const name of PROGRAMS) {
      if (!existsSync(join(root, name))) continue;
      mkdirSync(dirname(join(previous, name)), { recursive: true });
      copyFileSync(join(root, name), join(previous, name));
      programs[name] = digest(join(root, name));
      if (digest(join(previous, name)) !== programs[name]) throw new Error(`${name} could not be copied`);
    }
    write(recordFile(directory), { schema: 1, installPath: root, version, manifest: digest(join(root, MANIFEST)), programs, records });
    ready?.();
    await move(join(root, 'runtime'), join(previous, 'runtime'));
  } catch (error) {
    rmSync(recordFile(directory), { force: true });
    rmSync(previous, { recursive: true, force: true });
    throw error;
  }
}

/** What was written down about this version in this folder. The runtime can still lie in its place. */
export function recorded({ root, directory, version }) {
  try {
    const record = JSON.parse(readFileSync(recordFile(directory), 'utf8'));
    return record.schema === 1 && record.installPath === root && record.version === version ? record : undefined;
  } catch { return undefined; }
}
/** What was kept of it, or nothing. A swap that was cut off can have put its runtime back already. */
export function kept(place) {
  const record = recorded(place);
  return record && (record.swapping || existsSync(join(folder(place.root), 'runtime'))) ? record : undefined;
}

/** Remember something about what was kept, for a run after this one. */
export const note = (directory, record, more) => { Object.assign(record, more); write(recordFile(directory), record); };

/** Compares the kept programs with what was recorded before they were copied. */
export function checkPrograms({ root, record }) {
  for (const [name, sum] of Object.entries(record.programs)) if (digest(join(folder(root), name)) !== sum) throw new Error(`${name} of Cotal ${record.version} changed`);
}
/** Compares everything that was kept, and every file of its runtime with the list that came with it. */
export async function check({ root, record, files }) {
  const previous = folder(root);
  checkPrograms({ root, record });
  if (digest(join(previous, MANIFEST)) !== record.manifest) throw new Error(`The file list of Cotal ${record.version} changed`);
  const manifest = JSON.parse(readFileSync(join(previous, MANIFEST), 'utf8'));
  if (manifest.version !== record.version || !Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error(`The file list of Cotal ${record.version} is not valid`);
  await files(manifest.files, join(previous, 'runtime'));
}

/** Which saved files the new version wrote that the one before may not be able to read. */
export const changedRecords = (record, now) => Object.keys(now).filter(file => record.records[file] !== now[file]);

/** Swaps the two versions. If something can't be changed, what was changed before it is changed back. An error with `torn` says that this
 *  didn't work either, so the files are of both versions. A computer that goes off in the middle leaves the mark `swapping`, and the next run
 *  goes on where this one stopped. */
export async function putBack({ root, directory, record }) {
  const previous = folder(root), undo = [], again = record.swapping === true;
  const swap = async (from, to) => { mkdirSync(dirname(to), { recursive: true }); await move(from, to); undo.push(() => move(to, from)); };
  if (!again) note(directory, record, { swapping: true });
  try {
    for (const name of ['runtime', ...PROGRAMS]) {
      const now = join(root, name), kept = join(previous, name), sum = record.programs[name];
      // An earlier run has put this one back, or both versions have the same.
      if (name === 'runtime' ? !existsSync(kept) : existsSync(now) && digest(now) === sum) continue;
      if (existsSync(now)) await swap(now, join(previous, 'replaced', name));
      if (name === 'runtime') await swap(kept, now);
      else if (sum) {
        // A copy: the version before can run from this folder, and it has to be able to until the last file is back.
        undo.push(() => rmSync(now, { force: true }));
        mkdirSync(dirname(now), { recursive: true });
        copyFileSync(kept, now);
        if (digest(now) !== sum) throw new Error(`${name} of Cotal ${record.version} changed`);
      }
    }
  } catch (error) {
    error.torn = again;
    if (!again) try {
      for (const back of undo.reverse()) await back();
      note(directory, record, { swapping: undefined });
    } catch { error.torn = true; }
    throw error;
  }
}

/** The kept version is not needed any more. Its record goes first, so nothing uses the folder from here on. The caller deletes the folder. */
export function forget({ root, directory }) {
  rmSync(recordFile(directory), { force: true });
  return existsSync(folder(root)) ? folder(root) : undefined;
}

/** The version that an automatic update leaves out, because it didn't work here. An installer that somebody starts by hand installs it all
 *  the same, and so does the button in the app, which removes this record first. */
export const leaveOut = (directory, version, from) => write(leftOutFile(directory), { schema: 1, version, from, at: new Date().toISOString() });
export const stopLeavingOut = directory => rmSync(leftOutFile(directory), { force: true });
export function leftOut(directory) {
  try { const record = JSON.parse(readFileSync(leftOutFile(directory), 'utf8')); return record.schema === 1 ? record : undefined; }
  catch { return undefined; }
}
