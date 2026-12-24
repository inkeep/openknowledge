import { runInNewContext } from 'node:vm';
import { PREVIEW_THEME_TOKENS } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { renderHtmlPreview } from './html-preview-document';

test('the preview reports content shorter than its initial viewport in one step', () => {
  const html = renderHtmlPreview('<div>Preview</div>');
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  expect.assert(script);
  const messages: unknown[] = [];

  runInNewContext(script[1], {
    window: { innerWidth: 356 },
    parent: { postMessage: (message: unknown) => messages.push(message) },
    document: {
      documentElement: { scrollHeight: 198 },
      body: { getBoundingClientRect: () => ({ height: 149 }) },
    },
    addEventListener() {},
    setInterval() {},
  });

  expect(messages).toEqual([{ type: 'ok-preview-height', width: 356, height: 149 }]);
});

test('a preview in the docs uses the colors the editor gives it, but for the dark border', () => {
  const html = renderHtmlPreview('');
  const differing = (['light', 'dark'] as const).flatMap((theme) => {
    const block = html.match(new RegExp(`:root\\[data-theme="${theme}"\\]\\{([^}]*)\\}`));
    expect.assert(block);
    const declared = new Map(
      block[1].split(';').map((declaration) => {
        const colon = declaration.indexOf(':');
        return [declaration.slice(0, colon), declaration.slice(colon + 1)];
      }),
    );
    const shared = PREVIEW_THEME_TOKENS.filter(({ name }) => declared.has(name));
    expect(shared.length).toBeGreaterThan(0);
    return shared
      .filter((token) => declared.get(token.name) !== token[theme])
      .map(({ name }) => `${theme} ${name}`);
  });

  expect(differing).toEqual(['dark --border']);
});
