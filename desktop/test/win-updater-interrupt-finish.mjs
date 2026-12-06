import childProcess from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';

if (basename(process.argv[1] ?? '') === 'service-update.mjs' && process.argv[2] === 'finish') {
  const original = childProcess.execFileSync;
  childProcess.execFileSync = function (file, args, options) {
    if (args.includes('-Action') && args[args.indexOf('-Action') + 1] === 'enable') {
      const state = JSON.parse(readFileSync(join(process.env.LOCALAPPDATA, 'CotalSetup', 'service-update.json'), 'utf8'));
      writeFileSync(process.env.WIN_UPDATER_INTERRUPT_MARKER, JSON.stringify({ state, pid: process.pid }));
      process.exit(91);
    }
    return original.call(this, file, args, options);
  };
  syncBuiltinESMExports();
}
