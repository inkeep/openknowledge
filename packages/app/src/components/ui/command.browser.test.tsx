import { act, cleanup, screen } from '@testing-library/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { captureBugReport } from '@/lib/bug-report-capture';
import { useControlledTime } from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  DEFAULT_THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../../../tests/foundation/theme-contrast.test-helper';
import { recordCloseWatchers } from './close-watcher.test-helper';
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandNote,
  CommandShortcut,
} from './command';

const PALETTE = {
  title: 'Palette',
  description: 'Search for a command to run',
  label: 'Search',
  query: '',
  onQueryChange: () => {},
  resetHighlightKey: '',
};

type Visibility = { content: string; overlay: string };

function overlayOf(content: HTMLElement): HTMLElement {
  const overlay = content.parentElement?.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
  if (overlay == null) throw new Error('the dialog content has no sibling overlay');
  return overlay;
}

function recordVisibilityAtCapture(content: HTMLElement): { seen: Visibility | null } {
  const record: { seen: Visibility | null } = { seen: null };
  vi.stubGlobal('okDesktop', {
    bugReport: {
      captureScreenshot: async () => {
        record.seen = {
          content: getComputedStyle(content).visibility,
          overlay: getComputedStyle(overlayOf(content)).visibility,
        };
        return null;
      },
    },
  });
  return record;
}

function renderLauncherDialog(): HTMLElement {
  renderWithI18n(
    <CommandDialog {...PALETTE} open contentAttributes={{ 'data-bug-report-launcher': '' }}>
      <p>palette body</p>
    </CommandDialog>,
  );
  return screen.getByRole('dialog', { name: 'Palette' });
}

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await vi.waitFor(() =>
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false),
  );
});

describe('CommandDialog marked as a bug-report launcher', () => {
  test('a report started from inside it leaves the dialog and its backdrop out of the shot', async () => {
    const content = renderLauncherDialog();
    const record = recordVisibilityAtCapture(content);

    await captureBugReport({ launcherBorne: true });

    expect(record.seen).toEqual({ content: 'hidden', overlay: 'hidden' });
  });

  test('the report shortcut photographs the open dialog and its backdrop', async () => {
    const content = renderLauncherDialog();
    const record = recordVisibilityAtCapture(content);

    await captureBugReport({ launcherBorne: false });

    expect(record.seen).toEqual({ content: 'visible', overlay: 'visible' });
  });
});

function deepActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function treeRow(path: string): HTMLButtonElement {
  const row = document.createElement('button');
  row.setAttribute('role', 'treeitem');
  row.setAttribute('data-item-path', path);
  row.textContent = path;
  return row;
}

function showHiddenRows(host: HTMLElement | null): void {
  const root = host?.shadowRoot;
  if (!root) return;
  const [first] = root.querySelectorAll('button');
  if (first === undefined) return;
  first.setAttribute('data-item-path', '.editorconfig');
  first.textContent = '.editorconfig';
  root.append(treeRow('visible.ts'));
}

function PaletteBesideShadowRow({
  commandRerendersTree = false,
}: {
  commandRerendersTree?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (host === null || host.shadowRoot !== null) return;
    host.attachShadow({ mode: 'open' }).append(treeRow('visible.ts'));
  }, []);
  useEffect(() => {
    const openOnShortcut = (event: KeyboardEvent) => {
      if (event.key === 'k' && event.ctrlKey) setOpen(true);
    };
    document.addEventListener('keydown', openOnShortcut);
    return () => document.removeEventListener('keydown', openOnShortcut);
  }, []);
  return (
    <>
      <Button>Search</Button>
      <div ref={hostRef} data-testid="tree-host" />
      <CommandDialog {...PALETTE} open={open} onOpenChange={setOpen}>
        <CommandInput placeholder="Type a command" />
        <CommandList>
          <CommandItem
            value="show-hidden-files"
            onSelect={() => {
              if (commandRerendersTree) showHiddenRows(hostRef.current);
              setOpen(false);
            }}
          >
            Show hidden files
          </CommandItem>
        </CommandList>
      </CommandDialog>
    </>
  );
}

