import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { prepareMacosSpaces } from '../../scripts/prepare-macos-spaces.mjs';

test('stages only the requested Mac architecture and repairs missing, stale or damaged output', ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-spaces-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'native/macos-spaces/macos_spaces.mm');
  const binary = join(root, 'out/native/macos-spaces.node');
  const host = { platform: 'darwin', arch: 'arm64' };
  let builds = 0;
  const compile = (args) => {
    const arch = args[args.indexOf('-arch') + 1];
    writeFileSync(
      args[args.indexOf('-o') + 1],
      [arch, readFileSync(source, 'utf8'), ++builds].join(':'),
    );
  };
  const prepare = (...args) => prepareMacosSpaces(args, { root, host, compile });
  prepare('--win', '--x64');
  prepare('--linux', '--arm64');
  expect(builds).toBe(0);
  mkdirSync(join(root, 'native/macos-spaces'), { recursive: true });
  writeFileSync(source, 'v1');
  prepare();
  expect(readFileSync(binary, 'utf8')).toBe('arm64:v1:1');
  prepare('--mac', '--arm64');
  expect(builds).toBe(1);
  prepare('--mac', '--x64');
  expect(readFileSync(binary, 'utf8')).toBe('x86_64:v1:2');
  writeFileSync(source, 'v2');
  prepare('--mac', '--x64');
  expect(readFileSync(binary, 'utf8')).toBe('x86_64:v2:3');
  writeFileSync(binary, 'damaged');
  prepare('--mac', '--x64');
  expect(readFileSync(binary, 'utf8')).toBe('x86_64:v2:4');
  rmSync(binary);
  prepare('--mac', '--x64');
  expect(readFileSync(binary, 'utf8')).toBe('x86_64:v2:5');
});
