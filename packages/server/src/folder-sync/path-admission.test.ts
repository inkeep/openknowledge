import type { FolderSyncOperation } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { pathRefusal } from './path-admission.ts';

const registry = { linkRefusalAfter: () => undefined };

const ASSET_CONTENT = {
  digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  length: 16,
  contentType: 'application/octet-stream',
} as const;

const GUARD_EXPECTED = { kind: 'snapshot' as const, version: 'v1' };

function assetUpdate(path: string): FolderSyncOperation {
  return {
    operationId: 'op-update',
    dependsOn: [],
    kind: 'asset_update',
    path,
    item: {
      resource: { kind: 'asset', itemId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01' },
      expected: GUARD_EXPECTED,
    },
    content: ASSET_CONTENT,
    guards: [],
  };
}

function assetCreate(path: string): FolderSyncOperation {
  return {
    operationId: 'op-create',
    dependsOn: [],
    kind: 'asset_create',
    path,
    destination: {
      resource: { kind: 'path', path, parent: { kind: 'root' } },
      predicate: 'absent',
      expected: GUARD_EXPECTED,
    },
    effects: { createsFolders: [] },
    content: ASSET_CONTENT,
    guards: [],
  };
}

function assetRename(fromPath: string, toPath: string): FolderSyncOperation {
  return {
    operationId: 'op-rename',
    dependsOn: [],
    kind: 'asset_rename',
    fromPath,
    toPath,
    item: {
      resource: { kind: 'asset', itemId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01' },
      expected: GUARD_EXPECTED,
    },
    destination: {
      resource: { kind: 'path', path: toPath, parent: { kind: 'root' } },
      predicate: 'absent',
      expected: GUARD_EXPECTED,
    },
    effects: { createsFolders: [] },
    guards: [],
  };
}

describe('pathRefusal', () => {
  test.each([
    'key.p8',
    '.bash_history',
    'keys/.azure/token.bin',
    'server.key.sync-conflict-20260101-000000-a',
  ])(
    'allows asset_update on newly protected path %s so older clients do not retry-loop',
    (path) => {
      expect(pathRefusal(registry, assetUpdate(path), 'bin')).toBeUndefined();
    },
  );

  test.each(['id_rsa', 'server.p12', '.env', '.ssh/token.bin'])(
    'still refuses asset_update on legacy protected path %s',
    (path) => {
      expect(pathRefusal(registry, assetUpdate(path), 'bin')).toEqual({ reason: 'invalid_name' });
    },
  );

  test.each(['key.p8', '.bash_history', 'keys/.azure/token.bin'])(
    'refuses asset_create on protected path %s',
    (path) => {
      expect(pathRefusal(registry, assetCreate(path), 'bin')).toEqual({ reason: 'invalid_name' });
    },
  );

  test('still refuses replacing a zip-only .key asset with non-zip bytes, while allowing zip replacement', () => {
    expect(pathRefusal(registry, assetUpdate('slides/deck.key'), 'txt')).toEqual({
      reason: 'invalid_name',
    });
    expect(pathRefusal(registry, assetUpdate('slides/deck.key'), 'key')).toBeUndefined();
  });

  test('refuses renaming a normal asset into a protected path while allowing moves between protected paths', () => {
    expect(pathRefusal(registry, assetRename('notes.bin', 'key.p8'), 'bin')).toEqual({
      reason: 'invalid_name',
    });
    expect(
      pathRefusal(registry, assetRename('keys/key.p8', 'old-keys/key.p8'), 'bin'),
    ).toBeUndefined();
  });
});
