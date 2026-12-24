import { cleanup, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PageCoverWidget, PageIconWidget } from './PageHeaderWidgets';

afterEach(cleanup);

const leaveField = () => userEvent.click(page.getByRole('button', { name: 'Elsewhere' }));

const FIELDS: readonly [name: string, field: (value: string, commits: string[]) => ReactNode][] = [
  [
    'icon',
    (value, commits) => (
      <PageIconWidget keyName="icon" value={value} onCommit={(next) => commits.push(next)} />
    ),
  ],
  [
    'cover',
    (value, commits) => (
      <PageCoverWidget keyName="cover" value={value} onCommit={(next) => commits.push(next)} />
    ),
  ],
];

describe.each(FIELDS)('the text field of a page %s', (name, field) => {
  const input = page.getByRole('textbox', { name: `${name} value` });

  function renderField(value: string) {
    const commits: string[] = [];
    const shown = (next: string) => (
      <>
        {field(next, commits)}
        <Button type="button">Elsewhere</Button>
      </>
    );
    const { rerender } = renderWithI18n(shown(value));
    return { commits, arrives: (next: string) => rerender(shown(next)) };
  }

  test('shows a value that arrives while it has the focus, and leaving it untouched saves nothing', async () => {
    const { commits, arrives } = renderField('one');
    await userEvent.click(input);
    arrives('two');
    await leaveField();

    await expect.element(input).toHaveValue('two');
    expect(commits).toEqual([]);
  });

  test('Enter saves what was typed once', async () => {
    const { commits } = renderField('');
    await userEvent.fill(input, 'one');
    await userEvent.keyboard('{Enter}');

    await expect.element(input).not.toHaveFocus();
    expect(commits).toEqual(['one']);
  });

  test('Escape drops what was typed', async () => {
    const { commits } = renderField('one');
    await userEvent.fill(input, 'something else');
    await userEvent.keyboard('{Escape}');

    await expect.element(input).toHaveValue('one');
    expect(commits).toEqual([]);
  });

  test.each(['Enter', 'Escape'])(
    '%s that belongs to an input method leaves the field open',
    async (key) => {
      const { commits } = renderField('');
      await userEvent.fill(input, 'にほん');
      fireEvent.keyDown(input.element(), { key, isComposing: true });

      await expect.element(input).toHaveFocus();
      await expect.element(input).toHaveValue('にほん');
      expect(commits).toEqual([]);
    },
  );
});
