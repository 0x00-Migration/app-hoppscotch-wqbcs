#!/usr/bin/env node
/**
 * Builds the NestJS backend into the single ES module that vendor/app ships.
 *
 * Steps, in order:
 *   1. rewrite the absolute `require("src/...")` paths the compiler leaves in
 *      dist, so bun resolves them relative to the file;
 *   2. bundle dist/src/main.js with bun, keeping the native/optional packages
 *      external;
 *   3. copy main.js, the mailer templates and the runtime sidecars into
 *      vendor/app.
 *
 * The sidecars are the packages that stay external at runtime and cannot be
 * bundled: argon2 (prebuilt native addon, used by the local login) and
 * @css-inline/css-inline (native addon, loaded while Nest builds the mailer
 * adapter). They are resolved from the backend's own dependency tree, so the
 * versions always match the lockfile.
 *
 * Usage: node tools/bundle-backend.mjs   (run after `pnpm build` in the backend)
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const backend = join(root, 'upstream', 'packages', 'hoppscotch-backend');
const outDir = join(root, '.dev', 'bundle', 'out');
const target = join(root, 'vendor', 'app');

const EXTERNALS = [
  'argon2',
  'pg-native',
  '@css-inline/css-inline',
  '@apollo/gateway',
  '@apollo/subgraph',
  '@as-integrations/fastify',
  '@mikro-orm/core',
  '@nestjs/microservices',
  '@nestjs/mongoose',
  '@nestjs/sequelize',
  '@nestjs/typeorm',
  '@nestjs/websockets',
  'ts-morph',
];

/** Packages that must sit next to main.js at runtime, with their own deps. */
const SIDECARS = [
  'argon2',
  'node-gyp-build',
  '@phc/format',
  '@css-inline/css-inline',
  '@css-inline/css-inline-linux-x64-gnu',
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with ${result.status}`);
  }
}

function packageDir(name) {
  // 1. resolve the way the built bundle will: from the backend package
  try {
    const requireFromBackend = createRequire(join(backend, 'dist', 'src', 'main.js'));
    const entry = requireFromBackend.resolve(name);
    return findPackageRoot(entry, name);
  } catch {
    // fall through to the pnpm store layout
  }

  // 2. pnpm keeps every version under node_modules/.pnpm; pick the newest match
  const store = join(root, 'upstream', 'node_modules', '.pnpm');
  const prefix = name.replace('/', '+') + '@';
  if (existsSync(store)) {
    const candidates = readdirSync(store)
      .filter((entry) => entry.startsWith(prefix))
      .sort()
      .reverse();

    for (const candidate of candidates) {
      const dir = join(store, candidate, 'node_modules', name);
      if (existsSync(dir)) return dir;
    }
  }

  throw new Error(`could not locate the package ${name}`);
}

function findPackageRoot(entry, name) {
  let dir = entry;
  while (dir !== dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
        if (pkg.name === name) return dir;
      } catch {
        // keep walking up
      }
    }
    dir = dirname(dir);
  }
  throw new Error(`${name} was resolved but its package.json could not be found`);
}

function copySidecar(name) {
  const from = packageDir(name);
  const to = join(target, 'node_modules', name);
  // A previous run may still have the native addon mapped (e.g. the app is
  // running); deleting is best-effort because the copy below overwrites anyway.
  try {
    rmSync(to, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`could not clean ${to}: ${error.code ?? error.message}`);
  }
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, dereference: true });
  console.log(`sidecar ${name} -> ${to}`);
}

function main() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  run(process.execPath, [join(root, 'tools', 'rewrite-absolute-requires.mjs'), join(backend, 'dist')], {
    cwd: backend,
  });

  run(
    'bun',
    [
      'build',
      join('dist', 'src', 'main.js'),
      '--target=node',
      // ESM keeps every module in its own scope: bundling the CommonJS output
      // as CJS flattens all modules into one scope, and bun then renames the
      // classes that collide (`class User` becomes `class User2`). Those names
      // end up in the GraphQL schema, so the API would answer with types called
      // `User2` and `CreateMockServerInput2`.
      '--format=esm',
      `--outdir=${outDir}`,
      ...EXTERNALS.map((name) => `--external=${name}`),
    ],
    { cwd: backend },
  );

  mkdirSync(target, { recursive: true });
  cpSync(join(outDir, 'main.js'), join(target, 'main.js'));
  // `nest build` emits templates under dist/src, and the package's postbuild
  // hook also copies them to dist/mailer; accept either layout.
  const templates = [
    join(backend, 'dist', 'mailer', 'templates'),
    join(backend, 'dist', 'src', 'mailer', 'templates'),
  ].find((dir) => existsSync(dir));
  if (!templates) throw new Error('mailer templates were not built');
  cpSync(templates, join(target, 'templates'), { recursive: true });

  for (const name of SIDECARS) copySidecar(name);

  console.log(`backend bundle -> ${target}`);
}

main();