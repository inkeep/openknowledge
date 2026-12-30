import { fireEvent } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { emulateComputerLocale } from '../../tests/foundation/computer-locale.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  button,
  dragOnto,
  dragProperty,
  newName,
  newValue,
  openProperties,
  shownProperties,
  startPropertyInside,
} from './property-panel.test-helper';

withAppStylesheet();

const UNCHECKED =
  'This change cannot be checked here. Copy what you typed, then make the change in source mode.';

const item = (index: number) => page.getListItem(index);

const TWO_ITEMS =
  '---\nitems:\n  - name: A\n    details:\n      x: one\n  - name: B\n    details:\n      y: two\n---\n\n# Body\n';

describe('a property you have typed and not saved', () => {
  test('stays in its row when a move of another property shifts that row', async () => {
    const { source } = openProperties(
      '---\nmetadata:\n  a: one\n  child:\n    x: 1\n  b: two\n---\n\n# Body\n',
    );
    await startPropertyInside(page.getPropertyRow('child'), 'child', 'draft');

    await dragProperty('b', 'child');

    await expect.poll(shownProperties).toEqual(['metadata', 'a', 'b', 'child', 'x']);
    await expect.element(newName(page.getPropertyRow('child'))).toHaveValue('draft');
    expect(source()).toBe(
      '---\nmetadata:\n  a: one\n  b: two\n  child:\n    x: 1\n---\n\n# Body\n',
    );
  });

  test('goes with its list item when you swap the items, and is saved there', async () => {
    const { source } = openProperties(
      '---\nitems:\n  - name: A\n    details:\n      x: one\n  - details:\n      y: two\n    name: B\n---\n\n# Body\n',
    );
    await startPropertyInside(item(0), 'details', 'draft');

    await dragOnto(
      button(page, 'Drag item 2 to reorder'),
      item(1),
      item(0),
      /Item 2 is over Item 1\./,
    );
    await expect
      .element(page.getByRole('status').filter({ hasText: 'Moved Item 2 to position 1 of 2' }))
      .toBeInTheDocument();

    await expect.element(item(0).getByText('B', { exact: true })).toBeVisible();
    await expect.element(newName(item(0))).not.toBeInTheDocument();
    await expect.element(newName(item(1))).toHaveValue('draft');
    await newValue(item(1), 'draft').fill('three');
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(source)
      .toBe(
        '---\nitems:\n  - details:\n      y: two\n    name: B\n  - name: A\n    details:\n      x: one\n      draft: three\n---\n\n# Body\n',
      );
  });

  test('stays in its list item when you add an item, and goes only with the item you remove', async () => {
    const { source } = openProperties('---\nitems:\n  - {}\n---\n\n# Body\n');
    expect(shownProperties()).toEqual(['items']);
    await button(item(0), 'Add property to items[0]').click();
    await newName(item(0)).fill('first');

    await button(page, 'Add item to items').click();
    await expect.element(item(1)).toBeVisible();
    await expect.element(newName(item(0))).toHaveValue('first');
    await expect.element(newName(item(1))).not.toBeInTheDocument();

    await button(item(0), 'Remove item 1').click();
    await expect.element(item(1)).not.toBeInTheDocument();
    await expect.element(newName(item(0))).not.toBeInTheDocument();
    expect(source()).toBe('---\nitems:\n  - {}\n---\n\n# Body\n');
  });

  test.each([
    {
      change: 'edits another item into its twin',
      draftIn: 1,
      next: TWO_ITEMS.replace(
        'name: A\n    details:\n      x: one',
        'name: B\n    details:\n      y: two',
      ),
      saved:
        '---\nitems:\n  - name: B\n    details:\n      y: two\n  - name: B\n    details:\n      y: two\n      draft: three\n---\n\n# Body\n',
    },
    {
      change: 'puts the items in another order',
      draftIn: 0,
      next: '---\nitems:\n  - name: B\n    details:\n      y: two\n  - name: A\n    details:\n      x: one\n---\n\n# Body\n',
      saved:
        '---\nitems:\n  - name: B\n    details:\n      y: two\n  - name: A\n    details:\n      x: one\n      draft: three\n---\n\n# Body\n',
    },
  ])('stays with its list item when someone else $change', async ({ draftIn, next, saved }) => {
    const { source, someoneElseSaves } = openProperties(TWO_ITEMS);
    await startPropertyInside(item(draftIn), 'details', 'draft');

    someoneElseSaves(next);

    await expect.element(item(0).getByText('B', { exact: true })).toBeVisible();
    await expect.element(newName(item(0))).not.toBeInTheDocument();
    await expect.element(newName(item(1))).toHaveValue('draft');
    await newValue(item(1), 'draft').fill('three');
    await userEvent.keyboard('{Enter}');
    await expect.poll(source).toBe(saved);
  });

  test('goes only with its list item when someone else removes one, even where another item looks the same', async () => {
    const { someoneElseSaves } = openProperties(
      '---\nitems:\n  - name: A\n  - name: B\n  - name: A\n---\n\n# Body\n',
    );
    const nameValue = (index: number) =>
      item(index).getByRole('textbox', { name: 'name value', exact: true });
    await button(item(0), 'Add property to items[0]').click();
    await newName(item(0)).fill('fromA');
    await button(item(1), 'Add property to items[1]').click();
    await newName(item(1)).fill('fromB');

    someoneElseSaves('---\nitems:\n  - name: B\n  - name: A\n---\n\n# Body\n');

    await expect.element(item(2)).not.toBeInTheDocument();
    await expect.element(nameValue(0)).toHaveValue('B');
    await expect.element(newName(item(0))).toHaveValue('fromB');
    await expect.element(nameValue(1)).toHaveValue('A');
    await expect.element(newName(item(1))).not.toBeInTheDocument();
  });
});

