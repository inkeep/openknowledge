import { applyFastDiff } from '@inkeep/openknowledge-core/bridge/apply-diff';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { judgeRewrite } from './damaged-rewrite.ts';

interface Edit {
  readonly what: string;
  readonly base: string;
  readonly deletedEarlier?: string;
  readonly typed: { readonly behind: string; readonly text: string };
  readonly tool: string;
  readonly right?: string;
}

function savedAtOnce(
  { base, deletedEarlier = '', typed, tool }: Edit,
  [personId, toolId]: readonly [number, number],
) {
  const page = new Y.Doc();
  const source = page.getText('source');
  source.insert(0, base + deletedEarlier);
  source.delete(base.length, deletedEarlier.length);
  const draft = new Y.Doc();
  Y.applyUpdate(draft, Y.encodeStateAsUpdate(page));
  const read = Y.encodeStateVector(draft);
  page.clientID = personId;
  source.insert(typed.behind.length, typed.text);
  draft.clientID = toolId;
  draft.transact(() => applyFastDiff(draft.getText('source'), base, tool));
  const update = Y.encodeStateAsUpdate(draft, read);
  const verdict = judgeRewrite(page, update, { base, text: tool, readState: read }, 'draft.md');
  Y.applyUpdate(page, update);
  return { verdict, saved: source.toString() };
}

const bothOrders = (edit: Edit) =>
  (
    [
      [1, 2],
      [2, 1],
    ] as const
  ).map((ids) => savedAtOnce(edit, ids));

test.each<Edit>([
  {
    what: 'a name added right behind the words that the tool replaces',
    base: 'North bed.\n',
    typed: { behind: 'North bed', text: ' by Ada' },
    tool: 'South bank.\n',
    right: 'South bank by Ada.\n',
  },
  {
    what: 'a sentence added to a line that the tool replaces with headings',
    base: '# Plan\n\nNotes.\n',
    typed: { behind: '# Plan\n\nNotes.', text: ' Bring cups.' },
    tool: '# Plan\n\n## Date\n\n## Tasks\n',
    right: '# Plan\n\n## Date\n\n## Tasks Bring cups.\n',
  },
  {
    what: 'words added to a line that the tool continues with a new line',
    base: '- Oak\n- Elm\n',
    typed: { behind: '- Oak', text: ' (May)' },
    tool: '- Oak, tall\n- Bay\n- Elm\n',
    right: '- Oak (May), tall\n- Bay\n- Elm\n',
  },
  {
    what: 'words and a new line added to a line that the tool adds words to',
    base: '- Oak\n- Elm\n',
    typed: { behind: '- Oak', text: ' (May)\n- Bay' },
    tool: '- Oak, tall\n- Elm\n',
    right: '- Oak, tall (May)\n- Bay\n- Elm\n',
  },
])('$what: the order of the two writers that mixes them is damaged, the other is not', (edit) => {
  const mixed = bothOrders(edit).map(({ verdict, saved }) => {
    expect(verdict === 'damaged').toBe(saved !== edit.right);
    return saved !== edit.right;
  });
  expect(mixed.toSorted()).toEqual([false, true]);
});

test.each<Edit>([
  {
    what: 'a line between two that the tool rewrites, on a page that once ended in a letter',
    base: '- Oak road\n- Elm road\n',
    deletedEarlier: 'x',
    typed: { behind: '- Oak road\n', text: '- Bay hill\n' },
    tool: '* OAK walk\n* ELM walk\n',
  },
  {
    what: 'a letter typed inside a word whose line the tool empties',
    base: 'Head\ncoat\nTail\n',
    typed: { behind: 'Head\ncoa', text: 's' },
    tool: 'Head\n\nTail\n',
  },
  {
    what: 'a word put in front of the first line, which the tool moves to the end',
    base: 'Oak\nAsh\nElm\n',
    typed: { behind: '', text: 'Red ' },
    tool: 'Ash\nElm\nOak\n',
  },
  {
    what: 'a new line begun at the end of a line that the tool removes with the next one',
    base: 'Old\nDone\nKeep\n',
    typed: { behind: 'Old', text: '\nNew' },
    tool: 'Keep\n',
  },
])('$what is damaged', (edit) => {
  expect(bothOrders(edit).map(({ verdict }) => verdict)).toEqual(['damaged', 'damaged']);
});

test.each<Edit>([
  {
    what: 'a line between two removed ones that end in a carriage return',
    base: 'Old\rDone\rKeep\r',
    typed: { behind: 'Old\r', text: 'New\r' },
    tool: 'Keep\r',
    right: 'New\rKeep\r',
  },
  {
    what: 'a line below one that the tool removes and above one that it rewords',
    base: 'Head\nDrop\nOak old\nTail\n',
    typed: { behind: 'Head\nDrop\n', text: 'New\n' },
    tool: 'Head\nOak fresh\nTail\n',
    right: 'Head\nNew\nOak fresh\nTail\n',
  },
])('$what stays', (edit) => {
  for (const { verdict, saved } of bothOrders(edit)) {
    expect(saved).toBe(edit.right);
    expect(verdict).not.toBe('damaged');
  }
});