function shadowRow(path = 'visible.ts'): HTMLElement {
  const rows = screen.getByTestId('tree-host').shadowRoot?.querySelectorAll('button') ?? [];
  const row = [...rows].find((candidate) => candidate.getAttribute('data-item-path') === path);
  if (row === undefined) throw new Error(`no shadow row shows ${path}`);
  return row;
}

async function openPalette(): Promise<void> {
  await userEvent.keyboard('{Control>}k{/Control}');
  await vi.waitFor(() => expect(screen.getByPlaceholderText('Type a command')).toHaveFocus());
}

async function paletteClosed(): Promise<void> {
  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Palette' })).toBeNull());
}

function holdClosingDialogs(): () => void {
  const style = document.createElement('style');
  style.textContent = `
    @keyframes held-dialog-exit { to { opacity: 0; } }
    [data-slot="dialog-content"][data-closed] { animation: held-dialog-exit 1s paused; }
  `;
  document.head.append(style);
  onTestFinished(() => style.remove());
  return () => style.remove();
}

describe('CommandDialog returns focus to where the keyboard was', () => {
  test('a row inside a shadow root gets focus back after Escape', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const row = shadowRow();
    row.focus();
    expect(deepActiveElement()).toBe(row);

    await openPalette();
    await userEvent.keyboard('{Escape}');
    await paletteClosed();

    await vi.waitFor(() => expect(deepActiveElement()).toBe(row));
  });

  test('a row inside a shadow root gets focus back after a command runs', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const row = shadowRow();
    row.focus();

    await openPalette();
    await userEvent.keyboard('hidden{Enter}');
    await paletteClosed();

    await vi.waitFor(() => expect(deepActiveElement()).toBe(row));
  });

  test('a command that redraws the tree returns focus to the same row, not the recycled element', async () => {
    renderWithI18n(<PaletteBesideShadowRow commandRerendersTree />);
    shadowRow().focus();

    await openPalette();
    await userEvent.keyboard('hidden{Enter}');
    await paletteClosed();

    await vi.waitFor(() => expect(deepActiveElement()).toBe(shadowRow('visible.ts')));
    expect(deepActiveElement()?.getAttribute('data-item-path')).toBe('visible.ts');
  });

  test('a palette reopened while it is still closing gives focus back to where the keyboard was', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const search = screen.getByRole('button', { name: 'Search' });
    search.focus();
    await openPalette();
    const palette = screen.getByRole('dialog', { name: 'Palette' });
    const releaseExit = holdClosingDialogs();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-closed'));
    await userEvent.keyboard('{Control>}k{/Control}');
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-open'));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByPlaceholderText('Type a command')),
    );
    releaseExit();
    await userEvent.keyboard('{Escape}');
    await paletteClosed();

    await vi.waitFor(() => expect(document.activeElement).toBe(search));
  });

  test('Enter pressed again while the palette closes runs nothing', async () => {
    const ran: string[] = [];
    function ClosingPalette() {
      const [open, setOpen] = useState(true);
      return (
        <CommandDialog {...PALETTE} open={open} onOpenChange={setOpen}>
          <CommandInput placeholder="Type a command" />
          <CommandList>
            <CommandItem
              value="settings"
              onSelect={() => {
                ran.push('Settings');
                setOpen(false);
              }}
            >
              Settings
            </CommandItem>
          </CommandList>
        </CommandDialog>
      );
    }
    renderWithI18n(<ClosingPalette />);
    const field = screen.getByPlaceholderText('Type a command');
    await vi.waitFor(() => expect(field).toHaveFocus());
    holdClosingDialogs();

    await userEvent.keyboard('{Enter}{Enter}');

    expect(field).toHaveFocus();
    expect(ran).toEqual(['Settings']);
  });

  test('Back still closes a palette reopened during its exit', async () => {
    const requests = recordCloseWatchers();
    renderWithI18n(<PaletteBesideShadowRow />);
    await openPalette();
    const palette = screen.getByRole('dialog', { name: 'Palette' });
    const releaseExit = holdClosingDialogs();
    await requests.sendBackGesture();
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-closed'));
    expect(requests.liveWatchers()).toBe(0);
    await openPalette();
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-open'));
    await vi.waitFor(() => expect(requests.liveWatchers()).toBe(1));
    releaseExit();
    await requests.sendBackGesture();
    await paletteClosed();
  });

  test('an ordinary button still gets focus back', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const search = screen.getByRole('button', { name: 'Search' });
    search.focus();

    await openPalette();
    await userEvent.keyboard('{Escape}');
    await paletteClosed();

    await vi.waitFor(() => expect(document.activeElement).toBe(search));
  });
});

