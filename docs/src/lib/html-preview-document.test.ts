import { runInNewContext } from 'node:vm';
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
