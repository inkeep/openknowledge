import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocumentEditorKind } from '../../src/components/document-editor-kind';
import { acpCatalogBody, expect, test, toggleMode } from './_helpers';

const END = 'THE-END';
const lines = (line: (n: number) => string) => Array.from({ length: 300 }, (_, n) => line(n));
const TEXT_LINE = '.editor-doc-scroll .cm-content .cm-line';
const EDITORS = {
  markdown: {
    body: [...lines((n) => `Paragraph ${n}.`), END].join('\n\n'),
    file: 'md',
    end: '.editor-doc-scroll .ProseMirror > p',
  },
  text: {
    body: [...lines((n) => `export const l${n} = ${n};`), `// ${END}`].join('\n'),
    file: 'ts',
    end: TEXT_LINE,
  },
  mermaid: {
    body: ['graph TD', ...lines((n) => `  n${n} --> n${n + 1}`), `  %% ${END}`].join('\n'),
    file: 'mmd',
    end: TEXT_LINE,
    source: true,
  },
  excalidraw: {
    body: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} }),
    file: 'excalidraw',
    end: '.layer-ui__wrapper__footer button',
  },
} satisfies Record<DocumentEditorKind, { body: string; file: string; end: string; source?: true }>;

for (const [kind, editor] of Object.entries(EDITORS))
  test(`the end of a ${kind} page scrolls clear of the Ask AI card`, async ({
    page,
    workerServer,
  }) => {
    await page.route('**/v1/local/agents/catalog', (route) =>
      route.fulfill({ json: acpCatalogBody([]) }),
    );
    const name = `composer-room-${randomUUID().slice(0, 8)}.${editor.file}`;
    const path = join(workerServer.contentDir, name);
    writeFileSync(path, editor.body, 'utf-8');
    try {
      await page.goto(`/#/${name}`);
      await expect(page.getByTestId('bottom-composer')).toBeVisible({ timeout: 30_000 });
      if ('source' in editor) await toggleMode(page, 'source');
      const text = kind === 'excalidraw' ? '' : END;
      const clearance = () =>
        page.evaluate(
          ([selector, text]) => {
            const host = document.querySelector('.editor-doc-scroll');
            if (
              !host ||
              !Number.parseFloat(getComputedStyle(host).getPropertyValue('--ask-composer-height'))
            )
              return null;
            for (const box of [host, ...host.querySelectorAll('*')])
              box.scrollTop = box.scrollHeight;
            const end = [...host.querySelectorAll(selector)]
              .filter((el) => el.getClientRects().length > 0 && el.textContent?.includes(text))
              .at(-1);
            const card = document.querySelector('[data-testid="bottom-composer"] > div');
            return end && card
              ? Math.round(card.getBoundingClientRect().top - end.getBoundingClientRect().bottom)
              : null;
          },
          [editor.end, text] as const,
        );
      let last: number | null = null;
      await expect
        .poll(
          async () => {
            const now = await clearance();
            const settled = now !== null && now === last;
            last = now;
            return settled;
          },
          { timeout: 30_000, intervals: [400] },
        )
        .toBe(true);
      expect(last, 'pixels between the end of the page and the card').toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(path, { force: true });
    }
  });