describe('a change that cannot be checked', () => {
  test('inside a list item is refused, and what you typed there and in other items stays', async () => {
    const before =
      '---\nitems:\n  - name: A\n    meta:\n      x: one\n  - null\n  - name: B\n---\n\n# Body\n';
    const { source } = openProperties(before);
    await startPropertyInside(item(0), 'meta', 'draft');

    const name = item(1).getByRole('textbox', { name: 'name value', exact: true });
    await name.fill('C');
    await userEvent.tab();
    await expect.element(item(1).getByText(UNCHECKED)).toBeVisible();
    await expect.element(name).toHaveValue('C');
    expect(source()).toBe(before);

    await button(item(0), 'Remove meta').click();
    await expect.element(item(0).getByText(UNCHECKED)).toBeVisible();
    await expect.element(newName(item(0))).toHaveValue('draft');
    expect(source()).toBe(before);
  });

  test('to a list with an empty item is refused, and the list and what you typed stay', async () => {
    const before =
      '---\nstatus: [draft, null, done]\nitems:\n  - name: A\n  - null\n---\n\n# Body\n';
    const { source } = openProperties(before);
    const status = page.getPropertyRow('status');
    const entry = status.getByRole('textbox', { name: 'status value', exact: true });
    await entry.fill('next');
    await userEvent.keyboard('{Enter}');
    await expect.element(status.getByText(UNCHECKED)).toBeVisible();
    await expect.element(entry).toHaveValue('next');
    expect(source()).toBe(before);

    await button(status, 'status type: List. Click to change.').click();
    await page.getByRole('menuitemradio', { name: 'Text', exact: true }).click();
    await expect.element(page.getByTestId('type-picker-menu')).not.toBeInTheDocument();
    await expect.element(status.getByText(UNCHECKED)).toBeVisible();
    await expect.element(status.getByTestId('list-widget')).toBeVisible();
    await expect.element(entry).toHaveValue('next');
    expect(source()).toBe(before);

    const items = page.getPropertyRow('items');
    await button(items, 'Remove item 1').click();
    await expect.element(items.getByText(UNCHECKED)).toBeVisible();
    expect(source()).toBe(before);
  });
});

test('leaving a field you did not change keeps the value someone else saved meanwhile', async () => {
  const { source, someoneElseSaves } = openProperties(
    '---\ntitle: Initial\nstatus: draft\ncluster: research\n---\n\n# Body\n',
  );
  const field = (key: string) => page.getByRole('textbox', { name: `${key} value`, exact: true });
  await field('status').click();
  await expect.element(field('status')).toHaveFocus();

  someoneElseSaves(
    '---\ntitle: Initial\nowner: Alex\nstatus: ready\ncluster: research\n---\n\n# Body\n',
  );
  await expect.poll(shownProperties).toEqual(['title', 'owner', 'status', 'cluster']);
  await expect.element(field('status')).toHaveFocus();
  await field('cluster').fill('design');
  await userEvent.keyboard('{Enter}');

  await expect.element(field('status')).toHaveValue('ready');
  await expect
    .poll(source)
    .toBe('---\ntitle: Initial\nowner: Alex\nstatus: ready\ncluster: design\n---\n\n# Body\n');
});

