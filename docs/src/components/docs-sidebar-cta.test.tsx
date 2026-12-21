import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { DocsSidebarCta } from './docs-sidebar-cta';

test.each([
  { stars: 1234, label: 'Star 1.2K', title: '1,234 GitHub stars' },
  { stars: 5042, label: 'Star 5K', title: '5,042 GitHub stars' },
  { stars: null, label: 'Star', title: 'Star on GitHub' },
])('the GitHub link shows "$label" without an empty count', ({ stars, label, title }) => {
  const html = renderToStaticMarkup(<DocsSidebarCta stars={stars} />);
  const link = html.match(
    /<a\b[^>]*href="https:\/\/github.com\/inkeep\/openknowledge"[^>]*>.*?<\/a>/,
  );
  expect.assert(link);
  const visible = link[0]
    .replace(/<[^>]+>/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  expect(visible).toBe(label);
  expect(link[0]).toContain(`aria-label="${visible} on GitHub"`);
  expect(link[0]).toContain(`title="${title}"`);
  expect(link[0]).not.toMatch(/<span\b[^>]*>\s*<\/span>/);
});
