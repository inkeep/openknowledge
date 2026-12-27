import { Terminal } from '@xterm/xterm';
import { ThemeProvider, useTheme } from 'next-themes';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkPtyAdoptResult, OkPtyCreateResult, OkPtyExit } from '@/lib/desktop-bridge-types';
import { fillContrast, rgba } from '../../tests/foundation/theme-contrast.test-helper';
import {
  dropFiles,
  openTerminal,
  survivingShell,
  terminalHost,
  terminalScreen,
} from './terminal-panel.test-helper';

const SHELL = 'live-terminal-1';
const alert = page.getByRole('alert');
const reportBug = page.getByRole('button', { name: 'Report a bug' });
const starting = page.getByTestId('terminal-starting-notice');

function heldStart() {
  const host = terminalHost();
  const answer = Promise.withResolvers<void>();
  const start = host.terminal.start;
  host.terminal.start = async (ptyId) => {
    await start(ptyId);
    await answer.promise;
    return { ok: true, replay: '', cols: 80, rows: 24 };
  };
  return { host, answer: answer.resolve };
}

describe('starting', () => {
  test('nothing reaches the shell until it has started, and the terminal says it is starting until the shell prints', async () => {
    const { host, answer } = heldStart();
    const readText = vi.spyOn(navigator.clipboard, 'readText');
    onTestFinished(() => readText.mockRestore());
    const terminal = openTerminal({ host, platform: 'linux' });
    host.notify({ ptyId: SHELL, notice: 'shell-resolved', shellFamily: 'posix' });
    await expect.poll(() => host.requests.create).toHaveLength(1);
    await userEvent.click(terminalScreen(terminal.box));
    await expect.element(terminal.input).toHaveFocus();
    await userEvent.keyboard('x{Shift>}{Enter}{/Shift}{Control>}{Shift>}v{/Shift}{/Control}');
    dropFiles(terminal.box, ['early.md']);
    expect(readText).not.toHaveBeenCalled();

    const busy = () => terminal.box.querySelector('[data-terminal-status]')?.ariaBusy;
    await expect.element(page.getByRole('region', { name: 'Terminal' })).toBeVisible();
    expect(terminal.status()).toBe('starting');
    expect(busy()).toBe('true');

    answer();
    await terminal.running();
    await expect.element(starting).toBeVisible();
    expect(busy()).toBe('true');
    await userEvent.keyboard('ls');
    await expect.poll(host.typed).toEqual(['l', 's']);

    host.print(SHELL, 'hi 🎉');
    await expect.element(starting).not.toBeInTheDocument();
    expect(busy()).toBe('false');
    await expect.poll(terminal.shown).toEqual(['hi 🎉']);
    await expect.poll(() => host.requests.drain).toEqual([[SHELL, 'hi 🎉'.length]]);
    host.print(SHELL, '\x1b[6n');
    await expect.poll(() => host.typed().slice(2)).toEqual(['\x1b[1;6R']);
  });

  test('output and an exit that arrive before the start is answered are both shown', async () => {
    const { host, answer } = heldStart();
    const terminal = openTerminal({ host });
    await expect.poll(() => host.requests.create).toHaveLength(1);
    host.print(SHELL, 'goodbye');
    host.exit({ ptyId: SHELL, exitCode: 7, signal: null });
    answer();

    await expect.element(alert).toMatchTextContent('exit code 7');
    await expect.poll(terminal.shown).toEqual(['goodbye']);
    expect(terminal.status()).toBe('exited');
  });

  test("another terminal's output is neither shown nor acknowledged", async () => {
    const host = terminalHost();
    const other = await survivingShell(host, 'other shell');
    const terminal = openTerminal({ host });
    await terminal.running();
    host.print(other, 'leak');
    host.print('live-terminal-2', 'mine');
    await expect.poll(terminal.shown).toEqual(['mine']);
    expect(host.requests.drain).toEqual([['live-terminal-2', 'mine'.length]]);
  });

  test('the brain folder missing is said in place of a shell, with a way to close the terminal', async () => {
    const onClose = vi.fn();
    const host = terminalHost({ create: async () => ({ ok: false, reason: 'no-project' }) });
    openTerminal({ host, onClose });
    await expect.element(alert).toMatchTextContent("a terminal can't start here");
    await expect.element(reportBug).toBeVisible();
    await alert.getByRole('button', { name: 'Close terminal' }).click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  test.for([
    {
      name: 'its agent folder could not be prepared',
      create: async (): Promise<OkPtyCreateResult> => ({
        ok: false,
        reason: 'agent-folder-unavailable',
      }),
      says: "The folder this agent works in couldn't be prepared.",
    },
    {
      name: 'the shell could not be created',
      create: async () => Promise.reject(new Error('fork EMFILE')),
      says: 'fork EMFILE',
    },
    {
      name: 'the shell is gone by the time it is started',
      start: async (): Promise<OkPtyAdoptResult> => ({ ok: false, reason: 'unknown-session' }),
      says: 'This terminal session is no longer available.',
    },
    {
      name: 'the start fails',
      start: async () => Promise.reject(new Error('ipc closed')),
      says: 'ipc closed',
    },
  ])(
    'a terminal that cannot start because $name says so and starts on Try again',
    async ({ says, ...failing }) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const host = terminalHost();
      const working = { create: host.terminal.create, start: host.terminal.start };
      Object.assign(host.terminal, { ...working, ...failing });
      const terminal = openTerminal({ host });
      await expect.element(alert).toMatchTextContent("The terminal couldn't start.");
      await expect.element(alert).toMatchTextContent(says);
      await expect.element(starting).not.toBeInTheDocument();

      Object.assign(host.terminal, working);
      await alert.getByRole('button', { name: 'Try again' }).click();
      await terminal.running();
      await expect.element(alert).not.toBeInTheDocument();
    },
  );

  test('Try again is in view when it takes the keyboard in a dock too short for the whole message', async () => {
    const host = terminalHost();
    host.terminal.create = async () => ({ ok: false, reason: 'agent-folder-unavailable' });
    openTerminal({ host, wrap: (panel) => <div style={{ width: 400, height: 68 }}>{panel}</div> });

    const tryAgain = alert.getByRole('button', { name: 'Try again' });
    await expect.element(tryAgain).toHaveFocus();
    await expect.element(tryAgain).toBeInViewport({ ratio: 1 });
  });
});

test('a terminal opened out of sight starts at the standard size, and its shell learns a size only while it is shown', async () => {
  const terminal = openTerminal({ wrap: (panel) => <div hidden>{panel}</div> });
  await terminal.running();
  expect(terminal.requests.create).toEqual([expect.objectContaining({ cols: 80, rows: 24 })]);
  expect(terminal.sizes).toEqual([]);

  const hidden = terminal.box.querySelector<HTMLElement>('[hidden]');
  if (hidden === null) throw new Error('the hidden wrapper is gone');
  hidden.style.height = '100%';
  hidden.hidden = false;
  await expect.poll(() => terminal.sizes.length).toBeGreaterThan(0);
  const shown = terminal.sizes.at(-1);
  expect(shown).not.toEqual({ cols: 80, rows: 24 });
  terminal.box.style.height = '200px';
  await expect.poll(() => terminal.sizes.at(-1)?.rows).toBeLessThan(shown?.rows ?? 0);

  const grid = () => terminal.box.querySelectorAll('.xterm-rows > div').length;
  await expect.poll(grid).toBe(terminal.sizes.at(-1)?.rows);
  const before = grid();
  hidden.hidden = true;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(grid()).toBe(before);
});

test('a drag to a new size tells the shell the first size and the last, not every step', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const terminal = openTerminal();
  await terminal.running();
  await expect.poll(() => terminal.sizes.length).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(1_000);
  const before = terminal.sizes.length;
  for (const height of [360, 320, 280, 240, 200]) {
    terminal.box.style.height = `${height}px`;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }
  expect(terminal.sizes).toHaveLength(before + 1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(terminal.sizes).toHaveLength(before + 2);
  expect(terminal.sizes.at(-1)?.rows).toBe(
    terminal.box.querySelectorAll('.xterm-rows > div').length,
  );
});

test('a computer without WebGL still shows the terminal', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const terminal = openTerminal({
    members: { config: { e2eSmoke: false } as NonNullable<typeof window.okDesktop>['config'] },
  });
  await terminal.running();
  terminal.print(SHELL, 'ready');
  await expect.poll(terminal.shown).toEqual(['ready']);
});

