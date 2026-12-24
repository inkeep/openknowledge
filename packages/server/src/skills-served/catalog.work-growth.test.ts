import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { memoryStore } from '../bash/crdt-fs.test-helper.ts';
import { skillFolders } from './catalog.ts';

const catalogSource = new URL('./catalog.ts', import.meta.url).href;
const FOLDER = '.claude/skills/pdf';

test('grouping a skill folder takes work in proportion to its documents and files', async () => {
  const measureWork = await startWorkProfiler(Session, (url) => url === catalogSource);
  const measure = async (count: number) => {
    const numbered = (name: (index: string) => string) =>
      Array.from({ length: count }, (_, index) => name(String(index).padStart(4, '0')));
    const documents = numbered((index) => `${FOLDER}/references/${index}.md`);
    const files = numbered((index) => `${FOLDER}/assets/${index}.png`);
    const { registry } = memoryStore(
      Object.fromEntries([`${FOLDER}/SKILL.md`, ...documents].map((path) => [path, '# Page\n'])),
      [],
      {
        assets: Object.fromEntries(
          files.map((path) => [path, { byteLength: 1, contentType: 'image/png' }]),
        ),
      },
    );
    const snapshot = registry.catalogSnapshot();
    const folders = registry.folderGraph();
    const { result, work } = await measureWork(() => skillFolders(snapshot, folders));
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ path: FOLDER, hasBinaryAsset: true, hasPendingAsset: false });
    expect(result[0]?.files).toEqual([`${FOLDER}/SKILL.md`, ...documents]);
    expect(result[0]?.assets.map(({ path }) => path)).toEqual(files);
    return work;
  };

  const small = await measure(64);
  const large = await measure(1_024);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((1_024 / 64) ** 1.5);
});