describe('the highlighted command row', () => {
  withAppStylesheet();

  for (const theme of DEFAULT_THEME_CASES) {
    test(`keeps its label readable and above its secondary text in ${theme.id} ${theme.kind}`, async () => {
      applyTheme(theme);
      renderWithI18n(
        <Command {...PALETTE}>
          <CommandList>
            <CommandItem value="open-plan" onSelect={() => {}}>
              <span>
                Open <span className="font-semibold text-foreground">plan</span>
              </span>
              <span className="text-muted-foreground">notes/plan.md</span>
              <CommandShortcut>Ctrl O</CommandShortcut>
            </CommandItem>
          </CommandList>
        </Command>,
      );
      await vi.waitFor(() =>
        expect(screen.getByRole('option', { selected: true })).toContainElement(
          screen.getByText('Ctrl O'),
        ),
      );
      const ratios = (texts: string[]) =>
        texts.map((text) => {
          const { ratio } = textMeasurement(screen.getByText(text));
          expect(ratio, `${theme.id} ${theme.kind} ${text}`).toBeGreaterThanOrEqual(4.5);
          return ratio;
        });
      const label = ratios(['Open', 'plan']);
      const secondary = ratios(['notes/plan.md', 'Ctrl O']);
      expect(
        Math.min(...label),
        `${theme.id} ${theme.kind} label against its secondary text`,
      ).toBeGreaterThanOrEqual(Math.max(...secondary));
    });
  }
});

interface PaletteRow {
  name: string;
  disabled?: boolean;
}

function renderPalette({
  rowsFor,
  query: firstQuery = '',
  children,
}: {
  rowsFor: (query: string) => readonly PaletteRow[];
  query?: string;
  children?: ReactNode;
}) {
  const ran: string[] = [];
  const app = {
    ran,
    show: (_rows: readonly PaletteRow[]) => {},
    showInNextFrame: async (_rows: readonly PaletteRow[]): Promise<string | null> => null,
    sendHighlightBack: () => {},
  };
  function Palette() {
    const [query, setQuery] = useState(firstQuery);
    const [shown, setShown] = useState<readonly PaletteRow[] | null>(null);
    const [sentBack, setSentBack] = useState(0);
    app.show = (rows) => act(() => setShown(rows));
    app.showInNextFrame = (rows) => {
      requestAnimationFrame(() => flushSync(() => setShown(rows)));
      return new Promise((resolve) => {
        requestAnimationFrame(() =>
          resolve(screen.getByRole('option', { selected: true }).textContent),
        );
      });
    };
    app.sendHighlightBack = () => act(() => setSentBack((times) => times + 1));
    return (
      <Command
        label="Search"
        query={query}
        onQueryChange={(next) => {
          setQuery(next);
          setShown(null);
        }}
        resetHighlightKey={`${sentBack} ${query}`}
      >
        <CommandInput />
        <CommandList>
          <CommandGroup heading="Commands">
            {(shown ?? rowsFor(query)).map(({ name, disabled }) => (
              <CommandItem
                key={name}
                value={name}
                disabled={disabled}
                onSelect={() => ran.push(name)}
              >
                {name}
              </CommandItem>
            ))}
          </CommandGroup>
          {children}
        </CommandList>
      </Command>
    );
  }
  renderWithI18n(<Palette />);
  field().focus();
  return app;
}