describe('ending', () => {
  test('a shell that ends says how, and Restart terminal opens a fresh one', async () => {
    const onExit = vi.fn();
    const terminal = openTerminal({ onExit });
    await terminal.running();
    terminal.exit({ ptyId: SHELL, exitCode: 1, signal: null });
    await expect.element(alert).toMatchTextContent('exit code 1');
    expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1, signal: null });

    await alert.getByRole('button', { name: 'Restart terminal' }).click();
    await expect.poll(() => terminal.requests.start).toEqual([SHELL, 'live-terminal-2']);
    await expect.element(alert).not.toBeInTheDocument();
  });

  test.for<{ readonly message: OkPtyExit; readonly says: string }>([
    {
      message: { ptyId: SHELL, neverStarted: true, error: 'posix_spawnp failed' },
      says: 'posix_spawnp failed',
    },
    {
      message: { ptyId: SHELL, neverStarted: true, hostExited: true },
      says: 'The terminal background service stopped before the shell could start.',
    },
    {
      message: { ptyId: SHELL, neverStarted: true, launchFailure: 'unsafe-argument' },
      says: "The terminal can't run this command in the configured shell.",
    },
    { message: { ptyId: SHELL, neverStarted: true }, says: "couldn't start.Try again" },
  ])(
    'a shell that never started is not reported as one that ended: $says',
    async ({ message, says }) => {
      const onExit = vi.fn();
      const terminal = openTerminal({ onExit });
      await terminal.running();
      terminal.exit(message);
      await expect.element(alert).toMatchTextContent("The terminal couldn't start.");
      await expect.element(alert).toMatchTextContent(says);
      await expect.element(alert.getByRole('button', { name: 'Try again' })).toBeVisible();
      await expect.element(reportBug).toBeVisible();
      expect(onExit).not.toHaveBeenCalled();
    },
  );

  test.for<{ readonly message: OkPtyExit; readonly says: string; readonly reports: boolean }>([
    {
      message: { ptyId: SHELL, exitCode: 0, signal: null },
      says: 'The terminal session ended.Restart terminal',
      reports: false,
    },
    {
      message: { ptyId: SHELL, exitCode: 0, signal: 9 },
      says: 'ended (signal 9)',
      reports: false,
    },
    {
      message: { ptyId: SHELL, exitCode: 1, signal: null, error: 'read EIO' },
      says: 'The terminal stopped unexpectedly.Restart terminal',
      reports: true,
    },
    {
      message: { ptyId: SHELL, exitCode: 1, signal: null, hostExited: true },
      says: 'The terminal stopped unexpectedly.',
      reports: true,
    },
  ])(
    'a shell that ended says "$says", with Report a bug: $reports',
    async ({ message, says, reports }) => {
      const terminal = openTerminal();
      await terminal.running();
      terminal.exit(message);
      await expect.element(alert).toMatchTextContent(says);
      expect(reportBug.elements()).toHaveLength(reports ? 1 : 0);
    },
  );
});

