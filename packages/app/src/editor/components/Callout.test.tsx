import { renderToString } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Callout } from './Callout.tsx';

test('only a collapsible callout can be closed, and it starts open unless it says otherwise', () => {
  const tagOf = (props: { collapsible?: boolean; defaultOpen?: boolean }) =>
    renderToString(
      <Callout type="note" title="Heads up" {...props}>
        body
      </Callout>,
    ).match(/<details[^>]*>/)?.[0];

  expect(tagOf({})).toBeUndefined();
  expect(tagOf({ collapsible: true })).toMatch(/ open[\s=>]/);
  expect(tagOf({ collapsible: true, defaultOpen: false })).toMatch(/^<details/);
  expect(tagOf({ collapsible: true, defaultOpen: false })).not.toMatch(/ open[\s=>]/);
});

test.each([
  { title: undefined, label: 'Details' },
  { title: '', label: 'Details' },
  { title: 'Setup notes', label: undefined },
])('the fold control of a callout titled $title is labelled $label', ({ title, label }) => {
  const html = renderToString(
    <Callout type="note" title={title} collapsible>
      body
    </Callout>,
  );
  expect(html.match(/<summary[^>]*>/)?.[0].match(/aria-label="([^"]*)"/)?.[1]).toBe(label);
});
