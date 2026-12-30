import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { expect, onTestFinished, test } from 'vitest';
import { STAYS_LOCAL_PATH_LIMIT, scanFolderForCloud, staysLocalItem } from './cloud-scan.ts';

test('a stays-local case lists up to the path limit in order and counts every path by top folder', () => {
  const paths = [
    ...Array.from(
      { length: 150 },
      (_, index) => `node_modules/pkg-${String(index).padStart(3, '0')}/README.md`,
    ),
    ...Array.from(
      { length: 100 },
      (_, index) => `archive/note-${String(index).padStart(3, '0')}.md`,
    ),
    'top.md',
  ].reverse();

  const [item] = staysLocalItem('ignored-document', paths);

  expect(item?.count).toBe(251);
  expect(item?.examples).toHaveLength(STAYS_LOCAL_PATH_LIMIT);
  expect(item?.examples).toEqual([...paths].sort().slice(0, STAYS_LOCAL_PATH_LIMIT));
  expect(item?.folders).toEqual([
    { folder: 'archive', count: 100 },
    { folder: 'node_modules', count: 150 },
    { folder: '', count: 1 },
  ]);
});

test('a stays-local case with only a count lists no paths or folders, and an empty case is left out', () => {
  expect(staysLocalItem('agent-conversations', [], 4)).toEqual([
    { kind: 'agent-conversations', count: 4, examples: [], folders: [] },
  ]);
  expect(staysLocalItem('secret-file', [])).toEqual([]);
});

test.each([
  { root: '.config', withheld: 'gcloud', moved: 'other/notes.md' },
  { root: 'AppData', withheld: 'Roaming/gcloud', moved: 'Local/notes.md' },
])(
  'the review for moving $root to the cloud lists its $withheld folder as staying local',
  async (tool) => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-scan-stays-local-')));
    onTestFinished(() => rm(parent, { recursive: true, force: true }));
    const root = join(parent, tool.root);
    for (const relPath of [`${tool.withheld}/credentials.db`, tool.moved]) {
      await mkdir(dirname(join(root, relPath)), { recursive: true });
      await writeFile(join(root, relPath), 'synthetic');
    }

    const scan = await scanFolderForCloud(root, {
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
      projectDir: root,
    });

    expect(scan.secrets).toEqual([tool.withheld]);
    expect(scan.documents).toEqual([tool.moved]);
    expect(scan.attachments).toEqual([]);
  },
);
