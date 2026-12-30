import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { subscribeNativeFolderChanges } from '../../server/src/native-folder-changes.ts';
import { bootFolderHostRig, writeAsAgent } from './folder-host-rig.test-helper.ts';

vi.mock(import('../../server/src/native-folder-changes.ts'), { spy: true });

const pages = Array.from({ length: 8 }, (_, n) => `page-${n}`);

test.for(['delete', 'rename'])(
  'the folder host takes in every %s immediately after saving a page',
  async (change, { onTestFinished }) => {
    const rig = await bootFolderHostRig(
      Object.fromEntries(pages.map((page) => [`${page}.md`, `# ${page}\n`])),
    );
    onTestFinished(() => rig.close());
    const { host, folder } = rig;
    await host.opening;
    expect(subscribeNativeFolderChanges).toHaveResolvedWith(
      expect.objectContaining({ close: expect.any(Function) }),
    );

    const { changeSignal, docRegistry } = host.localBrain.storage;
    const listed = () => [...docRegistry.list()].sort();
    const originals = pages.map((page) => `${page}.md`);
    expect(listed()).toEqual(originals);
    const removed = new Set<string>();
    onTestFinished(
      changeSignal.subscribe(() => {
        const current = new Set<string>(listed());
        for (const name of originals) if (!current.has(name)) removed.add(name);
      }),
    );

    for (const page of pages) {
      const path = join(folder, `${page}.md`);
      const saved = `# ${page}\n\nSaved.\n`;
      expect(await writeAsAgent(host, page, saved)).toEqual({ outcome: 'applied', saved: true });
      expect(readFileSync(path, 'utf8')).toBe(saved);
      if (change === 'delete') unlinkSync(path);
      else renameSync(path, join(folder, `moved-${page}.md`));
    }

    const expected = change === 'delete' ? [] : pages.map((page) => `moved-${page}.md`);
    await expect.poll(listed, { timeout: 15_000 }).toEqual(expected);
    expect([...removed].sort()).toEqual(originals);
    expect([...changeSignal.getIndex()].map(([name]) => name).sort()).toEqual(expected);
  },
);
