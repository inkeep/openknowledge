import { cleanup, render, screen } from '@testing-library/react';
import { Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { translateTextLikeChrome } from '../../test-utils/browser-translation.test-helper';
import { Button } from './base-button';

afterEach(cleanup);

const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"/>')}`;

function SaveForm({ onSave }: { onSave: () => void }) {
  const [saving, setSaving] = useState(false);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
        setSaving(true);
      }}
    >
      <input aria-label="Name" />
      <Button type="submit" pending={saving}>
        Save
      </Button>
      <Button onClick={() => setSaving(false)}>Finish saving</Button>
    </form>
  );
}

test('a button keeps focus while the work it started runs, and takes no second press', async () => {
  const onSave = vi.fn();
  render(<SaveForm onSave={onSave} />);
  const save = screen.getByRole('button', { name: 'Save' });
  save.focus();

  await userEvent.keyboard('{Enter}');
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(save).toHaveAttribute('aria-busy', 'true');
  expect(save).toHaveAttribute('aria-disabled', 'true');
  expect(save).toHaveAccessibleName('Save');
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard(' ');

  expect(document.activeElement).toBe(save);
  expect(onSave).toHaveBeenCalledTimes(1);

  screen.getByRole('button', { name: 'Finish saving' }).click();
  await vi.waitFor(() => expect(save).not.toHaveAttribute('aria-busy'));
  await userEvent.keyboard('{Enter}');

  expect(onSave).toHaveBeenCalledTimes(2);
});

test('Tab reaches a button that is unavailable yet takes focus, which does nothing when pressed and submits nothing', async () => {
  const onPress = vi.fn();
  const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
  render(
    <form onSubmit={onSubmit}>
      <Button>Preview</Button>
      <Button type="submit" disabled focusableWhenDisabled onClick={onPress}>
        Save
      </Button>
    </form>,
  );
  const save = screen.getByRole('button', { name: 'Save' });
  screen.getByRole('button', { name: 'Preview' }).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(save);

  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard(' ');
  save.click();

  expect(onPress).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
});

test.each([
  ['F5', { key: 'F5' }],
  ['Ctrl+R', { key: 'r', ctrlKey: true }],
  ['Alt+Left', { key: 'ArrowLeft', altKey: true }],
])('the browser still gets %s while the focused button works', (_chord, key) => {
  render(<Button pending>Save</Button>);
  const save = screen.getByRole('button', { name: 'Save' });
  save.focus();

  const press = new KeyboardEvent('keydown', { ...key, bubbles: true, cancelable: true });
  save.dispatchEvent(press);

  expect(press.defaultPrevented).toBe(false);
});

test('Enter in a field does not submit a form that is already saving', async () => {
  const onSave = vi.fn();
  render(<SaveForm onSave={onSave} />);
  screen.getByRole('textbox', { name: 'Name' }).focus();

  await userEvent.keyboard('{Enter}');
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
  await userEvent.keyboard('{Enter}');

  expect(onSave).toHaveBeenCalledTimes(1);
});

test('a translated button can start and finish its work', () => {
  const { container, rerender } = render(<Button>Save</Button>);
  translateTextLikeChrome(container);

  rerender(<Button pending>Save</Button>);
  expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
  rerender(<Button>Save</Button>);

  expect(screen.getByRole('button', { name: 'Save' })).not.toHaveAttribute('aria-busy');
});

describe('with the app stylesheet', () => {
  withAppStylesheet();

  test('double-clicking Save submits once and keeps focus on the busy button', async () => {
    const onSave = vi.fn();
    const onRowPress = vi.fn();
    render(
      <section onPointerDown={onRowPress}>
        <SaveForm onSave={onSave} />
      </section>,
    );
    const save = screen.getByRole('button', { name: 'Save' });

    await userEvent.dblClick(save);

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onRowPress).toHaveBeenCalledTimes(1);
    expect(save).toHaveAttribute('aria-busy', 'true');
    expect(save).toHaveFocus();
  });

  test.each([
    ['drawn', <Trash2Icon key="icon" data-testid="icon" />],
    ['picture', <img key="icon" data-testid="icon" alt="" src={PICTURE} className="size-4" />],
  ])('the busy mark takes the place of the %s icon a button carries', (_kind, icon) => {
    const button = (pending: boolean) => (
      <Button size="icon" aria-label="Delete" pending={pending}>
        {icon}
      </Button>
    );
    const { rerender } = render(button(false));
    expect(screen.getByTestId('icon')).toBeVisible();

    rerender(button(true));

    const marks = [...screen.getByRole('button', { name: 'Delete' }).querySelectorAll('svg, img')];
    const shown = marks.filter((mark) => mark.checkVisibility());
    expect(shown).toHaveLength(1);
    expect(shown).not.toContain(screen.getByTestId('icon'));
  });
});
