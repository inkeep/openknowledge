import { openSearchPanel, search } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import { act, cleanup, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
} from './base-alert-dialog';
import { Button } from './base-button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from './base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './base-dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './base-select';
import { BaseToaster } from './base-toast';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './base-tooltip';
import { Input } from './input';

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.unstubAllGlobals();
});

test('closing a toast leaves a modal dialog open with its input intact', async () => {
  renderWithI18n(
    <>
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent>
          <DialogTitle>Create theme</DialogTitle>
          <Input aria-label="Theme name" />
        </DialogContent>
      </Dialog>
      <BaseToaster />
    </>,
  );
  act(() => {
    toast.show({ title: 'Theme saved', tone: 'success', lifetime: { kind: 'until-closed' } });
  });
  const closeToast = await screen.findByRole('button', { name: 'Close toast' });
  await userEvent.click(screen.getByRole('button', { name: 'Open' }));
  const dialog = screen.getByRole('dialog', { name: 'Create theme' });
  await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Theme name' }), 'Evening');
  const toastMessage = page.getByText('Theme saved', { exact: true });
  await expect.element(toastMessage).toBeVisible();

  await userEvent.click(closeToast);

  await expect.element(toastMessage).not.toBeInTheDocument();
  const openDialog = screen.getByRole('dialog', { name: 'Create theme' });
  expect(openDialog).toBeVisible();
  expect(within(openDialog).getByRole('textbox', { name: 'Theme name' })).toHaveValue('Evening');
});

test('closing a Base notice preserves the draft and typing focus in a Base dialog', async () => {
  renderWithI18n(
    <>
      <Dialog>
        <DialogTrigger>Open editor</DialogTrigger>
        <DialogContent>
          <DialogTitle>Edit theme</DialogTitle>
          <DialogDescription>Name this theme.</DialogDescription>
          <Input aria-label="Theme name" />
        </DialogContent>
      </Dialog>
      <BaseToaster />
    </>,
  );
  act(() => {
    toast.show({ title: 'Theme saved', lifetime: { kind: 'until-closed' } });
  });
  const notice = page
    .getByRole('region', { name: 'Notifications' })
    .getByRole('dialog', { name: 'Theme saved' });
  const close = notice.getByRole('button', { name: 'Close toast' });
  await expect.element(close).toBeVisible();
  await page.getByRole('button', { name: 'Open editor' }).click();
  const field = page
    .getByRole('dialog', { name: 'Edit theme' })
    .getByRole('textbox', { name: 'Theme name' });
  await field.fill('Evening');
  await expect.element(field).toHaveFocus();
  const shown = notice.element();
  const button = close.element();
  const box = button.getBoundingClientRect();
  expect(
    button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
  ).toBe(true);
  await close.click();
  await vi.waitFor(() => expect(shown).not.toBeInTheDocument());
  expect(field.element()).toHaveFocus();
  await userEvent.keyboard(' sky');
  expect(field.element()).toHaveValue('Evening sky');
});

describe('Escape with a layer open inside the dialog', () => {
  function LetterDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
    const [letter, setLetter] = useState('alpha');
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>New file</DialogTitle>
          <Select
            value={letter}
            onValueChange={(next) => {
              if (next !== null) setLetter(next);
            }}
          >
            <SelectTrigger aria-label="Brain">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="alpha">Alpha</SelectItem>
              <SelectItem value="beta">Beta</SelectItem>
            </SelectContent>
          </Select>
        </DialogContent>
      </Dialog>
    );
  }

  test('Escape in an open select closes only the select, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <>
        <LetterDialog onOpenChange={onOpenChange} />
        <BaseToaster />
      </>,
    );
    act(() => {
      toast.show({ title: 'Saved draft', lifetime: { kind: 'until-closed' } });
    });
    await expect.element(page.getByRole('dialog', { name: 'Saved draft' })).toBeVisible();
    await userEvent.click(await screen.findByRole('combobox', { name: 'Brain' }));
    expect(await screen.findByRole('option', { name: 'Beta' })).toBeVisible();
    const focusedOption = await vi.waitFor(() => {
      const focused = document.activeElement;
      expect(screen.getByRole('listbox').contains(focused)).toBe(true);
      return focused;
    });
    await userEvent.keyboard('{F6}');
    expect(document.activeElement).toBe(focusedOption);

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'New file' })).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });

  test('Escape in an open dropdown menu closes only the menu, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Share page</DialogTitle>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button />}>Access</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Anyone with the link</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Share page' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Access' }));
    expect(await screen.findByRole('menuitem', { name: 'Anyone with the link' })).toBeVisible();
    await expect.element(page.getByRole('menu')).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });

  test('Escape in an open context menu closes only the menu, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Recent brains</DialogTitle>
          <ContextMenu>
            <ContextMenuTrigger>Handbook</ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>Remove from recent brains</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Recent brains' });
    await userEvent.click(within(dialog).getByText('Handbook'), { button: 'right' });
    expect(
      await screen.findByRole('menuitem', { name: 'Remove from recent brains' }),
    ).toBeVisible();
    await expect.element(page.getByRole('menu')).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });

  test('Escape with a tooltip showing closes only the tooltip, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <TooltipProvider>
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Screenshot preview</DialogTitle>
            <Tooltip>
              <TooltipTrigger render={<Button>Remove</Button>} />
              <TooltipContent>Remove the screenshot</TooltipContent>
            </Tooltip>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Screenshot preview' });
    await userEvent.hover(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Remove the screenshot');

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });
});