const named = (...names: string[]): PaletteRow[] => names.map((name) => ({ name }));
const matching = (names: readonly string[]) => (query: string) =>
  named(...names.filter((name) => name.toLowerCase().includes(query.toLowerCase())));
const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Search' });
const compose = (text: string) =>
  cdp().send('Input.imeSetComposition', {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });

async function expectHighlight(name: string) {
  await vi.waitFor(() => {
    const row = screen.getByRole('option', { selected: true });
    expect(row).toHaveTextContent(name);
    expect(field()).toHaveAttribute('aria-activedescendant', row.id);
  });
}

describe('a palette under real keys', () => {
  test.each(['untouched', 'browsing', 'typing', 'composing', 'already filled'])(
    'Safari search focus for VoiceOver while %s',
    async (action) => {
      const agent = vi
        .spyOn(navigator, 'userAgent', 'get')
        .mockReturnValue('Macintosh Version/26.6 Safari/605.1.15');
      onTestFinished(() => agent.mockRestore());
      useControlledTime();
      renderPalette({
        query: action === 'already filled' ? 'harbor' : '',
        rowsFor: matching(['Harbor North', 'Harbor South']),
      });
      const input = field();
      expect(input).toHaveFocus();
      let returns = 0;
      input.addEventListener('focus', () => returns++);

      if (action === 'browsing') await userEvent.keyboard('{ArrowDown}');
      if (action === 'typing') await userEvent.keyboard('harbor');
      if (action === 'composing') {
        await compose('に');
        expect(input).toHaveValue('に');
      }
      await vi.advanceTimersByTimeAsync(10);

      expect(returns).toBe(action === 'untouched' ? 1 : 0);
      expect(input).toHaveFocus();
      if (action === 'composing') {
        await cdp().send('Input.insertText', { text: '日本' });
        expect(input).toHaveValue('日本');
      } else {
        if (action === 'untouched') await userEvent.keyboard('harbor');
        expect(input).toHaveValue(action === 'browsing' ? '' : 'harbor');
        if (action !== 'browsing') await userEvent.keyboard('{ArrowDown}');
        await expectHighlight('Harbor South');
      }
    },
  );

  test.each([
    { when: 'after the old rows left', waiting: [] },
    { when: 'in place of the old rows', waiting: named('New file', 'New folder', 'Open graph') },
  ])(
    'results that arrive after one letter, $when, put the highlight on the best row',
    async ({ waiting }) => {
      const palette = renderPalette({
        rowsFor: (query) =>
          query === '' ? named('New file', 'New folder', 'Open graph') : waiting,
      });
      await expectHighlight('New file');
      await userEvent.keyboard('{ArrowDown}s');
      await vi.waitFor(() => expect(field()).toHaveValue('s'));

      palette.show(named('Show hidden files', 'Settings'));

      await expectHighlight('Show hidden files');
      await userEvent.keyboard('{Enter}');
      expect(palette.ran).toEqual(['Show hidden files']);
    },
  );

  test('typing goes back to the first row while the highlighted row still matches', async () => {
    const palette = renderPalette({
      rowsFor: matching(['New file', 'Report a bug', 'Report history']),
    });
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expectHighlight('Report history');

    await userEvent.keyboard('r');

    await expectHighlight('Report a bug');
    await userEvent.keyboard('{Enter}');
    expect(palette.ran).toEqual(['Report a bug']);
  });

  test.each(['arrow keys', 'a pointer that then left the list'])(
    'rows that arrive or leave above a row reached with %s leave it highlighted in every frame',
    async (reachedWith) => {
      const palette = renderPalette({ rowsFor: () => named('Theme', 'Language', 'Hotkeys') });
      await expectHighlight('Theme');
      if (reachedWith === 'arrow keys') {
        await userEvent.keyboard('{ArrowDown}');
      } else {
        await userEvent.hover(screen.getByText('Language'));
        await userEvent.hover(field());
      }
      await expectHighlight('Language');

      const painted = await palette.showInNextFrame(
        named('Plan', 'Notes', 'Theme', 'Language', 'Hotkeys'),
      );

      expect(painted).toBe('Language');
      expect(await palette.showInNextFrame(named('Notes', 'Language', 'Hotkeys'))).toBe('Language');
      await expectHighlight('Language');
      await userEvent.keyboard('{Enter}');
      expect(palette.ran).toEqual(['Language']);
    },
  );

  test('the first row to arrive in an empty list keeps the highlight when others arrive above it', async () => {
    const palette = renderPalette({ rowsFor: () => [] });
    palette.show(named('Orchard budget'));
    await expectHighlight('Orchard budget');

    expect(await palette.showInNextFrame(named('Harvest plans', 'Orchard budget'))).toBe(
      'Orchard budget',
    );

    await userEvent.keyboard('{Enter}');
    expect(palette.ran).toEqual(['Orchard budget']);
  });

  test('Enter runs a match that comes back after nothing was found', async () => {
    const palette = renderPalette({ rowsFor: matching(['Harvest plans', 'Orchard manual']) });
    await expectHighlight('Harvest plans');
    await userEvent.keyboard('orchx');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await userEvent.keyboard('{Backspace}');
    await expectHighlight('Orchard manual');
    await userEvent.keyboard('{Enter}');

    expect(palette.ran).toEqual(['Orchard manual']);
  });

  test('a highlighted row that goes away gives the highlight to the first row and leaves the caret', async () => {
    const palette = renderPalette({
      query: 'abc',
      rowsFor: () => named('One', 'Two', 'Three', 'Four'),
    });
    field().setSelectionRange(1, 1);
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expectHighlight('Three');

    palette.show(named('One', 'Two', 'Four'));

    await expectHighlight('One');
    expect(field().selectionStart).toBe(1);
  });

  test('a space types into an empty field, and Home and End move the caret, not the highlight', async () => {
    const palette = renderPalette({ rowsFor: () => named('Delete brain', 'Settings', 'New file') });
    await expectHighlight('Delete brain');

    await userEvent.keyboard(' ');

    await vi.waitFor(() => expect(field()).toHaveValue(' '));
    expect(palette.ran).toEqual([]);

    await userEvent.keyboard('ab{ArrowDown}');
    await expectHighlight('Settings');
    await userEvent.keyboard('{Shift>}{Home}{/Shift}');
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 3]);
    await userEvent.keyboard('{End}');
    expect(field().selectionStart).toBe(3);
    await userEvent.keyboard('{Enter}');
    expect(palette.ran).toEqual(['Settings']);
  });

  test('a disabled row is passed over, says so and does not run, also when it was highlighted before', async () => {
    const palette = renderPalette({
      rowsFor: () => [
        { name: 'Duplicate', disabled: true },
        { name: 'Rename' },
        { name: 'Move', disabled: true },
        { name: 'Delete' },
      ],
    });
    await expectHighlight('Rename');
    await userEvent.keyboard('{ArrowDown}');
    await expectHighlight('Delete');

    const duplicate = screen.getByRole('option', { name: 'Duplicate' });
    expect(duplicate).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(duplicate, { force: true });
    expect(palette.ran).toEqual([]);

    palette.show([{ name: 'Rename' }, { name: 'Delete', disabled: true }]);
    await expectHighlight('Delete');
    await userEvent.keyboard('{Enter}');
    expect(palette.ran).toEqual([]);

    await userEvent.keyboard('{ArrowUp}{Enter}');
    expect(palette.ran).toEqual(['Rename']);
  });

  test('a row that was dim while its search ran takes the highlight once it can run', async () => {
    let finishSearch = () => {};
    const opened: string[] = [];
    function PageResult() {
      const [isSearching, setIsSearching] = useState(true);
      finishSearch = () => act(() => setIsSearching(false));
      return (
        <CommandItem
          value="Orchard manual"
          disabled={isSearching}
          onSelect={() => opened.push('Orchard manual')}
        >
          Orchard manual
        </CommandItem>
      );
    }
    renderPalette({ rowsFor: () => [], children: <PageResult /> });
    await userEvent.keyboard('{Enter}');
    expect(opened).toEqual([]);

    finishSearch();
    await expectHighlight('Orchard manual');
    await userEvent.keyboard('{Enter}');

    expect(opened).toEqual(['Orchard manual']);
  });

  test('a highlighted row that goes away by itself gives the highlight to a row that is left', async () => {
    let dropComment = () => {};
    function CommentResult() {
      const [isThere, setIsThere] = useState(true);
      dropComment = () => act(() => setIsThere(false));
      if (!isThere) return null;
      return (
        <CommandItem value="A comment" onSelect={() => {}}>
          A comment
        </CommandItem>
      );
    }
    const palette = renderPalette({
      rowsFor: () => named('New file'),
      children: <CommentResult />,
    });
    await userEvent.keyboard('{ArrowDown}');
    await expectHighlight('A comment');

    dropComment();
    await expectHighlight('New file');
    await userEvent.keyboard('{Enter}');

    expect(palette.ran).toEqual(['New file']);
  });

  test('a half-typed word is gone once a tap on a row has emptied the search', async () => {
    const picked: string[] = [];
    function BrainPicker() {
      const [query, setQuery] = useState('');
      return (
        <Command label="Search" query={query} onQueryChange={setQuery} resetHighlightKey={query}>
          <CommandInput />
          <CommandList>
            <CommandItem
              value="orchard"
              onSelect={() => {
                picked.push('Orchard manual');
                setQuery('');
              }}
            >
              Orchard manual
            </CommandItem>
          </CommandList>
        </Command>
      );
    }
    renderWithI18n(<BrainPicker />);
    field().focus();
    await cdp().send('Input.imeSetComposition', {
      text: 'orch',
      selectionStart: 4,
      selectionEnd: 4,
    });
    await vi.waitFor(() => expect(field()).toHaveValue('orch'));

    act(() =>
      screen
        .getByRole('option')
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })),
    );
    act(() => screen.getByRole('option').click());

    expect(picked).toEqual(['Orchard manual']);
    expect(field()).toHaveValue('');
  });

  test('a click on a heading leaves typing in the field', async () => {
    renderPalette({ rowsFor: matching(['New file', 'Settings']) });

    await userEvent.click(screen.getByText('Commands'));
    await userEvent.keyboard('set');

    await expectHighlight('Settings');
    expect(field()).toHaveValue('set');
  });

  test('messages show while there are no rows, and a status stays beside rows', async () => {
    const palette = renderPalette({
      rowsFor: () => [],
      children: (
        <>
          <CommandGroup heading="Comments">
            <CommandNote>No comments match</CommandNote>
          </CommandGroup>
          <CommandGroup>
            <div role="status">Some brains could not be searched</div>
          </CommandGroup>
        </>
      ),
    });
    await vi.waitFor(() => expect(screen.getByText('No comments match')).toBeVisible());

    palette.show(named('New file'));

    await expectHighlight('New file');
    expect(screen.queryByText('No comments match')).toBeNull();
    expect(screen.getByText('Some brains could not be searched')).toBeVisible();
  });
});

