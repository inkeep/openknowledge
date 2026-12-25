import { expect, test } from 'vitest';
import { commentContentFromPlainText } from './comment-clipboard-paste';

const USER_ID = 'usr_mu72zqskkdfx';
const MEMBERS = new Map([[USER_ID, 'Shelby Woods']]);

const person = (text: string) => ({
  type: 'text',
  text,
  marks: [{ type: 'commentPerson', attrs: { userId: USER_ID } }],
});

test('a pasted token of a project member becomes a comment mention with the member name, on the line it was typed', () => {
  expect(commentContentFromPlainText(`first\n\nask <@${USER_ID}>\nlast`, MEMBERS)).toEqual([
    { type: 'text', text: 'first' },
    { type: 'hardBreak' },
    { type: 'hardBreak' },
    { type: 'text', text: 'ask ' },
    person('Shelby Woods'),
    { type: 'hardBreak' },
    { type: 'text', text: 'last' },
  ]);
});

test('a member token next to an unknown one converts only the member', () => {
  expect(commentContentFromPlainText(`<@${USER_ID}> and <@usr_q9rt2mwx8lpz>`, MEMBERS)).toEqual([
    person('Shelby Woods'),
    { type: 'text', text: ' and <@usr_q9rt2mwx8lpz>' },
  ]);
});

test('escaped tokens, unknown people and private threads stay literal text', () => {
  expect(commentContentFromPlainText(`literal \\<@${USER_ID}>`, MEMBERS)).toBeNull();
  expect(commentContentFromPlainText('ask <@usr_q9rt2mwx8lpz>', MEMBERS)).toBeNull();
  expect(commentContentFromPlainText(`ask <@${USER_ID}>`, null)).toBeNull();
  expect(commentContentFromPlainText('no tokens here', MEMBERS)).toBeNull();
});
