import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../../../test-support/work-growth.vitest.test-helper.ts';
import type { FolderNode } from '../../storage/providers.ts';
import { runBrainCommand } from '../brain-shell.ts';
import { memoryStore } from '../crdt-fs.test-helper.ts';
import { linkTargetsKey } from '../exec-report.ts';
import { stagedAdvice } from './write-advice.ts';

test('preparing advice for a folder of files takes work in proportion to the files', async () => {
  const { changes } = await runBrainCommand({
    store: memoryStore({}),
    command: 'printf hi > new.md',
  });
  if (changes === undefined) throw new Error('the command staged nothing');
  const counts = { small: 2_000, large: 32_000 };
  const prepare = (count: number) => {
    const folders: FolderNode[] = [
      {
        path: 'img',
        childFolders: [],
        docs: [],
        assets: Array.from({ length: count }, (_, index) => ({
          path: `img/f${index}.png`,
          ext: 'png',
          byteLength: 1,
          updatedAt: 0,
          contentModifiedAt: 0,
        })),
      },
    ];
    const advice = () => stagedAdvice({ catalog: [], folders }, changes);
    expect(advice().linkTargetsKey).toBe(
      linkTargetsKey({
        folderGraph: () => folders,
        catalogSnapshot: () => [{ path: storedDocumentPath('new.md') }],
      }),
    );
    return advice;
  };
  const step = counts.large / counts.small;
  const growth = cpuTimeGrowth(prepare(counts.small), prepare(counts.large), step);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
