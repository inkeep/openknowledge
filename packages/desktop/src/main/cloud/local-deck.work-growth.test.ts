import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { SlidePreviewSource } from '@inkeep/openknowledge-core/slides-preview';
import { expect, test } from 'vitest';
import { countVisitedElements } from '../../../../../test-support/work-growth.vitest.test-helper.ts';
import { LocalSlidesRuntime } from './local-deck.ts';
import { liveProcess, silentDeckChecks } from './slidev-process.test-helper.ts';

function deckWithLabels(count: number): SlidePreviewSource {
  const definitions = Array.from({ length: count }, (_, index) => `[label${index}]: other.png\n`);
  return {
    projectId: randomUUID(),
    docId: randomUUID(),
    epoch: randomUUID(),
    seq: 0,
    name: storedDocumentPath('folder/deck.md'),
    content: `---\nslides: true\n---\n![Photo][photo] ${'[text] '.repeat(count)}\n\n---\n\n![Own][own]\n\n[own]: photo.png\n\n---\n\n[photo]: photo.png\n${definitions.join('')}`,
    assets: [
      {
        path: '/assets/photo.png',
        references: ['photo.png'],
        mediaType: 'image/png',
        base64: 'eA==',
      },
    ],
  };
}

async function projectDeck(deck: SlidePreviewSource): Promise<string> {
  let projected = '';
  const runtime = await LocalSlidesRuntime.start(
    deck,
    async (entry) => {
      projected = await readFile(entry, 'utf8');
      return { port: 12345, process: liveProcess(silentDeckChecks) };
    },
    undefined,
    { admit: async () => deck, dispose: () => undefined },
  );
  await runtime.stop();
  return projected;
}

test('projecting a deck keeps label lookups subquadratic in its labels and closing brackets', async () => {
  const measure = async (count: number) => {
    let projected = '';
    const visited = await countVisitedElements(async () => {
      projected = await projectDeck(deckWithLabels(count));
    });
    expect(projected).toContain(`![Photo](/deck/folder/photo.png) ${'[text] '.repeat(count)}\n`);
    expect(projected).toContain('![Own](/deck/folder/photo.png)');
    return visited;
  };
  const small = await measure(50);
  const large = await measure(400);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((400 / 50) ** 1.5);
});