test('on the desktop host a dialog hosting an alert dialog keeps a drag strip for each', async () => {
  vi.stubGlobal('okDesktop', {});
  renderWithI18n(
    <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogTitle>Add to cloud</DialogTitle>
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogTitle>Stop setup?</AlertDialogTitle>
            <AlertDialogCancel>Keep going</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>,
  );

  await screen.findByRole('alertdialog', { name: 'Stop setup?' });

  expect(screen.getByTestId('dialog-drag-strip')).toBeInTheDocument();
  expect(screen.getByTestId('alert-dialog-drag-strip')).toBeInTheDocument();
});

describe('the window drag band above an open dialog', () => {
  withAppStylesheet();

  async function openTallDialog() {
    renderWithI18n(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Settings</DialogTitle>
          <DialogBody>
            <div className="h-[200dvh]" />
          </DialogBody>
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await vi.waitFor(() => expect(dialog.getAnimations()).toHaveLength(0));
    return dialog;
  }

  function appRegion(element: Element) {
    return getComputedStyle(element).getPropertyValue('-webkit-app-region');
  }

  test('on the desktop host the band is a drag region over the backdrop, is never the hit target itself, and stays clear of the tallest dialog', async () => {
    vi.stubGlobal('okDesktop', {});
    const dialog = await openTallDialog();
    const strip = screen.getByTestId('dialog-drag-strip');
    const backdrop = document.querySelector('[data-slot="dialog-overlay"]');
    if (backdrop === null) throw new Error('The dialog shows no backdrop');
    const band = strip.getBoundingClientRect();

    expect([backdrop, strip, dialog].map(appRegion)).toEqual(['no-drag', 'drag', 'no-drag']);
    expect(backdrop.compareDocumentPosition(strip)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(strip.compareDocumentPosition(dialog)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(band).toMatchObject({ top: 0, left: 0, width: window.innerWidth });
    expect(band.height).toBeGreaterThan(0);
    expect(document.elementFromPoint(band.width / 2, band.height / 2)).toBe(backdrop);
    expect(dialog.getBoundingClientRect().top).toBeGreaterThanOrEqual(band.bottom);
  });

  test('a menu opened inside the dialog takes the band out of the drag region', async () => {
    vi.stubGlobal('okDesktop', {});
    renderWithI18n(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <DropdownMenu>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Rename</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </DialogContent>
      </Dialog>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Actions' }));
    await screen.findByRole('menu');

    expect(appRegion(screen.getByTestId('dialog-drag-strip'))).toBe('no-drag');
  });

  test('off the desktop host there is no band, and the tallest dialog uses that room', async () => {
    const dialog = await openTallDialog();

    expect(screen.queryByTestId('dialog-drag-strip')).toBeNull();
    expect(dialog.getBoundingClientRect().top).toBeLessThan(48);
  });
});

describe('a dialog over an editor with its Find bar open', () => {
  withAppStylesheet();

  test('covers the bar', async () => {
    const editor = new EditorView({ doc: 'garden plan', extensions: [search()] });
    editor.dom.style.cssText = 'position: fixed; inset: 0';
    document.body.append(editor.dom);
    onTestFinished(() => {
      editor.destroy();
      editor.dom.remove();
    });
    openSearchPanel(editor);
    const findBar = editor.dom.querySelector('.cm-search');
    if (findBar === null) throw new Error('The editor shows no Find bar');
    const { left, top, width, height } = findBar.getBoundingClientRect();
    const middle = [left + width / 2, top + height / 2] as const;
    expect(findBar.contains(document.elementFromPoint(...middle))).toBe(true);

    renderWithI18n(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Report a bug</DialogTitle>
          <DialogBody>
            <div className="h-[200dvh]" />
          </DialogBody>
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
    await vi.waitFor(() => expect(dialog.getAnimations()).toHaveLength(0));

    expect(dialog.getBoundingClientRect().bottom).toBeGreaterThan(middle[1]);
    expect(findBar.contains(document.elementFromPoint(...middle))).toBe(false);
  });
});
