import { useState } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import type { OkDesktopBridge, OkPtyNotice } from '@/lib/desktop-bridge-types';
import { isBracketedPasteEnabled } from './handoff/terminal-paste-mode';
import { TerminalPanel, type TerminalRerunOffer } from './TerminalPanel';
import { dropFiles, openTerminal, terminalScreen } from './terminal-panel.test-helper';

const SHELL = 'live-terminal-1';
const CLIPBOARD_TEXT = 'before\x1b[0m\x1b[201~\necho after\n';
const BRACKETED_TEXT = '\x1b[200~before\u241b[0m\u241b[201~\recho after\r\x1b[201~';

async function typeInto(
  platform: OkDesktopBridge['platform'],
  options: Parameters<typeof openTerminal>[0] = {},
) {
  const terminal = openTerminal({ platform, ...options });
  await terminal.running();
  await expect.element(terminal.input).toHaveFocus();
  return terminal;
}

function keysLeftToTheBrowser() {
  const pressed: KeyboardEvent[] = [];
  const record = (event: KeyboardEvent) => pressed.push(event);
  window.addEventListener('keydown', record, { capture: true });
  onTestFinished(() => window.removeEventListener('keydown', record, { capture: true }));
  return () =>
    pressed
      .filter(
        ({ key, defaultPrevented }) => !defaultPrevented && !['Control', 'Shift'].includes(key),
      )
      .map(({ key }) => key);
}

function clipboard() {
  const read = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('from the clipboard');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => {
    read.mockRestore();
    write.mockRestore();
  });
  return { read, write };
}

async function selectTheLine(terminal: Awaited<ReturnType<typeof typeInto>>, line: string) {
  terminal.print(SHELL, line);
  await expect.poll(terminal.shown).toEqual([line]);
  await userEvent.tripleClick(terminalScreen(terminal.box), { position: { x: 20, y: 5 } });
}

function pasteNatively(terminal: Awaited<ReturnType<typeof typeInto>>, text: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  terminal.input
    .element()
    .dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}

