import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { TabPreview, TabsPreview } from './tabs-preview';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function renderPreview() {
  return renderToStaticMarkup(
    <TabsPreview>
      <TabPreview label="A single Tab">First</TabPreview>
      <TabPreview label="Second panel">Second</TabPreview>
    </TabsPreview>,
  );
}

function triggerTag(html: string, label: string) {
  const match = html.match(new RegExp(`<button([^>]*)>${escapeRegExp(label)}</button>`));
  expect(match, `trigger for ${label}`).not.toBeNull();
  return match?.[1] ?? '';
}

test('multiword preview labels link each tab to the panel holding its own body before hydration', () => {
  const html = renderPreview();
  const pairs = [
    ['A single Tab', 'First'],
    ['Second panel', 'Second'],
  ] as const;

  const controls = pairs.map(([label, body]) => {
    const id = triggerTag(html, label).match(/aria-controls="([^"]+)"/)?.[1] ?? '';
    expect(id).toMatch(/^\S+$/);
    expect(html).toMatch(
      new RegExp(`<div[^>]*id="${escapeRegExp(id)}"[^>]*>${escapeRegExp(body)}</div>`),
    );
    return id;
  });
  expect(new Set(controls).size).toBe(2);
});

test('the selected preview tab is in the tab order before hydration', () => {
  const html = renderPreview();

  expect(triggerTag(html, 'A single Tab')).toContain('tabindex="0"');
  expect(triggerTag(html, 'Second panel')).toContain('tabindex="-1"');
});
