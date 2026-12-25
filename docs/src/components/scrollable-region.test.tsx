import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ScrollableCode, ScrollableTable } from './scrollable-region';

test.each([
  {
    box: 'a table',
    name: 'Table',
    html: renderToStaticMarkup(
      <ScrollableTable>
        <tbody />
      </ScrollableTable>,
    ),
  },
  {
    box: 'code with a title',
    name: 'opencode.json',
    html: renderToStaticMarkup(<ScrollableCode title="opencode.json">{'{}'}</ScrollableCode>),
  },
  {
    box: 'code without a title',
    name: 'Code',
    html: renderToStaticMarkup(<ScrollableCode>{'{}'}</ScrollableCode>),
  },
])('the box in which $box scrolls tells a screen reader its name', ({ name, html }) => {
  const stops = html.match(/<div\b[^>]*tabindex="0"[^>]*>/g);
  expect(stops).toHaveLength(1);
  expect(stops?.[0]).toContain('role="group"');
  expect(stops?.[0]).toContain(`aria-label="${name}"`);
});