describe('coming back after a reload', () => {
  test('a running shell is taken up with its screen, no second one is started, and the questions its screen replays are not answered again', async () => {
    const host = terminalHost();
    const survivor = await survivingShell(host, 'restored$ \x1b[c');
    const terminal = openTerminal({ host, adoptPtyId: survivor });

    await terminal.running();
    await expect.poll(terminal.shown).toEqual(['restored$']);
    expect(host.requests.create).toHaveLength(1);
    expect(host.requests.adopt).toEqual([survivor]);
    expect(host.requests.start).toEqual([survivor]);
    await expect.element(starting).not.toBeInTheDocument();
    await expect.element(terminal.input).toHaveFocus();
    await userEvent.keyboard('x');
    await expect.poll(host.typed).toEqual(['x']);
  });

  test('a long replay gives xterm breaks between writes and enables input only at the end', async () => {
    const writes = vi.spyOn(Terminal.prototype, 'write');
    onTestFinished(() => writes.mockRestore());
    const replay = `${'building the project\r\n'.repeat(10_000)}ready$ \x1b[c`;
    const host = terminalHost();
    const survivor = await survivingShell(host, replay);
    const terminal = openTerminal({ host, adoptPtyId: survivor });

    await expect.poll(terminal.status, { timeout: 10_000 }).toBe('running');
    const xterm = writes.mock.contexts[0];
    assert(xterm instanceof Terminal);
    expect(xterm.buffer.active.length).toBeGreaterThanOrEqual(10_000);
    const chunks = writes.mock.calls.map(([chunk]) => chunk);
    expect(chunks.join('')).toBe(replay);
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(64 * 1024);
    await expect.poll(terminal.shown).toContain('ready$');
    expect(host.typed()).toEqual([]);
  });

  test('a cut replay reports missing output outside the shell screen', async () => {
    const parsed = Promise.withResolvers<() => void>();
    const write = Terminal.prototype.write;
    const replay = vi.spyOn(Terminal.prototype, 'write').mockImplementationOnce(function (
      this: Terminal,
      data,
      done,
    ) {
      assert(done);
      write.call(this, data, () => parsed.resolve(done));
    });
    onTestFinished(() => replay.mockRestore());
    const host = terminalHost({
      adopt: async () => ({ ok: true, replay: 'tail', cols: 80, rows: 24, truncated: true }),
    });
    const terminal = openTerminal({ host, adoptPtyId: SHELL });
    await expect.poll(terminal.shown).toEqual(['tail']);
    await expect.element(page.getByText('… earlier output trimmed')).toBeVisible();
    const finish = await parsed.promise;
    const dismiss = page
      .getByTestId('terminal-replay-trimmed')
      .getByRole('button', { name: 'Dismiss' });
    const button = dismiss.element();
    assert(button instanceof HTMLButtonElement);
    button.focus();
    finish();
    await terminal.running();
    await expect.element(dismiss).toHaveFocus();
    await terminal.input.click();
    await userEvent.keyboard('x');
    await expect.poll(host.typed).toEqual(['x']);
  });

  test('a shell that ends while its screen is drawn again stays ended, and Restart terminal opens a fresh one', async () => {
    const host = terminalHost();
    const survivor = await survivingShell(host, 'long build output\r\n'.repeat(200));
    const listen = host.terminal.onExit;
    host.terminal.onExit = (listener) => {
      queueMicrotask(() => listener({ ptyId: survivor, exitCode: 1, signal: null }));
      return listen(listener);
    };
    const terminal = openTerminal({ host, adoptPtyId: survivor });
    await expect.element(alert).toMatchTextContent('exit code 1');
    await expect.poll(terminal.shown).toContain('long build output');
    expect(terminal.status()).toBe('exited');

    await alert.getByRole('button', { name: 'Restart terminal' }).click();
    await expect.poll(() => host.requests.create).toHaveLength(2);
    await terminal.running();
    expect(host.requests.adopt).toEqual([survivor]);
  });

  test.for([
    {
      name: 'is gone',
      adopt: async (): Promise<OkPtyAdoptResult> => ({ ok: false, reason: 'unknown-session' }),
    },
    { name: 'cannot be asked for', adopt: async () => Promise.reject(new Error('ipc closed')) },
  ])('a fresh shell is started when the old one $name', async ({ adopt }) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const terminal = openTerminal({ host: terminalHost({ adopt }), adoptPtyId: 'pty-gone' });
    await terminal.running();
    expect(terminal.requests.start).toEqual([SHELL]);
  });

  test('a shell being taken up is left running when its terminal goes away first', async () => {
    const host = terminalHost();
    const survivor = await survivingShell(host, '$ ');
    const adoption = Promise.withResolvers<void>();
    const adopt = host.terminal.adopt;
    host.terminal.adopt = async (ptyId) => {
      const adopted = await adopt(ptyId);
      await adoption.promise;
      return adopted;
    };
    const terminal = openTerminal({ host, adoptPtyId: survivor });
    await expect.poll(() => host.requests.adopt).toEqual([survivor]);
    terminal.unmount();
    adoption.resolve();
    await adoption.promise;
    await new Promise((resolve) => setTimeout(resolve));
    expect(host.requests.kill).toEqual([]);
  });

  test('a failure while the terminal is set up again is said, with a way to try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const adopt = async (): Promise<OkPtyAdoptResult> => ({
      ok: true,
      replay: '',
      cols: 80.5,
      rows: 24,
    });
    openTerminal({ host: terminalHost({ adopt }), adoptPtyId: 'pty-1' });
    await expect.element(alert).toMatchTextContent("The terminal couldn't start.");
    await expect.element(alert.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});

