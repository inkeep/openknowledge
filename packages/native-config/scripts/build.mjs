#!/usr/bin/env node

import { AssertionError } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LINUX_GNU_TARGETS = {
  arm64: 'aarch64-unknown-linux-gnu',
  x64: 'x86_64-unknown-linux-gnu',
};

export function resolveBuildArgs({ platform, arch, release }) {
  const args = ['build', '--platform'];
  if (release) args.push('--release');

  if (platform !== 'linux') return args;

  const target = LINUX_GNU_TARGETS[arch];
  if (target == null) throw new Error(`Unsupported Linux architecture: ${arch}`);

  args.push('--target', target, '--use-napi-cross');
  return args;
}

const root = fileURLToPath(new URL('../', import.meta.url));
const outputs = ['index.js', 'native-config.linux-x64-gnu.node'];

function buildKey(args, cliManifest) {
  const { version } = JSON.parse(readFileSync(cliManifest, 'utf8'));
  const { inputs } = JSON.parse(readFileSync(join(root, 'turbo.json'), 'utf8')).tasks.build;
  const files = [];
  function collect(path) {
    const entry = statSync(join(root, path), { throwIfNoEntry: false });
    if (!entry) return;
    if (entry.isDirectory()) {
      for (const name of readdirSync(join(root, path)).sort()) collect(join(path, name));
    } else {
      files.push([path, hash('sha256', readFileSync(join(root, path)))]);
    }
  }
  for (const input of ['turbo.json', ...inputs]) {
    const path = input.replace(/^\$TURBO_ROOT\$\//, '../../').replace(/\/\*\*(?:\/\*\.rs)?$/, '');
    if (!/^[a-zA-Z0-9._/-]+$/.test(path))
      throw new Error(`Unsupported native build input: ${input}`);
    collect(path);
  }
  return hash('sha256', JSON.stringify([args, version, process.env.HOME, files]));
}

function checksum(directory, key) {
  const digests = outputs.map((file) => hash('sha256', readFileSync(join(directory, file))));
  return hash('sha256', JSON.stringify([key, ...digests]));
}

function probe(directory) {
  execFileSync(
    process.execPath,
    [
      '-e',
      "if (JSON.parse(require('./index.js').parseTomlToJson('probe = 1')).probe !== 1) throw Error('TOML probe failed')",
    ],
    { cwd: directory, env: {}, timeout: 10_000, killSignal: 'SIGKILL' },
  );
}

function copyPrebuild(directory, key, output) {
  for (const file of outputs) copyFileSync(join(directory, key, file), join(output, file));
  if (checksum(output, key) !== readFileSync(join(directory, key, 'sha256'), 'utf8')) {
    throw new Error('checksum mismatch');
  }
  probe(output);
  for (const file of outputs) renameSync(join(output, file), join(root, file));
}

function run() {
  const require = createRequire(import.meta.url);
  const cliManifest = require.resolve('@napi-rs/cli/package.json');
  const cliPath = join(dirname(cliManifest), 'dist', 'cli.js');
  const args = resolveBuildArgs({
    platform: process.platform,
    arch: process.arch,
    release: process.argv.includes('--release'),
  });
  const directory = process.env.OK_NATIVE_CONFIG_PREBUILDS;
  const save = process.argv.includes('--save-prebuild');
  const copyOnly = process.argv.includes('--copy-only');
  const writeTypes = process.argv.includes('--write-types');
  const eligible =
    directory && process.platform === 'linux' && process.arch === 'x64' && !writeTypes;
  const key = eligible && buildKey(args, cliManifest);
  if (save && !key)
    throw new Error('Saving a prebuild requires a Linux x64 build and OK_NATIVE_CONFIG_PREBUILDS');
  const parent = save ? directory : join(root, 'target');
  mkdirSync(parent, { recursive: true });
  const output = mkdtempSync(join(parent, 'build-'));
  try {
    if (key && !save) {
      try {
        copyPrebuild(directory, key, output);
        process.stdout.write(`native-config: copied prebuild ${key}\n`);
        return;
      } catch (error) {
        if (!copyOnly) {
          const reason = error.code === 'ENOENT' ? 'missing' : error.message.split('\n')[0];
          process.stdout.write(`native-config: compiling, no usable prebuild ${key} (${reason})\n`);
        }
      }
    }
    if (copyOnly) {
      if (!directory) {
        process.stdout.write('native-config: compiling, no prebuild directory on this runner\n');
      }
      process.exitCode = 1;
      return;
    }
    const generatedPath = join(output, 'index.d.ts');
    const destination = save ? ['--output-dir', output] : ['--dts', relative(root, generatedPath)];
    const result = spawnSync(process.execPath, [cliPath, ...args, ...destination], {
      cwd: root,
      stdio: 'inherit',
    });
    if (result.error != null) throw result.error;
    if (result.signal != null) throw new Error(`napi build terminated by ${result.signal}`);
    process.exitCode = result.status ?? 1;
    if (process.exitCode !== 0) return;

    const generated = readFileSync(generatedPath);
    if (generated.length === 0) {
      process.stderr.write('NOT-RUN: napi build produced empty declarations.\n');
      process.exitCode = 77;
      return;
    }
    if (writeTypes) {
      renameSync(generatedPath, join(root, 'index.d.ts'));
      process.stdout.write(`Generated index.d.ts (${generated.length} bytes).\n`);
      return;
    }
    const committed = readFileSync(join(root, 'index.d.ts'));
    if (!generated.equals(committed)) {
      process.stderr.write('index.d.ts differs from the declarations generated by napi build.\n');
      process.stderr.write(
        'Regenerate it with pnpm --filter @inkeep/openknowledge-native-config run generate:types. See packages/native-config/README.md.\n',
      );
      process.stderr.write(
        `${
          new AssertionError({
            actual: generated.toString('utf8'),
            expected: committed.toString('utf8'),
            operator: 'strictEqual',
          }).message
        }\n`,
      );
      process.exitCode = 1;
    } else {
      if (save) {
        if (buildKey(args, cliManifest) !== key) throw new Error('Build inputs changed');
        rmSync(generatedPath);
        writeFileSync(join(output, 'sha256'), checksum(output, key));
        probe(output);
        renameSync(output, join(directory, key));
        process.stdout.write(`native-config: saved prebuild ${key}\n`);
      }
      process.stdout.write(
        `index.d.ts matches the generated declarations (${generated.length} bytes).\n`,
      );
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run();
  } catch (error) {
    process.stderr.write(`NOT-RUN: native-config declaration check: ${error.message}\n`);
    process.exitCode = 77;
  }
}
