import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { DocsSidebarCta } from './docs-sidebar-cta';

test('the GitHub link name starts with Star and its visible count', () => {
  const html = renderToStaticMarkup(<DocsSidebarCta stars={1234} />);
  const link = html.match(
    /<a\b[^>]*href="https:\/\/github.com\/inkeep\/openknowledge"[^>]*>.*?<\/a>/,
  );
  expect.assert(link);
  const visible = link[0]
    .replace(/<[^>]+>/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  expect(visible).toBe('Star 1.2K');
  expect(link[0]).toContain(`aria-label="${visible} on GitHub"`);
});
