import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildTargetPlatform, sqliteBuildArches } from './sqlite-build-targets.mjs';

const headers = resolve(dirname(process.execPath), '../include/node');
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function clang(args) {
  if (!existsSync(join(headers, 'node_api.h'))) {
    throw new Error(`Cannot build macOS Spaces without Node headers in ${headers}`);
  }
  execFileSync('/usr/bin/xcrun', ['clang++', ...args], { stdio: 'inherit' });
}

export function prepareMacosSpaces(
  args,
  { root = resolve(import.meta.dirname, '..'), host = process, compile = clang } = {},
) {
  if (buildTargetPlatform(args, host) !== 'darwin') return;
  const arches = sqliteBuildArches(args, host);
  const source = join(root, 'native/macos-spaces/macos_spaces.mm');
  const cache = join(root, 'build/macos-spaces-cache');
  const manifest = join(cache, 'manifest.json');
  const output = join(root, 'out/native/macos-spaces.node');
  const flags = [
    '-std=c++17',
    '-fobjc-arc',
    '-fno-modules',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-DNAPI_VERSION=8',
    '-mmacosx-version-min=13.0',
    ...arches.flatMap((arch) => ['-arch', arch === 'x64' ? 'x86_64' : arch]),
    '-framework',
    'Cocoa',
    '-framework',
    'CoreGraphics',
  ];
  const sourceSha256 = digest(source);
  const record = (file) => JSON.stringify({ sourceSha256, flags, outputSha256: digest(file) });
  if (
    existsSync(output) &&
    existsSync(manifest) &&
    statSync(source).mtimeMs <= statSync(output).mtimeMs &&
    readFileSync(manifest, 'utf8') === record(output)
  )
    return;

  mkdirSync(cache, { recursive: true });
  mkdirSync(dirname(output), { recursive: true });
  const staging = mkdtempSync(join(cache, 'compile-'));
  try {
    const binary = join(staging, 'macos-spaces.node');
    compile([...flags, '-I', headers, source, '-o', binary]);
    const stamp = join(staging, 'manifest.json');
    writeFileSync(stamp, record(binary));
    renameSync(binary, output);
    renameSync(stamp, manifest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) prepareMacosSpaces(process.argv.slice(2));