describe('keys', () => {
  test('on Linux Ctrl+C and Ctrl+V go to the shell, Shift+Enter is a new line and Enter submits', async () => {
    const { read, write } = clipboard();
    const terminal = await typeInto('linux');
    const left = keysLeftToTheBrowser();
    await userEvent.keyboard(
      '{Control>}c{/Control}{Control>}v{/Control}{Shift>}{Enter}{/Shift}{Enter}',
    );
    await expect.poll(terminal.typed).toEqual(['\x03', '\x16', '\n', '\r']);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(left()).toEqual([]);
  });

  test('on Linux Ctrl+Shift+C copies the selection, or nothing, and Ctrl+Shift+V pastes', async () => {
    const { write } = clipboard();
    const terminal = await typeInto('linux');
    const left = keysLeftToTheBrowser();
    await userEvent.keyboard('{Control>}{Shift>}c{/Shift}{/Control}');
    expect(write).not.toHaveBeenCalled();
    await selectTheLine(terminal, 'selected output');
    await userEvent.keyboard('{Control>}{Shift>}c{/Shift}{/Control}');
    await expect.poll(() => write.mock.calls).toEqual([['selected output']]);
    expect(terminal.typed()).toEqual([]);

    await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
    await expect.poll(terminal.typed).toEqual(['from the clipboard']);
    expect(left()).toEqual([]);
  });

  test('on Windows Ctrl+C copies a selection and then interrupts, Ctrl+V pastes, and with Shift they only copy and paste', async () => {
    const { write } = clipboard();
    const terminal = await typeInto('win32');
    const left = keysLeftToTheBrowser();
    await selectTheLine(terminal, 'selected output');
    await userEvent.keyboard('{Control>}c{/Control}');
    await expect.poll(() => write.mock.calls).toEqual([['selected output']]);
    expect(terminal.typed()).toEqual([]);
    await expect.poll(() => terminal.box.querySelectorAll('.xterm-selection > div').length).toBe(0);

    await userEvent.keyboard('{Control>}c{/Control}{Control>}v{/Control}');
    await expect.poll(terminal.typed).toEqual(['\x03', 'from the clipboard']);
    expect(write).toHaveBeenCalledOnce();

    await userEvent.tripleClick(terminalScreen(terminal.box), { position: { x: 20, y: 5 } });
    await userEvent.keyboard('{Control>}{Shift>}c{/Shift}{/Control}');
    await expect.poll(() => write.mock.calls).toEqual([['selected output'], ['selected output']]);
    await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
    await expect.poll(terminal.typed).toEqual(['\x03', 'from the clipboard', 'from the clipboard']);
    expect(left()).toEqual([]);
  });

  test('on Windows Ctrl+V pastes on a Russian keyboard too', async () => {
    clipboard();
    const terminal = await typeInto('win32');
    terminal.input.element().dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'м',
        code: 'KeyV',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect.poll(terminal.typed).toEqual(['from the clipboard']);
  });

  test('on a Mac the Ctrl chords keep their terminal meaning', async () => {
    const { read, write } = clipboard();
    const terminal = await typeInto('darwin');
    await selectTheLine(terminal, 'selected output');
    await userEvent.keyboard('{Control>}c{/Control}');
    await expect.poll(terminal.typed).toEqual(['\x03']);
    await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  test('a keydown that carries no key, as browser autofill sends, raises no error and types nothing', async () => {
    const terminal = await typeInto('linux');
    const errors: unknown[] = [];
    const record = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener('error', record);
    onTestFinished(() => window.removeEventListener('error', record));
    terminal.input
      .element()
      .dispatchEvent(new Event('keydown', { bubbles: true, cancelable: true }));
    await userEvent.keyboard('a');
    await expect.poll(terminal.typed).toEqual(['a']);
    expect(errors).toEqual([]);
  });
});

describe('a clipboard that refuses', () => {
  const refused = () => new DOMException('Denied.', 'NotAllowedError');

  test('says the copy failed, interrupts nothing, and copies on the next try', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { write } = clipboard();
    write.mockRejectedValueOnce(refused());
    const terminal = await typeInto('win32', {
      wrap: (panel) => (
        <>
          <BaseToaster />
          {panel}
        </>
      ),
    });
    await selectTheLine(terminal, 'selected output');
    await userEvent.keyboard('{Control>}c{/Control}');
    await expect.element(page.getByText("Couldn't copy the text. Try again.")).toBeVisible();
    await userEvent.keyboard('{Control>}c{/Control}');
    await expect.poll(() => write.mock.calls).toEqual([['selected output'], ['selected output']]);
    expect(terminal.typed()).toEqual([]);
  });

  test('says the paste failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    clipboard().read.mockRejectedValueOnce(refused());
    const terminal = await typeInto('linux', {
      wrap: (panel) => (
        <>
          <BaseToaster />
          {panel}
        </>
      ),
    });
    await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
    await expect.element(page.getByText("Couldn't paste the text. Try again.")).toBeVisible();
    expect(terminal.typed()).toEqual([]);
  });
});

