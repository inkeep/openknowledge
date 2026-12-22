import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { recordWindowsKeyring, verifyWindowsKeyring } from './prepare-windows-keyring.mjs';

const { version } = JSON.parse(
  readFileSync(join(import.meta.dirname, 'windows-keyring-source.json'), 'utf8'),
);
const machines = { x64: 0x8664, arm64: 0xaa64 };
const binding = (stage, cpu) =>
  join(stage, `keyring-win32-${cpu}-msvc`, `keyring.win32-${cpu}-msvc.node`);

function image(machine, payload = '.dep-v0') {
  const bytes = Buffer.alloc(0x100);
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(0x4550, 0x80);
  bytes.writeUInt16LE(machine, 0x84);
  bytes.write(payload, 0xc0);
  return bytes;
}

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writePackage(workspace, name, packageVersion = version) {
  write(
    join(workspace, 'node_modules', name, 'package.json'),
    JSON.stringify({ name, version: packageVersion }),
  );
}

function prepared() {
  const root = mkdtempSync(join(tmpdir(), 'ok-keyring-stage-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const paths = { workspace: join(root, 'workspace'), stage: join(root, 'stage') };
  writePackage(paths.workspace, '@napi-rs/keyring');
  for (const [cpu, machine] of Object.entries(machines)) {
    writePackage(paths.workspace, `@napi-rs/keyring-win32-${cpu}-msvc`);
    write(binding(paths.stage, cpu), image(machine));
  }
  recordWindowsKeyring(paths.stage);
  return paths;
}

const recovery = /missing or stale.*prepare:platform-natives/;

test('accepts the staged bindings it recorded', () => {
  expect(() => verifyWindowsKeyring(prepared())).not.toThrow();
});

test('rejects a staged binding whose bytes changed after it was recorded', () => {
  const paths = prepared();
  const bytes = readFileSync(binding(paths.stage, 'arm64'));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(binding(paths.stage, 'arm64'), bytes);
  expect(() => verifyWindowsKeyring(paths)).toThrow(recovery);
});

test('rejects a stage recorded from another source revision', () => {
  const paths = prepared();
  const path = join(paths.stage, 'manifest.json');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...record, revision: '0'.repeat(40) }));
  expect(() => verifyWindowsKeyring(paths)).toThrow(recovery);
});

test('says how to prepare a checkout that has no staged bindings', () => {
  const paths = prepared();
  rmSync(paths.stage, { recursive: true });
  expect(() => verifyWindowsKeyring(paths)).toThrow(recovery);
});

test('refuses to record a binding built without its dependency list', () => {
  const { stage } = prepared();
  writeFileSync(binding(stage, 'x64'), image(machines.x64, ''));
  expect(() => recordWindowsKeyring(stage)).toThrow(/x64 has no embedded dependency list/);
});

test('rejects an installed keyring at a version the pinned source does not match', () => {
  const paths = prepared();
  writePackage(paths.workspace, '@napi-rs/keyring', '0.0.0');
  expect(() => verifyWindowsKeyring(paths)).toThrow(/Check the Windows keyring source pin/);
});
