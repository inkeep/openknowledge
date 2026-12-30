import { MarkdownManager } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from '../../editor/extensions/shared.ts';
import { pageSummaryOf } from './page-summary.ts';

const ALEX_ID = 'usr_alex2026ok00';
const NAMES: ReadonlyMap<string, string> = new Map([[ALEX_ID, 'Alex']]);
const BOARD_NOTE = '<!--\nDraft for the board only. Layoffs planned for March.\n-->';

const manager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function summaryOf(
  frontmatter: string,
  body: string,
  doc = schema.nodeFromJSON(manager.parse(body)),
  documentPath = 'notes/roadmap.md',
) {
  const source = frontmatter === '' ? body : `---\n${frontmatter}\n---\n\n${body}`;
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  return pageSummaryOf(
    { document, on() {}, off() {} },
    { isDestroyed: false, state: EditorState.create({ doc }) },
    documentPath,
    'Untitled',
    (userId) => NAMES.get(userId) ?? 'Unknown',
  );
}

describe('the link preview card summary', () => {
  test('drops comments and names members instead of showing their ids', () => {
    const summary = summaryOf(
      `title: Plan for <@${ALEX_ID}> %%draft%%`,
      `${BOARD_NOTE}\n\n# Roadmap %%internal%%\n\nVisible lead for <@${ALEX_ID}>.\n`,
    );

    expect(summary).toEqual({ title: 'Plan for Alex', description: 'Visible lead for Alex.' });
  });

  test('a title taken from the file name leaves out control characters', () => {
    const summary = summaryOf('', 'Visible lead.\n', undefined, 'notes/Field\x07 guide.md');

    expect(summary).toEqual({ title: 'Field guide', description: 'Visible lead.' });
  });

  test('a heading title leaves its inline comment out', () => {
    const summary = summaryOf('', `${BOARD_NOTE}\n\n# Roadmap %%internal%%\n\nVisible lead.\n`);

    expect(summary).toEqual({ title: 'Roadmap', description: 'Visible lead.' });
  });

  test.each([
    '# Roadmap %%~~~ or ``` for code%%\n\nVisible lead.',
    '# Roadmap %%see ~~~ in [[Guide]]%%\n\nVisible lead.',
    '# Roadmap <!-- ~~~ -->\n\nVisible lead.',
    '# Roadmap\n\nVisible <!-- ~~~ --> lead<!-- of\nMay -->.',
    '# Roadmap\n\nVisible <!-- of\nMay ~~~ June --> lead.',
    '# Roadmap\n\nVisible <!-- of ~[[Guide]]~~\nor so --> lead.',
  ])('a finished comment that names a code fence keeps the title and the lead: %j', (body) => {
    expect(summaryOf('', `${body}\n`)).toEqual({ title: 'Roadmap', description: 'Visible lead.' });
  });

  test('frontmatter comments and unknown members never reach the card', () => {
    const summary = summaryOf(
      'title: Launch <!-- not before the board meets -->plan\ndescription: Owner <@usr_someone42x00> %%ask first%%',
      '# Ignored heading\n',
    );

    expect(summary).toEqual({ title: 'Launch plan', description: 'Owner Unknown' });
  });

  test('a comment crossed out from its middle on keeps its first words off the card', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('Ready {/* ask Ana '),
        schema.text('about it */} soon', [schema.mark('strike')]),
        schema.text(' today.'),
      ]),
    ]);

    expect(summaryOf('', '', doc).description).toBe('Ready today.');
  });

  test('a page with no title or heading is titled by its file name without the page extension', () => {
    const summary = summaryOf('', 'Visible lead.\n');

    expect(summary).toEqual({ title: 'roadmap', description: 'Visible lead.' });
  });
});

test('a published summary shows the heading name for a same-page wiki link', () => {
  expect(summaryOf('', 'See [[#Early trains]] today.\n').description).toBe(
    'See Early trains today.',
  );
});

test.each([
  'See [[#Early %%draft%% trains]] today.',
  'See [[#Early <!--draft--> trains]] today.',
  'See [[#Early %%draft | draft%% trains]] today.',
])('a hidden note inside the brackets of a heading link stays out of the summary: %s', (line) => {
  expect(summaryOf('', `${line}\n`).description).toBe('See [[#Early trains]] today.');
});
