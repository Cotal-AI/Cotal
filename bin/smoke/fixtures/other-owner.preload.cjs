// Shows one folder as belonging to another account. Only an administrator could give one away for real.
const fs = require("node:fs"), { syncBuiltinESMExports } = require("node:module"), look = fs.lstatSync;
fs.lstatSync = (path, ...rest) => {
  const info = look(path, ...rest);
  if (path === process.env.FIXTURE_OTHER_OWNER) info.uid++;
  return info;
};
syncBuiltinESMExports();
