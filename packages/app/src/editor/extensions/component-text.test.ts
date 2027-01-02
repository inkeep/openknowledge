import { markdown } from '@codemirror/lang-markdown';
import { expect, test } from 'vitest';
import { markdownWithComponents } from './component-text';

const { parser } = markdown({ base: markdownWithComponents }).language;

function blockOf(source: string): string | undefined {
  const at = source.indexOf('here');
  let node = parser.parse(source).resolveInner(at, 1);
  while (node.parent && !/^(?:Paragraph|CodeBlock|FencedCode|HTMLBlock|Task)$/.test(node.name))
    node = node.parent;
  return node.name;
}

const inTab = (text: string) => `<Tabs>\n  <Tab label="A">\n    One.\n\n${text}\n  </Tab>\n</Tabs>`;

test.each([
  ['a later paragraph of a tab', inTab('    here')],
  ['a list in a tab', inTab('    - two\n      - here')],
  ['one deeper than the paragraph above it', inTab('        here')],
  [
    'below a program that shows the end of a tab',
    inTab('    ```\n    </Tab>\n    ```\n\n    here'),
  ],
  [
    'in the next tab',
    `${inTab('    Two.').slice(0, -7)}\n  <Tab>\n    Three.\n\n    here\n  </Tab>\n</Tabs>`,
  ],
  ['in a tab without its end', '<Tab>\n  One.\n\n    here'],
  ['below a title with a sign', '<Callout title="A < B">\n  One.\n\n    here\n</Callout>'],
  [
    'below programs in a line and in a list',
    `\`\`\`npm i\`\`\`\n\n1. \`\`\`sh\n   npm i\n   \`\`\`\n\n${inTab('    here')}`,
  ],
  [
    'below a comment that names the end of its callout',
    '<Callout>\n  <!-- </Callout> -->\n  {/* </Callout> */}\n\n    here\n</Callout>',
  ],
  [
    'below a callout inside a callout',
    '<Callout>\n\n  <Callout>\n    In.\n  </Callout>\n\n    here\n</Callout>',
  ],
  ['a callout in a list', '- Tip\n\n  <Callout>\n\n      here\n  </Callout>'],
])('words count as text: %s', (_where, source) => {
  expect(blockOf(source)).toBe('Paragraph');
});

test.each([
  ['below a tab', `${inTab('    Two.')}\n\n    here`, 'CodeBlock'],
  ['below a tab that ends with a list', `${inTab('    - Two.')}\n\n    here`, 'CodeBlock'],
  ['below tabs with one that has no end', '<Tabs>\n  <Tab>\n</Tabs>\n\n    here', 'CodeBlock'],
  [
    'below the names of components',
    'Use `<Tabs><Tab>`, \\<Callout> or List<Item>. <!-- <Tab> --> {/* <Tab> */}\n\n    here',
    'CodeBlock',
  ],
  ['below a component without words', '<Callout title="Mind" />\n\n    here', 'CodeBlock'],
  ['below a program that shows a tab', '```\n<Tab>\n```\n\n    here', 'CodeBlock'],
  ['between fences in a tab', inTab('    ```\n    here\n    ```'), 'FencedCode'],
])('code stays code: %s', (_where, source, block) => {
  expect(blockOf(source)).toBe(block);
});
