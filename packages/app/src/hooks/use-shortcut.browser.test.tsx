import { cleanup, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/base-dialog';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { usePaletteShortcut, useShortcut } from './use-shortcut';

afterEach(cleanup);

const MOD = primaryModifierKey();
const press = (key: string) => userEvent.keyboard(`{${MOD}>}${key}{/${MOD}}`);

function watchDefaults(): boolean[] {
  const prevented: boolean[] = [];
  const note = (event: KeyboardEvent) => {
    if (event.key.length === 1) prevented.push(event.defaultPrevented);
  };
  document.defaultView?.addEventListener('keydown', note);
  onTestFinished(() => document.defaultView?.removeEventListener('keydown', note));
  return prevented;
}

function OtherDialog({ open }: { open: boolean }) {
  return (
    <Dialog open={open}>
      <DialogContent>
        <DialogTitle>Rename page</DialogTitle>
        <DialogDescription>Choose another name.</DialogDescription>
      </DialogContent>
    </Dialog>
  );
}

describe('a shortcut', () => {
  function Agents({
    run,
    enabled,
    dialogOpen = false,
  }: {
    run: () => void;
    enabled?: boolean;
    dialogOpen?: boolean;
  }) {
    useShortcut('toggle-agent-panel', run, { enabled });
    return <OtherDialog open={dialogOpen} />;
  }

  test('runs what the last render gave it and stops the browser acting on the key', async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = renderWithI18n(<Agents run={first} />);
    rerender(<Agents run={latest} />);
    const prevented = watchDefaults();

    await press('l');

    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(prevented).toEqual([true]);
  });

  test('waits while a dialog is open, and works again once it closes', async () => {
    const run = vi.fn();
    const { rerender } = renderWithI18n(<Agents run={run} dialogOpen />);
    expect(await screen.findByRole('dialog', { name: 'Rename page' })).toBeVisible();

    await press('l');
    expect(run).not.toHaveBeenCalled();
    rerender(<Agents run={run} />);
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await press('l');

    expect(run).toHaveBeenCalledTimes(1);
  });

  test('does nothing while it is turned off', async () => {
    const run = vi.fn();
    const { rerender } = renderWithI18n(<Agents run={run} enabled={false} />);

    await press('l');
    expect(run).not.toHaveBeenCalled();
    rerender(<Agents run={run} enabled />);
    await press('l');

    expect(run).toHaveBeenCalledTimes(1);
  });

  test('one that listens first still runs over a part that keeps keys to itself', async () => {
    const before = vi.fn();
    const after = vi.fn();
    function Page() {
      useShortcut('toggle-agent-panel', before, { capture: true });
      useShortcut('toggle-agent-panel', after);
      return <Button onKeyDown={(event) => event.nativeEvent.stopPropagation()}>Terminal</Button>;
    }
    renderWithI18n(<Page />);
    screen.getByRole('button', { name: 'Terminal' }).focus();

    await press('l');

    expect(before).toHaveBeenCalledTimes(1);
    expect(after).not.toHaveBeenCalled();
  });
});

describe('the palette shortcut', () => {
  function Host({ otherDialog = false }: { otherDialog?: boolean }) {
    const [open, setOpen] = useState(false);
    usePaletteShortcut(open, setOpen);
    return (
      <>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger render={<Button />}>Search</DialogTrigger>
          <DialogContent>
            <DialogTitle>Palette</DialogTitle>
            <DialogDescription>Search files and commands.</DialogDescription>
          </DialogContent>
        </Dialog>
        <OtherDialog open={otherDialog} />
      </>
    );
  }

  test.each(['k', 'p'])(
    '%s opens the palette, and closes it while it is the open layer',
    async (key) => {
      renderWithI18n(<Host />);

      await press(key);
      expect(await screen.findByRole('dialog', { name: 'Palette' })).toBeVisible();
      await press(key);

      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  test('over another dialog it opens nothing, and the browser does not print or search either', async () => {
    renderWithI18n(<Host otherDialog />);
    expect(await screen.findByRole('dialog', { name: 'Rename page' })).toBeVisible();
    const prevented = watchDefaults();

    await press('k');
    expect(screen.queryByRole('dialog', { name: 'Palette' })).toBeNull();
    await press('p');

    expect(prevented).toEqual([true, true]);
    expect(screen.queryByRole('dialog', { name: 'Palette' })).toBeNull();
  });
});
