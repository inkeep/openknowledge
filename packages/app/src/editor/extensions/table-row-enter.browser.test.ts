import { CellSelection } from '@tiptap/pm/tables';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openMarkdownPage } from '../open-markdown-page.test-helper';

const counts = `| Bin | Left | Right |
| --- | --- | --- |
| Top | 14 | 32 |
| Middle | 25 | 43 |
| Bottom | 36 |  |
`;

const downFrom14 = '{End}{Shift>}{ArrowRight}{ArrowDown}{/Shift}';
const upFrom43 = '{Home}{Shift>}{ArrowLeft}{ArrowUp}{/Shift}';

test.each([
  ['14', downFrom14, '{Enter}', counts.replace('36 |  |', '36 |  71|')],
  ['14', downFrom14, '{Shift>}{Enter}{/Shift}', counts.replace('43', '43<br />71')],
  ['43', upFrom43, '{Shift>}{Enter}{/Shift}', counts.replace('14', '14<br />71')],
])(
  'after selecting cells from %s with %s, %s acts in the last selected cell',
  async (first, marking, key, expected) => {
    const { editor, saved } = openMarkdownPage(counts);
    await page.getByText(first).click();
    await userEvent.keyboard(marking);
    expect(editor.state.selection.ranges).toHaveLength(4);
    await userEvent.keyboard(`${key}71`);
    expect(saved()).toBe(expected);
  },
);

test('with a whole table selected whose last row is short, Shift+Enter adds no line to its last heading', async () => {
  const { editor, saved } = openMarkdownPage(
    '| Task | Owner | Status |\n| --- | --- | --- |\n| Venue | Ana | Open |\n| Food |\n',
  );
  await page.getByText('Venue').click();
  editor.commands.setNodeSelection(0);
  expect(editor.state.selection).toBeInstanceOf(CellSelection);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  expect(saved()).toContain('| Food |');
  expect(saved()).not.toContain('Status<br />');
});
