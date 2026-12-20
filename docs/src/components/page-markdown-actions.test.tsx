import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { PageMarkdownActions } from './page-markdown-actions';

test('converting a selection to Markdown keeps the heading and body without the page actions', () => {
  const html = renderToStaticMarkup(
    <>
      <h1>Overview</h1>
      <PageMarkdownActions
        markdownPath="/docs/overview.md"
        markdownUrl="https://example.org/docs/overview.md"
      />
      <p>Start here.</p>
    </>,
  );
  expect(html).toContain('Copy page');
  expect(mdastToMarkdown(htmlToMdast(html)).trim()).toBe('# Overview\n\nStart here.');
});
