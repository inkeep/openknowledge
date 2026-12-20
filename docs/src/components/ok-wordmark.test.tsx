import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test } from 'vitest';
import { ClaudeIcon } from './icons/claude';
import { OpenClawIcon } from './icons/openclaw';
import { OkWordmark } from './ok-wordmark';

test('wordmark filter references resolve within each copy of the SVG', () => {
  const wordmark = <OkWordmark />;
  const html = renderToStaticMarkup(
    <>
      {wordmark}
      {wordmark}
    </>,
  );
  const copies = [...html.matchAll(/<svg\b.*?<\/svg>/gs)];
  expect(copies).toHaveLength(2);
  const ids = copies.map(([svg]) => {
    const match = svg.match(/<filter\b[^>]* id="([^"]+)"/);
    assert.isNotNull(match);
    const [, id] = match;
    expect(svg).toContain(`filter="url(#${id})"`);
    return id;
  });
  expect(new Set(ids).size).toBe(2);
});

test('brand icons rendered in separate passes share one document without id collisions', () => {
  const html = [ClaudeIcon, OpenClawIcon, ClaudeIcon, OpenClawIcon]
    .map((Icon) => renderToStaticMarkup(<Icon />))
    .join('');
  expect(html.match(/<svg\b/g)).toHaveLength(4);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id);
  expect(ids).toEqual([...new Set(ids)]);
});
