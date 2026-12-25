import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { ViewUpdate } from '@codemirror/view';
import { expect, test } from 'vitest';
import { isUserIntentCmUpdate } from './source-user-intent';

const TYPED: TransactionSpec = { changes: { from: 5, insert: '!' }, userEvent: 'input.type' };
const RECEIVED: TransactionSpec = { changes: { from: 0, insert: 'New ' } };

test.each([
  { update: 'typing', transactions: [TYPED], counts: true },
  { update: 'a paste', transactions: [{ ...TYPED, userEvent: 'input.paste' }], counts: true },
  {
    update: 'a deletion',
    transactions: [{ changes: { from: 0, to: 1 }, userEvent: 'delete' }],
    counts: true,
  },
  { update: "someone else's edit", transactions: [RECEIVED], counts: false },
  {
    update: "typing in one update with someone else's edit",
    transactions: [RECEIVED, TYPED],
    counts: true,
  },
  {
    update: 'a selection',
    transactions: [{ selection: { anchor: 2 }, userEvent: 'select' }],
    counts: false,
  },
])("$update counts as the person's own edit: $counts", ({ transactions, counts }) => {
  let state = EditorState.create({ doc: 'hello' });
  const applied = transactions.map((spec) => {
    const transaction = state.update(spec);
    state = transaction.state;
    return transaction;
  });

  expect(
    isUserIntentCmUpdate({
      docChanged: applied.some(({ docChanged }) => docChanged),
      transactions: applied,
    } as unknown as ViewUpdate),
  ).toBe(counts);
});
