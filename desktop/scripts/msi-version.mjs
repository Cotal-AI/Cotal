// Writes the Tauri setting with the version that the .msi carries. Build the app with `--config src-tauri/msi-version.json` after it.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The version Windows Installer compares. Its second place holds at most 255, so from 0.256.0 on the count goes on in its third
 *  place, in steps of 100: 0.256.0 is 0.255.100, and 0.257.3 is 0.255.203. A later version always has the higher number. */
export function msiVersion(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  if (!parts) throw new Error(`Windows Installer needs a version of three numbers, and ${version} is not one.`);
  const [major, minor, patch] = parts;
  if (minor <= 255) return version;
  const third = (minor - 255) * 100 + patch;
  if (patch > 99 || third > 65_535) throw new Error(`Windows Installer has no number for ${version} that keeps versions in order.`);
  return `${major}.255.${third}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(readFileSync(new URL('../../bin/package.json', import.meta.url), 'utf8')), msi = msiVersion(version);
  writeFileSync(new URL('../src-tauri/msi-version.json', import.meta.url), `${JSON.stringify({ bundle: { windows: { wix: { version: msi } } } })}\n`);
  console.log(`Cotal ${version} has the Windows Installer version ${msi}.`);
}
