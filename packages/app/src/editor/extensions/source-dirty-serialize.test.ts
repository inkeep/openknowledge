import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { expect, test } from 'vitest';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function components(node: JSONContent): JSONContent[] {
  const inside = (node.content ?? []).flatMap(components);
  return node.type === 'jsxComponent' ? [node, ...inside] : inside;
}

test('saves the new text of a component three levels down when only that component is marked as changed', () => {
  const page = mdManager.parse(
    '<Tabs items={["a","b"]}>\n\n<Tab value="a">\n\n<Steps>\n\n<Step>\n\nDeep content\n\n</Step>\n\n</Steps>\n\n</Tab>\n\n</Tabs>\n',
  );
  const deepest = components(page).at(-1);
  const text = deepest?.content?.[0]?.content?.[0];
  if (!deepest?.attrs || !text) throw new Error('the page has no nested component');
  deepest.attrs.sourceDirty = true;
  text.text = 'New content';

  const saved = mdManager.serialize(page);

  expect(saved).toContain('New content');
  expect(saved).not.toContain('Deep content');
  expect(saved).toMatch(/<Tabs [\s\S]*<Tab [\s\S]*<Steps>[\s\S]*<Step>[\s\S]*<\/Tabs>/);
});

test('rebuilds a component with the attributes it does not declare', () => {
  const page = mdManager.parse('<Card color="#F05032" external>\n\nCard text\n\n</Card>\n');
  const [card] = components(page);
  if (!card?.attrs) throw new Error('the page has no component');
  Object.assign(card.attrs, { sourceDirty: true, sourceRaw: '' });

  expect(mdManager.serialize(page)).toMatch(
    /<Card color="#F05032" external>\s+Card text\s+<\/Card>/,
  );
});
