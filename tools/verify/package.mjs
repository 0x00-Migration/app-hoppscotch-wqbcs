#!/usr/bin/env node
/**
 * Checks a built package (`.acde/`) before it is installed on a clean machine.
 *
 * Every assertion here stands for a failure that actually happened once and was
 * only visible at run time:
 *
 *   - the SPA's module scripts have to be files inside the package (the runtime
 *     refuses `module http://acde.local/assets/… is not a local file`), so the
 *     web build must be shipped through the manifest's `public` mapping and each
 *     `<script type="module" src>` in the shell must resolve to a packaged file;
 *   - the backend, the database schema and the PostgreSQL binaries have to be in
 *     the package, or the first start fails on a machine that has no build tree;
 *   - no path may be absolute: the package is unpacked somewhere else.
 *
 * Usage: node tools/verify/package.mjs [--out .acde]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const outArg = args.indexOf('--out');
const outDir = resolve(outArg === -1 ? '.acde' : args[outArg + 1]);

const problems = [];
const notes = [];

function fail(message) {
  problems.push(message);
}

function ok(message) {
  notes.push(message);
}

if (!existsSync(join(outDir, 'package.json'))) {
  console.error(`no package at ${outDir}: run acdev build first`);
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(outDir, 'package.json'), 'utf8'));
const app = manifest.acde?.apps?.[0];

if (!app) fail('the manifest has no app');
else {
  if (app.id !== 'hoppscotch') fail(`the app id is ${app.id}, expected hoppscotch`);
  if (!app.multiple) fail('the app must allow several windows at once');
  if (!app.backend?.entry) fail('the manifest has no backend entry');
  else {
    const entry = join(outDir, app.backend.entry.replace(/^\/app\/hoppscotch\//, ''));
    if (!existsSync(entry)) fail(`the backend entry is missing: ${app.backend.entry}`);
    else ok(`backend entry ${app.backend.entry}`);
  }

  const mount = app.entry.replace(/\/$/, '');
  const assets = manifest.acde.assets ?? {};
  const webDirs = assets[`${mount}/`] ?? [];
  if (webDirs.length === 0) fail(`no assets are mapped to ${mount}/ — the page cannot load its scripts`);
  else ok(`page files mapped to ${mount}/: ${webDirs.join(', ')}`);
}

/** The shell must exist and every module script it names must be packaged. */
const shellPath = join(outDir, 'web', 'index.html');
if (!existsSync(shellPath)) fail('web/index.html is missing from the package');
else {
  const shell = readFileSync(shellPath, 'utf8');
  const scripts = [...shell.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  if (scripts.length === 0) fail('the shell names no script, so the SPA never starts');
  for (const src of scripts) {
    if (!src.startsWith('/')) {
      fail(`the shell names a script that is not rooted at the app origin: ${src}`);
      continue;
    }
    const file = join(outDir, 'web', src.replace(/^\//, ''));
    if (!existsSync(file)) fail(`the shell names ${src}, which is not in the package`);
  }
  ok(`the shell names ${scripts.length} script(s), all packaged`);
}

for (const [label, path] of [
  ['database schema', join(outDir, 'backend', 'vendor', 'db', 'schema.sql')],
  ['PostgreSQL server', join(outDir, 'backend', 'vendor', 'pg', 'linux-x64', 'bin', 'postgres')],
  ['argon2 sidecar', join(outDir, 'backend', 'vendor', 'app', 'node_modules', 'argon2', 'package.json')],
]) {
  if (!existsSync(path)) fail(`${label} is missing: ${path}`);
  else ok(`${label} present`);
}

/** Nothing in the package may point at the machine it was built on. */
const needles = [process.cwd(), '/home/user/Doubao', '/tmp/bunx'];
function walk(dir, seen = 0) {
  if (seen > 6) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'pg' || entry.name === 'web') continue;
      walk(path, seen + 1);
      continue;
    }
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.json')) continue;
    if (statSync(path).size > 4e6) continue;
    const text = readFileSync(path, 'utf8');
    for (const needle of needles) {
      if (text.includes(needle)) fail(`${path.replace(outDir, '.acde')} mentions the build machine: ${needle}`);
    }
  }
}
walk(outDir);

for (const line of notes) console.log(`ok   ${line}`);
for (const line of problems) console.error(`FAIL ${line}`);

if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s) in ${outDir}`);
  process.exit(1);
}

console.log(`\n${outDir} looks installable`);