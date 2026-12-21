import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/html-to-markdown';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { CopyPrompt } from './copy-prompt';

test('converts the quoted prompt to Markdown without the live copy status', () => {
  const html = renderToStaticMarkup(
    <CopyPrompt>
      Summarize <strong>this page</strong>
    </CopyPrompt>,
  );

  expect(html).toMatch(/<span[^>]*aria-live="polite"[^>]*>Copy<\/span>/);
  expect(mdastToMarkdown(htmlToMdast(html)).trim()).toBe('“Summarize this page”');
});
