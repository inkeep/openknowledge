import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewContent } from '@inkeep/openknowledge';
import { beforeEach, describe, expect, test } from 'vitest';

describe('previewContent — symlink traversal', () => {
  let root: string;
  let bulk: string;

  beforeEach(({ onTestFinished }) => {
    const temp = mkdtempSync(join(tmpdir(), 'ok-preview-symlinks-'));
    onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
    const dir = realpathSync(temp);
    root = join(dir, 'root');
    bulk = join(dir, 'bulk');
    mkdirSync(root);
    mkdirSync(bulk);
    writeFileSync(join(root, 'a.md'), '# a');
    for (let i = 0; i < 60; i += 1) {
      writeFileSync(join(bulk, `f${i}.md`), '');
    }
  });

  function linkDirectory(name: string): void {
    symlinkSync(bulk, join(root, name), process.platform === 'win32' ? 'junction' : 'dir');
  }

  test('counts files reached through a directory symlink', () => {
    linkDirectory('linked');
    expect(previewContent({ projectDir: root, contentDir: root }).totalCount).toBe(61);
  });

  test.each(['node_modules', '.git'])(
    'does not count through a directory symlink named %s',
    (excludedName) => {
      linkDirectory(excludedName);
      expect(previewContent({ projectDir: root, contentDir: root }).totalCount).toBe(1);
    },
  );

  test('counts a file symlink once alongside the linked directory', () => {
    linkDirectory('linked');
    symlinkSync(join(root, 'a.md'), join(root, 'alias.md'), 'file');
    expect(previewContent({ projectDir: root, contentDir: root }).totalCount).toBe(62);
  });
});