describe('a property changed while you type', () => {
  test('when both people replace words, Enter saves what you typed', async () => {
    const note = (status: string) => `---\nstatus: ${status}\n---\n`;
    const { source, someoneElseSaves } = openProperties(note('Draft'));
    const status = page.getByRole('textbox', { name: 'status value' });
    await status.fill('In review');
    someoneElseSaves(note('Ready'));
    await userEvent.keyboard('{Enter}');
    expect(source()).toBe(note('In review'));
    await expect.element(status).not.toHaveFocus();
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  test.each([
    ['Send notes', 'Send notes', 'Send notes'],
    ['send slides', 'send notes today', 'send slides today'],
    ['Please send notes', 'send notes today', 'Please send notes today'],
  ])('keeps compatible edits to send notes when you type %s', async (typed, other, expected) => {
    const note = (value: string) => `---\ntask: ${value}\n---\n`;
    const { source, someoneElseSaves } = openProperties(note('send notes'));
    const task = page.getByRole('textbox', { name: 'task value' });
    await task.fill(typed);
    someoneElseSaves(note(other));
    await userEvent.tab();
    expect(source()).toBe(note(expected));
    await expect.element(task).toHaveValue(expected);
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  test.each([
    { cursor: 'behind the point', move: '{End}', now: 62.75 },
    { cursor: 'before the point', move: '{ArrowLeft}', now: 6275 },
  ])(
    'a number goes on from your own text and cursor $cursor, however often you look at another window',
    async ({ move, now }) => {
      const { properties, someoneElseSaves } = openProperties('---\nprice: 10\nround: 1\n---\n');
      const price = page.getByRole('spinbutton', { name: 'price value' });
      await price.fill('62.');
      await userEvent.keyboard(move);
      fireEvent.blur(price.element());
      someoneElseSaves('---\nprice: 48\nround: 2\n---\n');
      await expect.element(page.getByRole('spinbutton', { name: 'round value' })).toHaveValue('2');
      fireEvent.blur(price.element());
      expect(properties().price).toBe(48);

      await userEvent.keyboard('75{Enter}');

      expect(properties().price).toBe(now);
    },
  );

  test('a text and a date you looked away from show what someone else saves', async () => {
    const { someoneElseSaves } = openProperties('---\ntask: send notes\ndue: 2026-01-05\n---\n');
    const task = page.getByRole('textbox', { name: 'task value' });
    const due = page.getByRole('textbox', { name: 'due value' });
    await due.fill('2026-02-07');
    fireEvent.blur(due.element());
    someoneElseSaves('---\ntask: send notes\ndue: 2026-03-01\n---\n');
    await expect.element(due).toHaveFocus();
    await expect.element(due).toHaveValue('Mar 1, 2026');

    await task.fill('send slides');
    fireEvent.blur(task.element());
    someoneElseSaves('---\ntask: call Alex\ndue: 2026-03-01\n---\n');
    await expect.element(task).toHaveFocus();
    await expect.element(task).toHaveValue('call Alex');

    await task.fill('call Bea');
    fireEvent.blur(task.element());
    await task.fill('call Bea today');
    someoneElseSaves('---\ntask: call Cem\ndue: 2026-03-01\n---\n');
    await task.fill('call Bea');
    fireEvent.blur(task.element());
    await expect.element(task).toHaveValue('call Cem');
  });

  test('a date you emptied stays so while you are in it, and gives way to what someone else saves', async () => {
    const { properties, someoneElseSaves } = openProperties(
      '---\ndue: 2026-01-05\nround: 1\n---\n',
    );
    const due = page.getByRole('textbox', { name: 'due value' });
    await due.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
    fireEvent.blur(due.element());
    someoneElseSaves('---\ndue: 2026-03-01\nround: 2\n---\n');
    await expect.element(page.getByRole('spinbutton', { name: 'round value' })).toHaveValue('2');
    expect(due.element()).toHaveValue('');

    await userEvent.tab();

    await expect.element(due).toHaveValue('Mar 1, 2026');
    expect(properties().due).toBe('2026-03-01');
  });

  test.each([
    { case: 'nobody else changed it, stands again', theirs: undefined, left: 10 },
    { case: 'someone else saved another, gives way to theirs', theirs: 48, left: 48 },
  ])(
    'the number from before your edit, put back after a look when $case',
    async ({ theirs, left }) => {
      const { properties, someoneElseSaves } = openProperties('---\nprice: 10\nround: 1\n---\n');
      const price = page.getByRole('spinbutton', { name: 'price value' });
      await price.fill('62.');
      fireEvent.blur(price.element());
      expect(properties().price).toBe(62);
      if (theirs !== undefined) {
        someoneElseSaves(`---\nprice: ${theirs}\nround: 2\n---\n`);
        await expect
          .element(page.getByRole('spinbutton', { name: 'round value' }))
          .toHaveValue('2');
      }

      await price.fill('10');
      await userEvent.keyboard('{Enter}');

      expect(properties().price).toBe(left);
      await expect.element(price).toHaveValue(String(left));
    },
  );

  test('a decimal comma put back as it was gives way to what someone else saves', async () => {
    await emulateComputerLocale('de-DE');
    const { properties, someoneElseSaves } = openProperties('---\nprice: 72.125\nround: 1\n---\n');
    const price = page.getByRole('spinbutton', { name: 'price value' });
    await expect.element(price).toHaveValue('72,125');
    await price.click();
    await userEvent.keyboard('{End} kg');
    someoneElseSaves('---\nprice: 80\nround: 2\n---\n');
    await expect.element(page.getByRole('spinbutton', { name: 'round value' })).toHaveValue('2');

    await userEvent.tab();

    await expect.element(price).toHaveValue('80');
    expect(properties().price).toBe(80);
  });

  test.each([
    { second: 'empty', expected: 10 },
    { second: 'the same, spelled otherwise', expected: 10 },
    { second: 'equal to theirs', expected: 48 },
    { second: 'refused', expected: 48 },
    { second: 'saved before theirs', expected: 48 },
    { second: 'equal to theirs, who take it back', expected: 62 },
  ])('Undo to the starting number after a second look, $second', async ({ second, expected }) => {
    const { properties, someoneElseSaves } = openProperties('---\nprice: 10\n---\n');
    const price = page.getByRole('spinbutton', { name: 'price value' });
    await price.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}62.');
    fireEvent.blur(price.element());
    expect(properties().price).toBe(62);

    const isTheirs = second.startsWith('equal to theirs');
    if (isTheirs) someoneElseSaves('---\nprice: 48\n---\n');
    if (second === 'refused') someoneElseSaves('---\nprice: &p 48\ncopy: *p\n---\n');
    const isSame = second.startsWith('the same');
    const next = second === 'empty' ? '{Backspace}' : isTheirs ? '48' : isSame ? '62.0' : '70';
    await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${next}`);
    fireEvent.blur(price.element());
    if (second === 'refused') await expect.element(page.getByText(UNCHECKED)).toBeVisible();
    if (second === 'saved before theirs') expect(properties().price).toBe(70);
    if (second === 'refused' || second === 'saved before theirs') {
      someoneElseSaves('---\nprice: 48\n---\n');
    }
    if (second.endsWith('take it back')) someoneElseSaves('---\nprice: 62\n---\n');

    await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');
    expect(price.element()).toHaveValue('10');
    await userEvent.keyboard('{Enter}');

    expect(properties().price).toBe(expected);
  });

  test('Undo leaves a number that reached the page just before blur', async () => {
    const { provider, properties } = openProperties('---\nprice: 10\n---\n');
    const price = page.getByRole('spinbutton', { name: 'price value' });
    await price.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}62.');
    fireEvent.blur(price.element());
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(price.element()).toHaveValue('10');

    const text = provider.document.getText('source');
    const start = text.toString().indexOf('62');
    provider.document.transact(() => {
      text.delete(start, 2);
      text.insert(start, '48');
    });
    price.element().blur();

    expect(properties().price).toBe(48);
  });

  test('an edit that arrives just before you leave the field stays', async () => {
    const { provider, source } = openProperties('---\ntask: send notes\n---\n');
    const task = page.getByRole('textbox', { name: 'task value' });
    await task.fill('send slides');

    const text = provider.document.getText('source');
    text.insert(text.toString().indexOf('\n---'), ' today');
    task.element().blur();

    expect(source()).toBe('---\ntask: send slides today\n---\n');
  });

  test('a second try after a refusal keeps what someone else saved in between', async () => {
    const { source, someoneElseSaves } = openProperties(
      '---\ntask: &task send notes\ncopy: *task\n---\n',
    );
    const task = page.getByRole('textbox', { name: 'task value' });
    await task.fill('send notes today');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText(UNCHECKED)).toBeVisible();
    await expect.element(task).toHaveValue('send notes today');

    someoneElseSaves('---\ntask: send slides\ncopy: done\n---\n');
    await task.click();
    await userEvent.keyboard('{Enter}');

    expect(source()).toBe('---\ntask: send slides today\ncopy: done\n---\n');
  });

  test('a refusal while you look at another window is not tried again by itself', async () => {
    const { source, someoneElseSaves } = openProperties(
      '---\ntask: &task send notes\ncopy: *task\n---\n',
    );
    const task = page.getByRole('textbox', { name: 'task value' });
    await task.fill('send notes today');
    fireEvent.blur(task.element());
    await expect.element(page.getByText(UNCHECKED)).toBeVisible();
    const repaired = '---\ntask: send slides\ncopy: done\n---\n';
    someoneElseSaves(repaired);

    window.dispatchEvent(new PageTransitionEvent('pagehide'));

    expect(source()).toBe(repaired);
    await expect.element(task).toHaveValue('send notes today');
  });

  test('what you typed is saved even when someone else has just broken the property block', async () => {
    const { provider, properties } = openProperties('---\ntask: send notes\n---');
    const task = page.getByRole('textbox', { name: 'task value' });
    await task.fill('send slides');
    const text = provider.document.getText('source');
    text.insert(text.length, 'x');
    expect(properties()).toEqual({});

    await userEvent.keyboard('{Enter}');

    expect(properties()).toEqual({ task: 'send slides' });
  });

  test.each([
    ['title', 'Blue', 'Blue', 'Green', 'Red', 'textbox'],
    ['count', '1', '1', '2', '3', 'spinbutton'],
    ['due', '2026-01-05', 'Jan 5, 2026', 'Jan 6, 2026', '2026-01-07', 'textbox'],
  ] as const)(
    'typing and erasing the change to %s leaves the new value alone',
    async (key, initial, before, typed, other, role) => {
      const note = (value: string) => `---\n${key}: ${value}\n---\n`;
      const { source, someoneElseSaves } = openProperties(note(initial));
      const field = page.getByRole(role, { name: `${key} value` });
      await field.fill(typed);
      someoneElseSaves(note(other));
      await field.fill(before);
      await userEvent.keyboard('{Enter}');
      expect(source()).toBe(note(other));
    },
  );
});

describe('Undo in a number you have just changed', () => {
  function pasteCell(input: Element, text: string) {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    fireEvent(
      input,
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }

  test.each([
    {
      change: 'a cell pasted from a spreadsheet',
      changed: '42.5',
      async act(input: Element) {
        await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
        pasteCell(input, '42.5\r\n');
      },
    },
    {
      change: 'a step by an arrow key',
      changed: '8',
      act: () => userEvent.keyboard('{ArrowUp}'),
    },
  ])('takes back $change and nothing saved before', async ({ changed, act }) => {
    const { properties } = openProperties('---\nnotes: hello\ncost: 7\n---\n');
    await userEvent.click(page.getByRole('textbox', { name: 'notes value' }));
    await userEvent.keyboard('{End} world{Enter}');
    const cost = page.getByRole('spinbutton', { name: 'cost value' });
    await userEvent.click(cost);
    await act(cost.element());
    await expect.element(cost).toHaveValue(changed);

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await expect.element(cost).toHaveValue('7');
    await userEvent.keyboard('{Enter}');
    expect(properties()).toEqual({ notes: 'hello world', cost: 7 });
  });

  test('takes a cell back on its own, apart from what you typed before and behind it', async () => {
    openProperties('---\ncost: 7\n---\n');
    const cost = page.getByRole('spinbutton', { name: 'cost value' });
    await userEvent.click(cost);
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}3');
    pasteCell(cost.element(), '2\r\n');
    await userEvent.keyboard('5');
    await expect.element(cost).toHaveValue('325');

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await expect.element(cost).toHaveValue('32');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await expect.element(cost).toHaveValue('3');
  });
});