describe('a paste while the program takes pastes whole', () => {
  test.for([
    { platform: 'linux', by: 'Ctrl+Shift+V' },
    { platform: 'darwin', by: 'the system' },
  ] as const)(
    'by $by arrives in one frame with its escapes shown, and as it is once the program stops taking them',
    async ({ platform, by }) => {
      clipboard().read.mockResolvedValue(CLIPBOARD_TEXT);
      const terminal = await typeInto(platform);
      const paste = async () => {
        if (by === 'the system') pasteNatively(terminal, CLIPBOARD_TEXT);
        else await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
      };
      terminal.print(SHELL, '\x1b[?2004h');
      await expect.poll(() => isBracketedPasteEnabled(SHELL)).toBe(true);
      await paste();
      await expect.poll(terminal.typed).toEqual([BRACKETED_TEXT]);

      terminal.print(SHELL, '\x1b[?2004l');
      await expect.poll(() => isBracketedPasteEnabled(SHELL)).toBe(false);
      await paste();
      await expect
        .poll(terminal.typed)
        .toEqual([BRACKETED_TEXT, 'before\x1b[0m\x1b[201~\recho after\r']);
    },
  );

  test('is no longer expected whole by a terminal that closed', async () => {
    const terminal = await typeInto('darwin');
    terminal.print(SHELL, '\x1b[?2004h');
    await expect.poll(() => isBracketedPasteEnabled(SHELL)).toBe(true);
    terminal.unmount();
    expect(isBracketedPasteEnabled(SHELL)).toBe(false);
  });

  test.for([
    { kind: 'plain', text: 'ls\n', sent: '\x1b[200~ls\r\x1b[201~' },
    { kind: 'rewritten', text: CLIPBOARD_TEXT, sent: BRACKETED_TEXT },
  ])('a $kind paste with no key pressed withdraws the Run again offer', async ({ text, sent }) => {
    function WithOffer() {
      const [rerun, setRerun] = useState<TerminalRerunOffer | null>({
        name: 'Claude',
        onRun: () => undefined,
        onDismiss: () => setRerun(null),
      });
      return window.okDesktop == null ? null : (
        <TerminalPanel bridge={window.okDesktop} rerun={rerun} />
      );
    }
    const terminal = openTerminal({
      wrap: () => <WithOffer />,
    });
    await terminal.running();
    terminal.print(SHELL, '\x1b[?2004h');
    await expect.poll(() => isBracketedPasteEnabled(SHELL)).toBe(true);
    const runAgain = page.getByRole('button', { name: 'Run again', exact: true });
    await expect.element(runAgain).toBeVisible();
    pasteNatively(terminal, text);
    await expect.poll(terminal.typed).toEqual([sent]);
    await expect.element(runAgain).not.toBeInTheDocument();
  });
});

