import { fireEvent } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  button,
  newName,
  newValue,
  openProperties,
  shownProperties,
} from './property-panel.test-helper';

withAppStylesheet();

const METADATA = '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n---\n';

const firstItemRemove = page.getByRole('button', { name: 'Remove item 1', exact: true });

test('converting tags to a list keeps each name in its own entry', async () => {
  const { properties } = openProperties('---\ntags: "#project, meeting notes"\n---\n');
  await button(page, 'tags type: Text. Click to change.').click();
  await page.getByRole('menuitemradio', { name: 'List' }).click();
  await expect.poll(() => properties().tags).toEqual(['project', 'meeting', 'notes']);
});

test('Remove takes a property off the page, whether it holds a value or other properties', async () => {
  const { properties } = openProperties(
    '---\ntitle: A\nstatus: draft\nmetadata:\n  author: Inkeep\n---\n',
  );
  await button(page, 'Remove metadata').click();
  await expect.poll(properties).toEqual({ title: 'A', status: 'draft' });

  await button(page, 'Remove title').click();
  await expect.poll(properties).toEqual({ status: 'draft' });
});

test('a property is not renamed until its new name is finished, after a look at another window', async () => {
  const { properties } = openProperties('---\nprice: 12\n---\n');
  await page.getByRole('button', { name: 'price', exact: true }).click();
  const rename = page.getByRole('textbox', { name: 'Rename price', exact: true });
  await rename.fill('price per ');
  fireEvent.blur(rename.element());
  await expect.element(rename).toHaveFocus();
  expect(properties()).toEqual({ price: 12 });

  await userEvent.keyboard('hour{Enter}');

  expect(properties()).toEqual({ 'price per hour': 12 });
});

test('a new property whose name the page already uses is refused, and the value there stays', async () => {
  const before = '---\ntitle: A\n---\n';
  const { source } = openProperties(before);
  await button(page, 'Add property').click();
  await newName(page).fill('title');
  await newValue(page, 'title').fill('B');
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText('Property "title" already exists')).toBeVisible();
  expect(source()).toBe(before);
});

test('a page whose properties cannot be read says that they have a formatting error', async () => {
  openProperties('---\n: : : invalid\n---\n# Body\n');

  await expect
    .element(page.getByRole('alert'))
    .toMatchTextContent(/^The properties block at the top of this doc has a formatting error\./);
  await expect.element(page.getByRole('alert')).toBeVisible();
});