describe('a long palette list', () => {
  withAppStylesheet();
  const LONG_LIST = Array.from({ length: 20 }, (_, index) => `Command ${index + 1}`);

  function expectInView(text: string) {
    const list = screen.getByRole('listbox').getBoundingClientRect();
    const shown = screen.getByText(text).getBoundingClientRect();
    expect(shown.top).toBeGreaterThanOrEqual(list.top);
    expect(shown.bottom).toBeLessThanOrEqual(list.bottom);
  }

  test('an arrow moves one row, Command with an arrow goes to the end of the list, and Enter runs the row with Shift held too', async () => {
    const palette = renderPalette({
      rowsFor: () => named('New file', 'New folder', 'Settings', 'Theme', 'Delete brain'),
    });

    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}');
    await expectHighlight('Settings');
    await userEvent.keyboard('{Meta>}{ArrowDown}{/Meta}');
    await expectHighlight('Delete brain');
    await userEvent.keyboard('{Meta>}{ArrowUp}{/Meta}');
    await expectHighlight('New file');

    await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
    expect(palette.ran).toEqual(['New file']);
  });

  test('the arrows stop at both ends, bring the last row into view, and show the heading again at the top', async () => {
    renderPalette({ rowsFor: () => named(...LONG_LIST) });
    await expectHighlight('Command 1');

    await userEvent.keyboard('{ArrowUp}');
    await expectHighlight('Command 1');
    await userEvent.keyboard(`{ArrowDown>${LONG_LIST.length + 2}/}`);
    await expectHighlight('Command 20');
    expectInView('Command 20');

    await userEvent.keyboard(`{ArrowUp>${LONG_LIST.length + 2}/}`);
    await expectHighlight('Command 1');
    expectInView('Commands');
  });

  test('when the app asks, the highlight and the scroll go back to the first row', async () => {
    const palette = renderPalette({ rowsFor: () => named(...LONG_LIST) });
    await userEvent.keyboard(`{ArrowDown>${LONG_LIST.length}/}`);
    await expectHighlight('Command 20');

    palette.sendHighlightBack();

    await expectHighlight('Command 1');
    expectInView('Commands');
    screen.getByRole('listbox').scrollTop = 200;
    palette.sendHighlightBack();
    await vi.waitFor(() => expectInView('Commands'));

    await userEvent.keyboard('{Enter}');
    expect(palette.ran).toEqual(['Command 1']);
  });
});