describe('the mouse wheel', () => {
  test('scrolls the terminal, or is reported at the pointer to a program that tracks the mouse', async () => {
    const terminal = await typeInto('darwin');
    const screen = terminalScreen(terminal.box);
    terminal.print(SHELL, `${'line\r\n'.repeat(100)}last`);
    await expect.poll(() => terminal.shown().at(-1)).toBe('last');
    await userEvent.wheel(screen, { delta: { y: -200 } });
    await expect.poll(() => terminal.shown().at(-1)).toBe('line');
    expect(terminal.typed()).toEqual([]);

    terminal.print(SHELL, '\x1b[?1049h\x1b[H\x1b[?1000h\x1b[?1006hmenu');
    await expect.poll(terminal.shown).toEqual(['menu']);
    const turned = Promise.withResolvers<WheelEvent>();
    screen.addEventListener('wheel', turned.resolve, { capture: true, once: true });
    await userEvent.wheel(screen, { delta: { y: 200 } });
    const { clientX, clientY } = await turned.promise;
    await expect.poll(terminal.typed).toHaveLength(1);
    const reports = (terminal.typed()[0] ?? '')
      .split('\x1b')
      .slice(1)
      .map((report) => /^\[<65;(\d+);(\d+)M$/.exec(report));
    expect(reports.length, 'one report for each line the wheel turned').toBeGreaterThan(1);
    expect(reports).not.toContain(null);
    const [, column, row] = reports[0] ?? [];
    const { left, top, width, height } = screen.getBoundingClientRect();
    const [{ cols, rows }] = terminal.sizes.slice(-1);
    expect(Number(column)).toBe(Math.floor(((clientX - left) / width) * cols) + 1);
    expect(Number(row)).toBe(Math.floor(((clientY - top) / height) * rows) + 1);

    terminal.print(SHELL, '\x1b[?1016hpixels');
    await expect.poll(terminal.shown).toEqual(['menupixels']);
    await userEvent.wheel(screen, { delta: { y: 200 } });
    await expect.poll(terminal.typed).toHaveLength(2);
    expect(terminal.typed()[1]).toContain(
      `\x1b[<65;${Math.floor(clientX - left) + 1};${Math.floor(clientY - top) + 1}M`,
    );
    await userEvent.wheel(screen, { delta: { y: -200 } });
    await expect.poll(terminal.typed).toHaveLength(3);
    expect(terminal.typed()[2]).toContain('\x1b[<64;');

    terminal.print(SHELL, '\x1b[?1016l\x1b[?1006lolder');
    await expect.poll(terminal.shown).toEqual(['menupixelsolder']);
    await userEvent.wheel(screen, { delta: { y: 200 } });
    await userEvent.keyboard('q');
    await expect.poll(() => terminal.typed().slice(3)).toEqual(['q']);
  });
});

describe('dropped files', () => {
  const notice = page.getByTestId('terminal-path-drop-notice-banner');
  const shell = (shellFamily: Extract<OkPtyNotice, { notice: 'shell-resolved' }>['shellFamily']) =>
    ({ ptyId: SHELL, notice: 'shell-resolved', shellFamily }) as const;

  test('are typed as paths the running shell reads literally, and one that cannot be typed safely is left out and said', async () => {
    const terminal = await typeInto('darwin');
    expect(dropFiles(terminal.box, ["a b's.png", 'at 9.41\u202fAM é.png'])).toBe(true);
    expect(terminal.typed()).toEqual([
      "'/dropped/a b'\\''s.png' '/dropped/at 9.41\u202fAM é.png' ",
    ]);
    await expect.element(notice).not.toBeInTheDocument();

    dropFiles(terminal.box, ['before.md', 'a\nrm -rf ~.md', 'after.md']);
    expect(terminal.typed().at(-1)).toBe("'/dropped/before.md' '/dropped/after.md' ");
    await expect.element(notice).toBeVisible();
  });

  test('that are not files on this computer are said, and dragged text is left alone', async () => {
    const terminal = await typeInto('darwin', { members: { getPathForFile: () => null } });
    const text = new DataTransfer();
    text.setData('text/plain', 'dragged words');
    expect(dropFiles(terminal.box, [], text)).toBe(false);
    expect(terminal.typed()).toEqual([]);
    await expect.element(notice).not.toBeInTheDocument();

    dropFiles(terminal.box, ['from the clipboard.png']);
    expect(terminal.typed()).toEqual([]);
    await expect.element(notice).toBeVisible();
  });

  test('are not typed, and that is said, while the shell is not known', async () => {
    const terminal = openTerminal({ platform: 'win32' });
    const start = terminal.host.terminal.start;
    terminal.host.terminal.start = async (ptyId) => {
      await start(ptyId);
      return { ok: true, replay: '', cols: 80, rows: 24 };
    };
    await terminal.running();
    dropFiles(terminal.box, ['notes.md']);
    expect(terminal.typed()).toEqual([]);
    await expect.element(notice).toBeVisible();
  });

  test('are quoted for the shell named before the start was answered, or refused when it is one we cannot quote for', async () => {
    const terminal = openTerminal({ platform: 'win32' });
    const start = terminal.host.terminal.start;
    terminal.host.terminal.start = async (ptyId) => {
      await start(ptyId);
      terminal.notify(shell('cmd'));
      return { ok: true, replay: '', cols: 80, rows: 24 };
    };
    await terminal.running();
    dropFiles(terminal.box, ['notes.md']);
    expect(terminal.typed()).toEqual(['"/dropped/notes.md" ']);

    terminal.notify(shell('fallback'));
    dropFiles(terminal.box, ['notes.md']);
    expect(terminal.typed()).toHaveLength(1);
    await expect.element(notice).toBeVisible();
  });
});