describe('a property inside another', () => {
  test('Enter in a new one asks for a value, then saves it after its siblings', async () => {
    const { source } = openProperties(METADATA);
    await button(page, 'Add property to metadata').click();
    await newName(page).fill('license');
    await userEvent.tab();
    await expect.element(newValue(page, 'license')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('Value is required')).toBeVisible();
    expect(shownProperties()).toEqual(['metadata', 'version', 'author']);
    expect(source()).toBe(METADATA);

    await newValue(page, 'license').fill('MIT');
    await userEvent.keyboard('{Enter}');

    await expect
      .poll(source)
      .toBe('---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n  license: MIT\n---\n');
  });

  test('one click on Add saves a new one, with the value still being typed', async () => {
    const { source } = openProperties(METADATA);
    await button(page, 'Add property to metadata').click();
    await newName(page).fill('license');
    await newValue(page, 'license').fill('MIT');
    await expect.element(newValue(page, 'license')).toHaveFocus();
    await button(page, 'Add').click();

    await expect
      .poll(source)
      .toBe('---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n  license: MIT\n---\n');
  });

  test('a new one whose name is taken is refused, and says so', async () => {
    const { source } = openProperties(METADATA);
    await button(page, 'Add property to metadata').click();
    await newName(page).fill('version');
    await newValue(page, 'version').fill('whatever');
    await userEvent.tab();
    await button(page, 'Add').click();

    await expect.element(page.getByText('Property "version" already exists')).toBeVisible();
    expect(source()).toBe(METADATA);
  });

  test('removing one leaves its siblings', async () => {
    const { properties } = openProperties(
      '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n  license: MIT\n---\n',
    );

    await button(page, 'Remove version').click();
    expect(properties()).toEqual({ metadata: { author: 'Inkeep', license: 'MIT' } });
  });

  test('a renamed one keeps its place', async () => {
    const { properties, source } = openProperties(
      '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n  license: MIT\n---\n',
    );

    await page.getByRole('button', { name: 'author', exact: true }).click();
    const rename = page.getByRole('textbox', { name: 'Rename author', exact: true });
    await rename.fill('maintainer');
    await expect.element(rename).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    expect(properties()).toEqual({
      metadata: { version: '1.0.0', maintainer: 'Inkeep', license: 'MIT' },
    });
    const fenced = source();
    expect(fenced.indexOf('version:')).toBeLessThan(fenced.indexOf('maintainer:'));
    expect(fenced.indexOf('maintainer:')).toBeLessThan(fenced.indexOf('license:'));
  });

  test('a value two levels down is saved in its place', async () => {
    const { properties } = openProperties(
      '---\nouter:\n  inner:\n    leaf: "old"\n    other: keep\ntitle: Page\n---\n',
    );

    await page.getByRole('button', { name: 'Expand inner', exact: true }).click();
    const leaf = page.getByRole('textbox', { name: 'leaf value', exact: true });
    await expect.element(leaf).toHaveValue('old');
    await leaf.fill('new');
    await expect.element(leaf).toHaveFocus();
    await userEvent.tab();

    expect(properties()).toEqual({
      outer: { inner: { leaf: 'new', other: 'keep' } },
      title: 'Page',
    });
  });

  test('renaming one to the name of a sibling is refused, and says so', async () => {
    const { properties } = openProperties(
      '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n---\n',
    );

    await page.getByRole('button', { name: 'version', exact: true }).click();
    const rename = page.getByRole('textbox', { name: 'Rename version', exact: true });
    await rename.fill('author');
    await expect.element(rename).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect
      .element(page.getByTestId('property-name-rename-error'))
      .toMatchTextContent(/author/);
    expect(properties()).toEqual({ metadata: { version: '1.0.0', author: 'Inkeep' } });
  });
});

describe('a list of items with properties', () => {
  test('a new item goes to the end, and a value in one item is saved in that item', async () => {
    const { properties } = openProperties('---\nauthors:\n  - name: A\n  - name: B\n---\n');

    await button(page, 'Add item to authors').click();
    expect(properties()).toEqual({ authors: [{ name: 'A' }, { name: 'B' }, {}] });

    const names = page.getByRole('textbox', { name: 'name value', exact: true });
    await expect.element(names).toHaveLength(2);
    const second = names.nth(1);
    await expect.element(second).toHaveValue('B');
    await second.fill('Bee');
    await expect.element(second).toHaveFocus();
    await userEvent.tab();
    expect(properties()).toEqual({ authors: [{ name: 'A' }, { name: 'Bee' }, {}] });
  });

  test('removing an item leaves the others in order', async () => {
    const { properties } = openProperties(
      '---\nauthors:\n  - name: A\n  - name: B\n  - name: C\n---\n',
    );

    await firstItemRemove.click();
    expect(properties()).toEqual({ authors: [{ name: 'B' }, { name: 'C' }] });
  });

  test('removing the only item removes the property', async () => {
    const { properties } = openProperties('---\nauthors:\n  - name: Solo\n---\n');

    await firstItemRemove.click();
    expect(properties()).toEqual({});
  });

  test('the reason an item could not be removed goes away once it is removed', async () => {
    const withEmptyItem = '---\nauthors:\n  - name: A\n  - null\n  - name: B\n---\n';
    const { properties, source, someoneElseSaves } = openProperties(withEmptyItem);
    const reason = page.getByText(/^This change cannot be checked here/);
    await firstItemRemove.click();
    await expect.element(reason).toBeVisible();
    expect(source()).toBe(withEmptyItem);

    someoneElseSaves('---\nauthors:\n  - name: A\n  - name: B\n---\n');
    await firstItemRemove.click();

    await expect.element(reason).not.toBeInTheDocument();
    expect(properties()).toEqual({ authors: [{ name: 'B' }] });
  });
});

