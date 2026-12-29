import { applyFastDiff, applySourceEdits } from '@inkeep/openknowledge-core/bridge/apply-diff';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { judgeRewrite } from './damaged-rewrite.ts';

function savedAtOnce(
  { base, person, tool }: { base: string; person: string; tool: string },
  [personId, toolId]: readonly [number, number],
) {
  const page = new Y.Doc();
  page.getText('source').insert(0, base);
  const draft = new Y.Doc();
  Y.applyUpdate(draft, Y.encodeStateAsUpdate(page));
  const read = Y.encodeStateVector(draft);
  page.clientID = personId;
  page.transact(() => applySourceEdits(page.getText('source'), base, person));
  draft.clientID = toolId;
  draft.transact(() => applyFastDiff(draft.getText('source'), base, tool));
  const update = Y.encodeStateAsUpdate(draft, read);
  const verdict = judgeRewrite(page, update, { base, text: tool }, 'draft.md');
  Y.applyUpdate(page, update);
  return { verdict, saved: page.getText('source').toString() };
}

test.each([
  {
    what: 'a name added right behind the words that the tool replaces',
    base: 'North bed.\n',
    person: 'North bed by Ada.\n',
    tool: 'South bank.\n',
    right: 'South bank by Ada.\n',
  },
  {
    what: 'a sentence added to a line that the tool replaces with headings',
    base: '# Plan\n\nNotes.\n',
    person: '# Plan\n\nNotes. Bring cups.\n',
    tool: '# Plan\n\n## Date\n\n## Tasks\n',
    right: '# Plan\n\n## Date\n\n## Tasks Bring cups.\n',
  },
])('$what: the order of the two writers that mixes them is damaged, the other is not', (edit) => {
  const orders = [
    [1, 2],
    [2, 1],
  ] as const;
  const mixed = orders.map((ids) => {
    const { verdict, saved } = savedAtOnce(edit, ids);
    expect(verdict === 'damaged').toBe(saved !== edit.right);
    return saved !== edit.right;
  });
  expect(mixed.toSorted()).toEqual([false, true]);
});
