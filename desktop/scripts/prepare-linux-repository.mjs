import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [address, publicKey] = process.argv.slice(2);
const base = new URL(address);
if (base.username || base.password || base.search || base.hash || !/^\/[\w./-]*$/.test(base.pathname) ||
    !(base.protocol === 'https:' || (base.protocol === 'http:' && base.hostname === '127.0.0.1'))) {
  throw new Error('Use an HTTPS repository address or literal loopback HTTP for a lab repository.');
}
const url = base.href.replace(/\/$/, '');
const root = fileURLToPath(new URL('../src-tauri/', import.meta.url));
const stage = 'target/linux-repository';
mkdirSync(join(root, stage), { recursive: true });
const key = '/usr/share/keyrings/cotal-archive.asc';
const keyArmor = readFileSync(publicKey, 'utf8').trim();
if (!/^-----BEGIN PGP PUBLIC KEY BLOCK-----\r?\n[\s\S]+\r?\n-----END PGP PUBLIC KEY BLOCK-----$/.test(keyArmor)
    || keyArmor.split('-----BEGIN PGP').length !== 2) {
  throw new Error('Use one armored OpenPGP public key.');
}
writeFileSync(join(root, stage, 'key.asc'), `${keyArmor}\n`);
const apt = `Types: deb\nURIs: ${url}/apt\nSuites: stable\nComponents: main\nSigned-By: ${key}\n`;
writeFileSync(join(root, stage, 'cotal.sources'), apt);
writeFileSync(join(root, stage, 'cotal-system.sources'), `${apt}Enabled: no\n`);
writeFileSync(join(root, stage, 'cotal.repo'),
  `[cotal-desktop]\nname=Cotal Desktop\nbaseurl=${url}/rpm/$basearch\nenabled=0\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://${key}\nincludepkgs=cotal\nskip_if_unavailable=0\n`);
const source = 'installers/linux-update';
const common = {
  [key]: `${stage}/key.asc`,
  '/usr/lib/Cotal/package-update': `${source}/package-update`,
  '/usr/lib/Cotal/package-update-pre-invoke': `${source}/package-update-pre-invoke`,
  '/usr/lib/systemd/system/cotal-package-update@.service': `${source}/cotal-package-update@.service`,
  '/usr/lib/systemd/system/cotal-package-update.timer': `${source}/cotal-package-update.timer`,
  '/usr/lib/systemd/system/cotal-install-the-update.service': `${source}/cotal-install-the-update.service`,
  '/usr/lib/systemd/system/cotal-turn-on-automatic-updates.service': `${source}/cotal-turn-on-automatic-updates.service`,
  '/usr/lib/systemd/system/cotal-turn-off-automatic-updates.service': `${source}/cotal-turn-off-automatic-updates.service`,
  '/usr/share/polkit-1/rules.d/49-cotal-package-update.rules': `${source}/49-cotal-package-update.rules`,
};
writeFileSync(join(root, stage, 'tauri.conf.json'), JSON.stringify({ bundle: { linux: {
  deb: { files: { ...common, '/usr/lib/Cotal/cotal.sources': `${stage}/cotal.sources`, '/usr/lib/Cotal/cotal-system.sources': `${stage}/cotal-system.sources` } },
  rpm: { files: { ...common, '/usr/lib/Cotal/cotal.repo': `${stage}/cotal.repo` } },
} } }));
console.log(join(root, stage, 'tauri.conf.json'));
