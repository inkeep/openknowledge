import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, folderBindingsRegistryPath } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import { localFolderSyncRefusal } from './local-folder-sync.ts';

test('opening a local brain refuses an unreadable list of this installation’s synced folders', ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'folder-refusal-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, 'Documents');
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.stable, home);
  mkdirSync(folder);
  mkdirSync(paths.dataDir, { recursive: true });
  const registry = folderBindingsRegistryPath(paths.dataDir);
  writeFileSync(registry, '{}');
  expect(localFolderSyncRefusal(folder, 'stable', paths, () => {})).toBe(
    `Folder sync's list at ${registry} cannot be read: missing bindings`,
  );
});