describe('PropertyPanel — where the keyboard goes', () => {
  const FENCED =
    '---\ntitle: Trip\nmeta:\n  kind: x\n  size: 2\nlabels: [a, b, c]\nrows:\n  - n: 1\n  - n: 2\n  - n: 3\nowner: Ana\nsteps: [d, e, e]\ntags: [z]\n---\n';

  test.each([
    { removed: ['title'], next: 'Drag meta to reorder' },
    { removed: ['kind'], next: 'Drag size to reorder' },
    { removed: ['tags'], next: 'Add property' },
    { removed: ['a'], next: 'Remove b' },
    { removed: ['b'], next: 'Remove c' },
    { removed: ['c'], next: 'Remove b' },
    { removed: ['d'], next: 'Remove e' },
    { removed: ['item 1'], next: 'Remove item 1' },
    { removed: ['item 3'], next: 'Remove item 2' },
    { removed: ['item 1', 'item 1', 'item 1'], next: 'Drag owner to reorder' },
  ])('removing $removed moves focus to "$next"', async ({ removed, next }) => {
    openProperties(FENCED);

    for (const name of removed) await button(page, `Remove ${name}`).click();

    await expect.element(button(page, next).first()).toHaveFocus();
  });

  test('after the only entry of a new list that is not saved yet, it moves to Cancel', async () => {
    openProperties('---\nowner: Ana\n---\n');
    await button(page, 'Add property').click();
    await page.getByRole('button', { name: /^New property type/ }).click();
    await page.getByRole('menuitemradio', { name: 'List' }).click();
    await newName(page).fill('labels');
    await newValue(page, 'labels').fill('a');
    await userEvent.keyboard('{Enter}');
    await expect.element(button(page, 'Add')).toBeEnabled();

    await button(page, 'Remove a').click();

    await expect.element(button(page, 'Add')).toBeDisabled();
    await expect.element(button(page, 'Cancel')).toHaveFocus();
  });

  test('after the only entry of a list, a second Enter does not remove the list', async () => {
    const { properties } = openProperties('---\nlabels: [a]\nowner: Ana\n---\n');
    const remove = page.getByRole('button', { name: 'Remove a', exact: true });
    await remove.click({ trial: true });
    remove.element().focus();

    await userEvent.keyboard('{Enter}');
    await expect.element(remove).not.toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{Escape}');

    expect(properties()).toEqual({ labels: [], owner: 'Ana' });
  });

  describe.each([
    { on: 'without tags', yaml: '', tags: {} },
    { on: 'with tags', yaml: 'tags: [z]\n', tags: { tags: ['z'] } },
  ])('on a page $on', ({ yaml, tags }) => {
    test.each([
      {
        edit: 'a value saved with Enter',
        make: async () => {
          await page.getByRole('textbox', { name: 'owner value' }).fill('Bo');
          await userEvent.keyboard('{Enter}');
        },
        saved: { owner: 'Bo' },
        row: 'owner',
      },
      {
        edit: 'a new name',
        make: async () => {
          await page.getByRole('button', { name: 'owner', exact: true }).click();
          await page.getByRole('textbox', { name: 'Rename owner' }).fill('author');
          await userEvent.keyboard('{Enter}');
        },
        saved: { author: 'Ana' },
        row: 'author',
      },
      {
        edit: 'a new property',
        make: async () => {
          await button(page, 'Add property').click();
          await newName(page).fill('due');
          await newValue(page, 'due').fill('soon');
          await userEvent.keyboard('{Enter}');
        },
        saved: { owner: 'Ana', due: 'soon' },
        row: 'due',
      },
    ])('$edit leaves the keyboard on its property', async ({ make, saved, row }) => {
      const { properties } = openProperties(`---\ntitle: Trip\nowner: Ana\n${yaml}---\n`);

      await make();

      await expect.poll(properties).toEqual({ title: 'Trip', ...tags, ...saved });
      await expect.element(page.getByRole('group', { name: row, exact: true })).toHaveFocus();
    });
  });
});
