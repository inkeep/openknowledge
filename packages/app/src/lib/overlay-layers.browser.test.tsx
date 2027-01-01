import { screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Collapsible, CollapsibleContent } from '@/components/ui/base-collapsible';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/base-tooltip';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { isOverlayLayerOpen, isTooltipOpen } from './overlay-layers';
import { installTextHistoryGuard } from './text-history-guard';

function OpenCombobox() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox items={['English']} multiple defaultOpen>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Languages" />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxList>
          {(language: string) => (
            <ComboboxItem key={language} value={language}>
              {language}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

test.for<{ layer: string; shows: string; open: ReactElement }>([
  {
    layer: 'an alert dialog',
    shows: 'alertdialog',
    open: (
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Stop uploads?</AlertDialogTitle>
        </AlertDialogContent>
      </AlertDialog>
    ),
  },
  {
    layer: 'a menu',
    shows: 'menu',
    open: (
      <DropdownMenu open>
        <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Rename</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ),
  },
  {
    layer: 'a select',
    shows: 'listbox',
    open: (
      <Select open items={[{ value: 'all', label: 'All' }]} defaultValue="all">
        <SelectTrigger aria-label="Show">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All</SelectItem>
        </SelectContent>
      </Select>
    ),
  },
  { layer: 'a combobox', shows: 'listbox', open: <OpenCombobox /> },
])('$layer that is open holds the keyboard', async ({ shows, open }) => {
  renderWithI18n(open);
  await screen.findByRole(shows);

  expect(isOverlayLayerOpen()).toBe(true);
});

test('Undo and Redo in a field whose own list is open stay with the typing in that field', async () => {
  onTestFinished(installTextHistoryGuard());
  renderWithI18n(
    <>
      <textarea aria-label="Page" />
      <OpenCombobox />
    </>,
  );
  const behind = page.getByRole('textbox', { name: 'Page', includeHidden: true });
  const field = page.getByRole('combobox', { name: 'Languages' });
  const list = page.getByRole('listbox');
  const undo = () => userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  const typeBehind = async () => {
    behind.element().focus();
    await userEvent.keyboard('Notes');
    await expect.element(behind).toHaveValue('Notes');
  };

  await typeBehind();
  await undo();
  await expect.element(behind).toHaveValue('');
  await field.click();
  await expect.element(list).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  await expect.element(behind).toHaveValue('');

  await typeBehind();
  await field.click();
  await userEvent.keyboard('Eng');
  await expect.element(field).toHaveValue('Eng');
  await expect.element(list).toBeVisible();
  await undo();
  await expect.element(field).toHaveValue('');
  await undo();
  await expect.element(behind).toHaveValue('Notes');
});

function historyKeys() {
  onTestFinished(installTextHistoryGuard());
  const keys: KeyboardEvent[] = [];
  const listener = (event: KeyboardEvent) => {
    if (/^[yz]$/i.test(event.key)) keys.push(event);
  };
  window.addEventListener('keydown', listener);
  onTestFinished(() => window.removeEventListener('keydown', listener));
  return async () => {
    keys.length = 0;
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
    return keys.map(({ defaultPrevented }) => !defaultPrevented);
  };
}

test('in Firefox, Undo and Redo outside of a text go to the text in sight that had the keyboard last, and never to the browser', async () => {
  const agent = vi
    .spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue('Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0');
  onTestFinished(() => agent.mockRestore());
  const press = historyKeys();
  const view = renderWithI18n(
    <>
      <button type="button">Beside</button>
      <input type="checkbox" aria-label="Always" />
    </>,
  );
  const steps: string[] = [];
  const addText = (name: string) => {
    const text = view.container.appendChild(document.createElement('div'));
    text.contentEditable = 'true';
    text.innerHTML = `${name} <span contenteditable="false"><button type="button">Copy</button><i contenteditable="plaintext-only">title</i></span>`;
    text.addEventListener('beforeinput', ({ inputType, target }) => {
      if (inputType.startsWith('history') && target === text) steps.push(`${name} ${inputType}`);
    });
    return {
      text,
      copy: text.querySelector('button') as HTMLElement,
      title: text.querySelector('i') as HTMLElement,
    };
  };
  const left = addText('left');
  const right = addText('right');
  const pressedAfter = async (keyboardOn: readonly HTMLElement[]) => {
    for (const element of keyboardOn) element.focus();
    steps.length = 0;
    expect(await press()).toEqual([false, false]);
    return [...steps];
  };
  const both = (name: string) => [`${name} historyUndo`, `${name} historyRedo`];
  const beside = page.getByRole('button', { name: 'Beside' }).element() as HTMLElement;
  const checkbox = page.getByRole('checkbox', { name: 'Always' }).element() as HTMLElement;

  expect(await pressedAfter([beside])).toEqual([]);
  expect(await pressedAfter([left.text, beside])).toEqual(both('left'));
  expect(await pressedAfter([right.text, checkbox])).toEqual(both('right'));
  expect(await pressedAfter([left.copy])).toEqual(both('left'));
  expect(await pressedAfter([right.title, beside])).toEqual(both('right'));
  beside.blur();
  expect(await pressedAfter([])).toEqual(both('right'));

  const [leftPane, rightPane] = [left.text, right.text].map((text) => {
    const pane = document.createElement('section');
    pane.dataset.editorPaneId = text.innerText;
    text.replaceWith(pane);
    pane.append(text);
    return pane;
  });
  rightPane?.toggleAttribute('data-editor-pane-focused', true);
  expect(await pressedAfter([left.text, beside])).toEqual(both('right'));
  rightPane?.toggleAttribute('data-editor-pane-focused', false);
  leftPane?.toggleAttribute('data-editor-pane-focused', true);
  expect(await pressedAfter([right.text, beside])).toEqual(both('left'));
  rightPane?.toggleAttribute('data-editor-pane-focused', true);

  const takeTheKey = (event: Event) => event.preventDefault();
  document.addEventListener('keydown', takeTheKey);
  expect(await pressedAfter([])).toEqual([]);
  document.removeEventListener('keydown', takeTheKey);

  right.text.hidden = true;
  expect(await pressedAfter([])).toEqual(both('left'));
  left.text.remove();
  expect(await pressedAfter([])).toEqual([]);

  right.text.hidden = false;
  right.text.focus();
  expect(await press()).toEqual([true, true]);

  view.rerender(
    <Dialog open>
      <DialogContent>
        <DialogTitle>Rename</DialogTitle>
        <input aria-label="Name" />
        <button type="button">Keep</button>
      </DialogContent>
    </Dialog>,
  );
  await page.getByRole('button', { name: 'Keep' }).click();
  expect(await pressedAfter([])).toEqual([]);
});

test('the browser gets no Undo or Redo key from a dialog without a text field of its own', async () => {
  const press = historyKeys();
  const dialog = (open: boolean, field?: ReactElement) => (
    <>
      <button type="button">Beside</button>
      <Dialog open={open}>
        <DialogContent>
          <DialogTitle>Rename</DialogTitle>
          {field}
          <button type="button">Keep</button>
        </DialogContent>
      </Dialog>
    </>
  );
  const view = renderWithI18n(dialog(true));
  await page.getByRole('button', { name: 'Keep' }).click();
  expect(await press()).toEqual([false, false]);

  view.rerender(dialog(true, <input aria-label="Name" />));
  expect(await press()).toEqual([true, true]);
  await page.getByRole('textbox', { name: 'Name' }).click();
  expect(await press()).toEqual([true, true]);

  view.rerender(dialog(false));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await page.getByRole('button', { name: 'Beside' }).click();
  expect(await press()).toEqual([true, true]);
});

test('a dialog holds the keyboard until it closes', async () => {
  const dialog = (open: boolean) => (
    <Dialog open={open}>
      <DialogContent>
        <DialogTitle>Overlay</DialogTitle>
      </DialogContent>
    </Dialog>
  );
  const view = renderWithI18n(dialog(true));
  await screen.findByRole('dialog');
  expect(isOverlayLayerOpen()).toBe(true);

  view.rerender(dialog(false));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(isOverlayLayerOpen()).toBe(false);
});

test.for<{ what: string; shows: string; open: ReactElement }>([
  {
    what: 'an expanded section',
    shows: 'Section body',
    open: (
      <Collapsible open>
        <CollapsibleContent>Section body</CollapsibleContent>
      </Collapsible>
    ),
  },
  {
    what: 'a tooltip',
    shows: 'Home tooltip',
    open: (
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Home</TooltipTrigger>
          <TooltipContent>Home tooltip</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    ),
  },
])('$what leaves the keyboard to the page', async ({ shows, open }) => {
  renderWithI18n(open);
  await screen.findByText(shows);

  expect(isOverlayLayerOpen()).toBe(false);
});

test('a popover that declines the keyboard leaves it to the page, except an Escape it asks for', async () => {
  const popover = (ownsEscape: '' | undefined) => (
    <Popover open>
      <PopoverTrigger>Projects</PopoverTrigger>
      <PopoverContent data-ok-declines-keyboard="" data-ok-owns-escape={ownsEscape}>
        <div role="listbox" aria-label="Projects" />
      </PopoverContent>
    </Popover>
  );
  const view = renderWithI18n(popover(undefined));
  await screen.findByRole('listbox');
  expect([isOverlayLayerOpen(), isOverlayLayerOpen('Escape')]).toEqual([false, false]);

  view.rerender(popover(''));
  expect([isOverlayLayerOpen(), isOverlayLayerOpen('Escape')]).toEqual([false, true]);
});

test('a popover left open in a document that is not shown does not hold the keyboard', async () => {
  const documents = (shown: boolean) => (
    <ParkingActivity visible={shown}>
      <div>
        <Popover open>
          <PopoverTrigger>Formula</PopoverTrigger>
          <PopoverContent>Inline Math Properties</PopoverContent>
        </Popover>
      </div>
    </ParkingActivity>
  );
  const view = renderWithI18n(documents(true));
  await screen.findByText('Inline Math Properties');
  expect(isOverlayLayerOpen()).toBe(true);

  view.rerender(documents(false));
  expect(isOverlayLayerOpen()).toBe(false);

  view.rerender(documents(true));
  await waitFor(() => expect(isOverlayLayerOpen()).toBe(true));
});

test('a tooltip counts as open only while its document is shown, also in a browser with no checkVisibility', async () => {
  const { checkVisibility } = Element.prototype;
  Reflect.set(Element.prototype, 'checkVisibility', undefined);
  onTestFinished(() => {
    Reflect.set(Element.prototype, 'checkVisibility', checkVisibility);
  });
  const documents = (shown: boolean) => (
    <ParkingActivity visible={shown}>
      <div>
        <Tooltip open>
          <TooltipTrigger>Status</TooltipTrigger>
          <TooltipContent>Property status</TooltipContent>
        </Tooltip>
      </div>
    </ParkingActivity>
  );
  const view = renderWithI18n(documents(true));
  await screen.findByText('Property status');
  expect(isTooltipOpen()).toBe(true);

  view.rerender(documents(false));
  expect(document.querySelector('[data-slot="tooltip-content"][data-open]')).not.toBeNull();
  expect(isTooltipOpen()).toBe(false);
});
