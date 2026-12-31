#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { isMainEntry } from './main-entry.mjs';

export function runtimeImports(text, file = 'output.js') {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (source.parseDiagnostics.length) throw new Error(`${file}: emitted JavaScript did not parse`);
  const imports = [];
  const add = node => {
    if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
      imports.push({ specifier: node.text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    } else if (node) {
      imports.push({ expression: node.getText(source), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
  };
  const requireAliases = new Set(['require']);
  const isOwnCreateRequire = node => ts.isCallExpression(node) && (
    ts.isIdentifier(node.expression) && node.expression.text === 'createRequire' ||
    ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'createRequire'
  ) && node.arguments.length === 1 && ['import.meta.url', '__filename'].includes(node.arguments[0].getText(source));
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isOwnCreateRequire(node.initializer))
      requireAliases.add(node.name.text);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(callee) && requireAliases.has(callee.text) ||
          isOwnCreateRequire(callee) ||
          ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve' && (
            ts.isIdentifier(callee.expression) && requireAliases.has(callee.expression.text) ||
            isOwnCreateRequire(callee.expression) ||
            callee.expression.getText(source) === 'import.meta'
          )) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

export function packageName(specifier) {
  if (isBuiltin(specifier) || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return undefined;
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
}

// These are file/native/plugin boundaries, not missing npm dependencies. New expressions refuse.
const COMPUTED_LOADS = new Map([
  ['cotal-ai/dist/cotal.js/pathToFileURL(selected.entry).href', 'inventory-validated retained or installed execution program'],
  ['cotal-ai/dist/daemon-cwd.js/entry.href', 'adjacent CLI file URL'],
  ['cotal-ai/dist/daemon-native.js/entry.href', 'adjacent CLI file URL'],
  ['cotal-ai/dist/daemon/manager-launchd-entry.js/pathToFileURL(entry).href', 'absolute retained Manager entry supplied by the recorded LaunchAgent argument vector'],
  ['cotal-ai/dist/update-registry.js/entry.href', 'file of the declared @cotal-ai/cli dependency, resolved from its entry'],
  ['@cotal-ai/connector-claude-code/dist/hook.cjs/(0,import_node_path.join)(__dirname,"..",win32CreationAsset)', 'shipped Windows process-identity binding at the plugin-relative path for the current architecture'],
  ['@cotal-ai/connector-codex/dist/host.js/pathToFileURL(privateCopy).href', 'private file copy of the Codex worker'],
  ['@cotal-ai/connector-codex/dist/host.js/devUrl', 'source-mode host-worker.ts beside the Codex host'],
  ['@cotal-ai/connector-opencode/dist/personal/index.js/pathToFileURL(join(dir,"current","plugin.js")).href', 'current local plugin beside the OpenCode loader'],
  ['@cotal-ai/connector-opencode/dist/plugin/shared-seat.mjs/new URL("./index.js",import.meta.url).href', 'adjacent OpenCode plugin for the shared seat'],
  ['@cotal-ai/connector-opencode/dist/shared/index.js/new URL("../plugin/index.js",import.meta.url).href', 'bundled OpenCode plugin for the shared server'],
  ['@cotal-ai/lang/dist/engine/worker-entry.js/module', 'host-provided workflow effect module'],
  ['@cotal-ai/lang/dist/engine/worker-entry.retained.js/module', 'host-provided workflow effect module in the bundled entry'],
  ['@cotal-ai/pi/dist/spawn-discovery.js/api.href', 'index.js file URL beside the real path of the process entry script'],
  ['@cotal-ai/seat/dist/peercred.js/path', 'shipped native binding path'],
  ['@cotal-ai/workspace/dist/darwin-process.js/fileURLToPath(path)', 'shipped native binding file URL'],
  ['@cotal-ai/workspace/dist/win32-process.js/fileURLToPath(path)', 'shipped native binding file URL'],
  ['@cotal-ai/workspace/dist/win32-process.js/copyVerifiedBinding(fileURLToPath(creationBindingUrl()), parent)', 'verified private copy of the shipped Windows native binding'],
  ['@cotal-ai/workspace/dist/extensions.js/name', 'declared peer of an operator-installed extension'],
  ['@cotal-ai/workspace/dist/materialize.js/pathToFileURL(resolveExtensionEntry(dir, meta)).href', 'operator-installed extension entry'],
]);

// The bundler numbers its aliases (import_node_path6), and the number changes with the bundle's imports.
// An alias whose module name itself ends in a digit (import_node_http2) loses that digit too, so such an entry would need this pattern narrowed; none exists today.
const withoutAliasNumber = expression => expression.replace(/\b(import_[A-Za-z_]+)\d+\b/g, '$1');
const CLASSIFIED_COMPUTED_LOADS = new Set([...COMPUTED_LOADS.keys()].map(withoutAliasNumber));

function isClassifiedComputedLoad(prefix, expression) {
  return CLASSIFIED_COMPUTED_LOADS.has(prefix + withoutAliasNumber(expression));
}

export function runtimeDependencyExemption(name, file, specifier) {
  if (name === '@cotal-ai/connector-jcode' && file === 'dist/index.js' && specifier === 'tsx')
    return 'The source-launch branch resolves the TypeScript loader; published dist selects host.js without evaluating that branch.';
  if (name === '@cotal-ai/connector-claude-code' && ['dist/saved-session-reader.mjs', 'dist/structured-session-reader.mjs'].includes(file) && specifier === 'claude-agent-sdk-files')
    return 'npm leaves this optional package out where it cannot reach a registry. The connector looks for it before it starts one of these readers.';
  return undefined;
}

export function auditPackage(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const dist = join(directory, 'dist');
  if (!existsSync(dist)) throw new Error(`${manifest.name}: dist is missing; build before auditing runtime dependencies`);
  const declared = new Set([manifest.name, ...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]);
  const violations = [], files = [], imports = [];
  const walk = path => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = join(path, entry.name);
      if (entry.isDirectory()) walk(name);
      else if (/\.(?:[cm]?js)$/.test(entry.name)) files.push(name);
    }
  };
  walk(dist);
  if (!files.length) throw new Error(`${manifest.name}: dist has no emitted JavaScript`);
  for (const file of files) for (const item of runtimeImports(readFileSync(file, 'utf8'), file)) {
    const builtFile = relative(directory, file).split(sep).join('/');
    if (item.expression) {
      const prefix = `${manifest.name}/${builtFile}/`;
      const key = prefix + item.expression;
      if (isClassifiedComputedLoad(prefix, item.expression)) continue;
      if (manifest.name === '@cotal-ai/web' && /^dist\/web\/assets\/controller-[A-Za-z0-9_-]+\.js$/.test(builtFile) && item.expression === 'e') continue; // Vite's browser-relative preload URL resolver.
      // The bundled broker selects one of the manifest's platform-specific optional dependencies.
      if (key === '@cotal-ai/cli/dist/lib/nats-bin.js/pkg' &&
          Object.keys(manifest.optionalDependencies ?? {}).some(name => name.startsWith('@eplightning/nats-server-'))) continue;
      // The bundled @1jehuang/jcode-sdk looks for its own platform program only when a launch names none, and
      // the connector always names the person's `jcode`, so that program is not a dependency.
      if (key === '@cotal-ai/connector-jcode/dist/host.js/`${packageName}/package.json`') continue;
      violations.push({ package: manifest.name, file: builtFile, ...item, specifier: item.expression, dependency: '<computed load requires classification>' });
      continue;
    }
    if (runtimeDependencyExemption(manifest.name, builtFile, item.specifier)) continue;
    const dependency = packageName(item.specifier);
    if (!dependency) continue;
    const row = { package: manifest.name, file: builtFile, ...item, dependency };
    imports.push(row);
    if (!declared.has(dependency)) violations.push(row);
  }
  return { name: manifest.name, files: files.length, imports, violations };
}

export function auditRepository(root) {
  const rows = JSON.parse(execFileSync('pnpm', ['list', '-r', '--depth', '-1', '--json'], { cwd: root, encoding: 'utf8' }));
  const packages = rows.filter(row => !JSON.parse(readFileSync(join(row.path, 'package.json'), 'utf8')).private);
  const fixed = JSON.parse(readFileSync(join(root, '.changeset/config.json'), 'utf8')).fixed.flat().sort();
  if (!packages.length || JSON.stringify(packages.map(row => row.name).sort()) !== JSON.stringify(fixed))
    throw new Error('published package census disagrees with the fixed release group');
  return packages.map(row => auditPackage(row.path));
}

if (isMainEntry(import.meta.url)) {
  const results = auditRepository(resolve(import.meta.dirname, '..'));
  const violations = results.flatMap(result => result.violations);
  if (process.argv.includes('--json')) console.log(JSON.stringify(results, null, 2));
  else {
    for (const row of violations) console.error(`${row.package} ${row.file}:${row.line}: ${row.specifier} is not declared in dependencies or peerDependencies`);
    console.log(`runtime dependencies: ${results.length} published packages, ${results.reduce((n, r) => n + r.files, 0)} built JavaScript files, ${violations.length} undeclared imports`);
  }
  process.exitCode = violations.length ? 1 : 0;
}
