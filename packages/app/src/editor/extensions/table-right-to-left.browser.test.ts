import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { textPosition } from '../editor-rig.test-helper';
import { openMarkdownPage } from '../open-markdown-page.test-helper';

const table = (cells: string) => `| Room | Name | Key |\n| --- | --- | --- |\n| Aa | ${cells} |\n`;

test.each([
  ['Rock שלום note', 5, '{Shift>}{ArrowRight>4/}{/Shift}Tea', 'Rock Tea note | Keep'],
  ['Rock سلام note', 5, '{Shift>}{ArrowRight>4/}{/Shift}Tea', 'Rock Tea note | Keep'],
  ['שלום', 4, '{Shift>}{ArrowLeft>2/}{/Shift}x', 'שלx | Keep'],
  ['سلام', 0, '{Shift>}{ArrowRight>2/}{/Shift}x', 'xام | Keep'],
  ['שלום', 4, '{Shift>}{ArrowRight>4/}{/Shift}x', 'x | Keep'],
  ['שלום', 0, '{Shift>}{ArrowLeft>4/}{/Shift}x', 'x | Keep'],
  ['سلام', 0, '{Shift>}{ArrowRight>5/}{/Shift}x', 'x | Keep'],
  ['שלום עולם', 5, '{Shift>}{ArrowRight>5/}{/Shift}x', 'שלום x | Keep'],
  ['שלום open', 7, '{Shift>}{ArrowLeft>7/}{ArrowRight}{/Shift}x', 'שxen | Keep'],
])('in a cell with "%s", from place %i, %s', async (words, place, keys, cells) => {
  const { editor, saved } = openMarkdownPage(table(`${words} | Keep`));
  await page.getByText(words).click();
  editor.commands.setTextSelection(textPosition(editor, words) + place);
  await userEvent.keyboard(keys);
  expect(saved()).toBe(table(cells));
});