test('a failure after the shell is live leaves it running and usable', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(Terminal.prototype, 'focus').mockImplementationOnce(() => {
    throw new Error('focus failed');
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const terminal = openTerminal();
  await terminal.running();
  await expect.element(alert).not.toBeInTheDocument();
  await userEvent.click(terminalScreen(terminal.box));
  await expect.element(terminal.input).toHaveFocus();
  await userEvent.keyboard('ls');
  await expect.poll(terminal.typed).toEqual(['l', 's']);
});

describe('closing', () => {
  test.for(['create', 'start'] as const)(
    'a shell whose %s is still unanswered when its terminal closes is ended',
    async (held) => {
      const host = terminalHost();
      const answer = Promise.withResolvers<void>();
      const { create, start } = host.terminal;
      if (held === 'create')
        host.terminal.create = async (request) => {
          const created = await create(request);
          await answer.promise;
          return created;
        };
      else
        host.terminal.start = async (ptyId) => {
          const started = await start(ptyId);
          await answer.promise;
          return started;
        };
      const terminal = openTerminal({ host });
      await expect
        .poll(() => (held === 'create' ? host.requests.create.length : host.requests.start.length))
        .toBe(1);
      terminal.unmount();
      expect(host.requests.kill).toEqual(held === 'create' ? [] : [SHELL]);
      answer.resolve();
      await expect.poll(() => host.requests.kill).toEqual([SHELL]);
      expect(host.listeners()).toBe(0);
    },
  );

  test.for([
    { leaving: 'closes', persisted: null, shownAgain: false, ended: true },
    { leaving: 'reloads', persisted: false, shownAgain: false, ended: false },
    { leaving: 'is kept for the Back button', persisted: true, shownAgain: false, ended: true },
    {
      leaving: 'starts to unload and is shown again',
      persisted: false,
      shownAgain: true,
      ended: true,
    },
  ])(
    'when the page $leaving, a running shell ends: $ended',
    async ({ persisted, shownAgain, ended }) => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get');
      onTestFinished(() => visibility.mockRestore());
      const terminal = openTerminal();
      await terminal.running();
      if (persisted !== null) {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted }));
        visibility.mockReturnValue(shownAgain ? 'visible' : 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      }
      terminal.unmount();
      expect(terminal.requests.kill).toEqual(ended ? [SHELL] : []);
      expect(terminal.host.listeners()).toBe(0);
    },
  );
});