describe('half-typed Japanese and Korean', () => {
  const enterDuringComposition = () =>
    cdp().send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });

  test.each([
    {
      language: 'Japanese',
      names: ['Alpha', '日曜日', '日本語メモ'],
      halfTyped: '日',
      rowsWhileHalfTyped: ['日曜日', '日本語メモ'],
      word: '日本',
      result: '日本語メモ',
    },
    {
      language: 'Korean',
      names: ['Alpha', '하루 계획', '한글 노트'],
      halfTyped: '하',
      rowsWhileHalfTyped: ['하루 계획'],
      word: '한',
      result: '한글 노트',
    },
  ])(
    '$language filters before the word is finished, and Enter belongs to the word until then',
    async ({ names, halfTyped, rowsWhileHalfTyped, word, result }) => {
      const palette = renderPalette({ rowsFor: matching(names) });
      await expectHighlight('Alpha');

      await compose(halfTyped);
      await vi.waitFor(() =>
        expect(screen.getAllByRole('option').map((row) => row.textContent)).toEqual(
          rowsWhileHalfTyped,
        ),
      );
      await compose(word);
      await expectHighlight(result);
      await enterDuringComposition();
      expect(palette.ran).toEqual([]);

      await cdp().send('Input.insertText', { text: word });
      await vi.waitFor(() => expect(field()).toHaveValue(word));
      await expectHighlight(result);
      await userEvent.keyboard('{Enter}');
      expect(palette.ran).toEqual([result]);
    },
  );
});

describe('where the palette opens', () => {
  withAppStylesheet();

  test('stays near the top of the window whatever its height', async () => {
    const content = renderLauncherDialog();
    await Promise.allSettled(content.getAnimations().map((animation) => animation.finished));
    expect(content.getBoundingClientRect().top).toBeCloseTo(innerHeight * 0.12, 0);
  });
});
