import { describe, expect, test } from 'vitest';
import { createCodeFenceTracker } from './code-fence-tracker.ts';
import { pageBlocks } from './heading-scan.ts';

function collectNonFence(lines: string[]): string[] {
  const isInFence = createCodeFenceTracker();
  return lines.filter((line) => !isInFence(line));
}

describe('createCodeFenceTracker', () => {
  test('passes through lines outside any fence', () => {
    expect(collectNonFence(['# Heading', 'body', '## Other'])).toEqual([
      '# Heading',
      'body',
      '## Other',
    ]);
  });

  test('hides lines inside a backtick fence (opening, body, closing)', () => {
    const lines = ['# Real', '```yaml', '# fake heading inside code', '```', '## After'];
    expect(collectNonFence(lines)).toEqual(['# Real', '## After']);
  });

  test('a line of inline code in triple backticks is not a fence', () => {
    const lines = ['```trail```', '# After'];
    expect(collectNonFence(lines)).toEqual(lines);
  });

  test('accepts backticks in the info string of a tilde fence', () => {
    const lines = ['~~~example `x`', '# inside', '~~~', '## After'];
    expect(collectNonFence(lines)).toEqual(['## After']);
  });

  test('hides lines inside a tilde fence', () => {
    const lines = ['# Real', '~~~', '# fake', '~~~', '## After'];
    expect(collectNonFence(lines)).toEqual(['# Real', '## After']);
  });

  test('opening with backticks is not closed by tildes', () => {
    const lines = ['```', '# inside', '~~~', '# still inside', '```', '## After'];
    expect(collectNonFence(lines)).toEqual(['## After']);
  });

  test('closing fence must be at least as long as opening', () => {
    const lines = ['````', '# inside', '```', '# still inside', '````', '## After'];
    expect(collectNonFence(lines)).toEqual(['## After']);
  });

  test('closing fence may not have an info string', () => {
    const lines = ['```', '# inside', '``` trailing', '# still inside', '```', '## After'];
    expect(collectNonFence(lines)).toEqual(['## After']);
  });

  test('fence with up to 3 spaces indent still counts', () => {
    const lines = ['   ```', '# inside', '   ```', '## After'];
    expect(collectNonFence(lines)).toEqual(['## After']);
  });

  test.each([
    ['a list item', ['- ```sh', '  # inside', '  ```']],
    ['a numbered item with a tilde block', ['10. ~~~', '    # inside', '    ~~~~']],
    ['a nested list item', ['- a', '  - b', '    - ```sh', '      # inside', '      ```']],
    ['a list item in a list item', ['- 1. ```', '     # inside', '     ```']],
    ['a list item after a tab', ['-\t```sh', '\t# inside', '\t```']],
    ['an indented line', ['    ```', '    # inside', '    ```']],
    ['a line indented with a tab', ['- a', '', '\t```', '\t# inside', '\t```']],
    ['a list item that shows a list', ['- ```md', '  - ```', '  # inside', '  ```']],
    ['a line below a list item that ends first', ['- a', '    ```sh', '    # inside', '', '- b']],
    ['a list item that ends before the block does', ['- ```sh', '', '  # inside', '']],
    ['a line below a divider of spaced dashes', ['- - -', '  ```sh', '# inside', '  ```']],
    ['a line below a blank line after an empty item', ['- ', '', '  ```sh', '# inside', '  ```']],
    ['the line below an empty item', ['- ', '  ```sh', '  # inside', '']],
    ['a quote line', ['> ```sh', '> # inside', '> ```']],
    ['a quote line without a space', ['>```sh', '># inside', '>```']],
    ['a quote line five spaces in', ['>      ```sh', '> # inside', '>      ```']],
    ['a line of a callout', ['> [!NOTE]', '> ```sh', '>', '> # inside', '> ```']],
    ['a quote that ends before the block does', ['> ```sh', '> # inside']],
    ['a quote that a blank line ends', ['> ```sh', '> # inside', '']],
    ['a quote in a quote', ['> > ~~~', '> > # inside', '> > ~~~']],
    ['a quote in a quote that ends first', ['> > ```sh', '> > # inside', '> text']],
    ['a quote in a list item', ['- a', '  > ```sh', '  > # inside', '  > ```']],
    ['a quote on the line of a list item', ['- > ```sh', '  > # inside', '- b']],
    ['a list item in a quote', ['> - ```sh', '>   # inside', '>   ```']],
    ['a list item in a quote that ends first', ['> - ```sh', '>   # inside', '> - b']],
    ['a line above a line that shows a quote', ['```md', '> ```', '> # inside', '```']],
  ])('hides only the block that opens on %s', (_, lines) => {
    const page = [...lines, '## After'];
    expect(collectNonFence(page).filter((line) => line.includes('#'))).toEqual(['## After']);
    expect([...pageBlocks(page.join('\n')).codeLines].map((row) => page[row])).toContain(
      lines.find((line) => line.includes('# inside')),
    );
  });

  test.each([
    ['the next quote', ['> ```sh', '> inside', '', '> # Shown']],
    ['the next item', ['- > ```sh', '  > inside', '- > # Shown']],
    ['the outer quote', ['> > ```sh', '> > inside', '> # Shown']],
  ])('an open block in a quote ends before %s', (_, lines) => {
    expect(collectNonFence(lines).filter((line) => line !== '')).toEqual(lines.slice(-1));
  });

  test('unclosed fence swallows the rest of the document', () => {
    const lines = ['# Real', '```js', '# inside', 'more code', '## also inside'];
    expect(collectNonFence(lines)).toEqual(['# Real']);
  });

  test('handles Windows-style CR at line endings for closing fence', () => {
    const lines = ['```\r', '# inside\r', '```\r', '## After\r'];
    expect(collectNonFence(lines)).toEqual(['## After\r']);
  });

  test('separate tracker instances do not share state', () => {
    const a = createCodeFenceTracker();
    const b = createCodeFenceTracker();
    a('```');
    expect(a('# inside a')).toBe(true);
    expect(b('# outside b')).toBe(false);
  });
});