test("a program's title is passed on", async () => {
  const onTitleChange = vi.fn();
  const terminal = openTerminal({ onTitleChange });
  await terminal.running();
  terminal.print(SHELL, '\x1b]0;claude\x07\x1b]2;claude — done\x07');
  await expect.poll(() => onTitleChange.mock.calls).toEqual([['claude'], ['claude — done']]);
});

test('the readable copy of the screen follows whether assistive technology is on', async () => {
  const listeners = new Set<(active: boolean) => void>();
  const terminal = openTerminal({
    members: {
      config: { e2eSmoke: false } as NonNullable<typeof window.okDesktop>['config'],
      accessibility: {
        isScreenReaderActive: () => false,
        onScreenReaderChanged: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
  const copy = () => terminal.box.querySelector('.xterm-accessibility-tree');
  await terminal.running();
  expect(copy()).toBeNull();
  for (const listener of listeners) listener(true);
  expect(copy()).not.toBeNull();
  for (const listener of listeners) listener(false);
  expect(copy()).toBeNull();
  terminal.unmount();
  expect(listeners.size).toBe(0);
});

test('text a program draws close to the background color is still readable', async () => {
  const terminal = openTerminal();
  await terminal.running();
  terminal.print(SHELL, '\x1b[38;2;250;250;250mfaint\x1b[0m');
  const colors = () => {
    const text = [...terminal.box.querySelectorAll('.xterm-rows span')].find(
      (span) => span.textContent === 'faint',
    );
    const region = page.getByRole('region', { name: 'Terminal' }).element();
    return (
      text && [getComputedStyle(text).color, getComputedStyle(region).backgroundColor].map(rgba)
    );
  };
  await expect.poll(colors).toBeDefined();
  const [text, background] = colors() ?? [];
  assert(text !== undefined && background !== undefined);
  expect(background.slice(0, 3)).toEqual([1, 1, 1]);
  expect(fillContrast(text, background)).toBeGreaterThanOrEqual(4.5);
});

test('a theme change repaints the running terminal and leaves its shell alone', async () => {
  function LightTheme() {
    const { setTheme } = useTheme();
    return (
      <button type="button" onClick={() => setTheme('light')}>
        Light theme
      </button>
    );
  }
  const storageKey = crypto.randomUUID();
  onTestFinished(() => localStorage.removeItem(storageKey));
  const terminal = openTerminal({
    wrap: (panel) => (
      <ThemeProvider storageKey={storageKey} attribute="class" defaultTheme="dark">
        <LightTheme />
        {panel}
      </ThemeProvider>
    ),
  });
  await terminal.running();
  const text = () => {
    const rows = terminal.box.querySelector('.xterm-rows');
    return rows === null ? null : getComputedStyle(rows).color;
  };
  const appText = () => {
    const pixel = document.createElement('canvas').getContext('2d');
    if (pixel === null) throw new Error('no canvas to read the color with');
    pixel.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--foreground');
    pixel.fillRect(0, 0, 1, 1);
    const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
    return `rgb(${red}, ${green}, ${blue})`;
  };
  const drawn = terminal.box.querySelector('.xterm');
  const dark = appText();
  await expect.poll(text).toBe(dark);
  await page.getByRole('button', { name: 'Light theme' }).click();
  await expect.poll(appText).not.toBe(dark);
  await expect.poll(text).toBe(appText());
  expect(terminal.box.querySelector('.xterm')).toBe(drawn);
  expect(terminal.requests.create).toHaveLength(1);
  expect(terminal.requests.kill).toEqual([]);
});
