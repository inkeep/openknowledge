import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { toast } from '@/lib/toast';
import {
  openTerminal,
  survivingShell,
  terminalHost,
  terminalScreen,
} from './terminal-panel.test-helper';

const SHELL = 'live-terminal-1';
const URL = 'https://example.com/plans';
const OTHER_URL = 'https://example.org/notes';

type Shell = OkDesktopBridge['shell'];

afterEach(() => {
  window.location.hash = '';
});

async function terminalWithLinks({
  folder = '/brain',
  adoptFolder,
}: {
  readonly folder?: string | null;
  readonly adoptFolder?: string;
} = {}) {
  const host = terminalHost();
  const create = host.terminal.create;
  host.terminal.create = async (request) => {
    const created = await create(request);
    return created.ok ? { ...created, folder } : created;
  };
  const adoptPtyId = adoptFolder === undefined ? null : await survivingShell(host, '');
  const checkTargetExists = vi.fn<OkDesktopBridge['project']['checkTargetExists']>(
    async ({ projectPath }) => (projectPath === (adoptFolder ?? folder) ? 'exists' : 'unreadable'),
  );
  const terminal = openTerminal({
    host,
    adoptPtyId,
    adoptFolder: adoptFolder ?? null,
    members: { project: { checkTargetExists } as unknown as OkDesktopBridge['project'] },
    wrap: (panel) => (
      <>
        <BaseToaster />
        {panel}
      </>
    ),
  });
  const shell = {
    openExternal: vi.fn<Shell['openExternal']>(async () => {}),
    openAsset: vi.fn<Shell['openAsset']>(async () => ({ ok: true })),
    revealAsset: vi.fn<Shell['revealAsset']>(async () => ({ ok: true })),
    revealExternal: vi.fn<Shell['revealExternal']>(async () => ({ ok: true, outcome: 'revealed' })),
  };
  Object.assign(terminal.bridge.shell, shell);
  await terminal.running();
  return { ...terminal, ...shell };
}

type LinkedTerminal = Awaited<ReturnType<typeof terminalWithLinks>>;

async function click(
  terminal: LinkedTerminal,
  text: string,
  {
    button,
    clickCount,
    modifiers = [],
  }: {
    readonly button?: 'right' | 'middle';
    readonly clickCount?: number;
    readonly modifiers?: readonly ('Meta' | 'Control' | 'Shift')[];
  } = {},
) {
  const screen = terminalScreen(terminal.box);
  const rows = [...terminal.box.querySelectorAll('.xterm-rows > div')].map(
    (row) => row.textContent?.replaceAll('\u00a0', ' ') ?? '',
  );
  const row = rows.findIndex((line) => line.includes(text));
  assert(row !== -1, `the terminal shows no "${text}"`);
  const cols = terminal.sizes.at(-1)?.cols ?? terminal.requests.create.at(-1)?.cols;
  assert.isDefined(cols);
  const cell = screen.getBoundingClientRect().width / cols;
  const position = {
    x: ((rows[row] ?? '').indexOf(text) + 1.5) * cell,
    y: (row + 0.5) * (screen.getBoundingClientRect().height / rows.length),
  };
  await userEvent.hover(screen, { position: { x: position.x, y: position.y + cell * 6 } });
  await userEvent.hover(screen, { position });
  await expect.poll(() => screen.className).toContain('xterm-cursor-pointer');
  await userEvent.click(screen, { position, button, clickCount, modifiers: [...modifiers] });
}

async function print(terminal: LinkedTerminal, text: string, until = text) {
  terminal.print(SHELL, `\x1b[2J\x1b[H${text}`);
  const drawn = () => terminal.shown().join('').replaceAll(' ', '');
  await expect.poll(drawn).toContain(until.replaceAll(' ', ''));
}

describe('a web address', () => {
  test('opens once where links open, on a double click too, whether it is written out or stands behind other words', async () => {
    const terminal = await terminalWithLinks();
    const linked = (url: string, words: string) => `\x1b]8;;${url}\x07${words}\x1b]8;;\x07`;
    await print(
      terminal,
      `see ${linked(URL, 'the plan')}\r\nor ${linked(OTHER_URL, OTHER_URL)}`,
      OTHER_URL,
    );
    await click(terminal, 'the plan');
    await expect.poll(() => terminal.openExternal.mock.calls).toEqual([[URL]]);
    await click(terminal, OTHER_URL, { clickCount: 2 });
    await expect.poll(() => terminal.openExternal.mock.calls).toEqual([[URL], [OTHER_URL]]);
  });

  test.for([
    {
      by: 'a Command-click',
      options: { modifiers: ['Meta'] },
      opens: [[URL, { newWindow: true }]],
    },
    {
      by: 'a Shift-double-click',
      options: { modifiers: ['Shift'], clickCount: 2 },
      opens: [[URL, { newWindow: true }]],
    },
    { by: 'a middle click', options: { button: 'middle' }, opens: [[URL, { newWindow: true }]] },
    { by: 'a secondary click', options: { button: 'right' }, opens: [] },
    { by: 'a Control-click on a Mac', options: { modifiers: ['Control'] }, opens: [] },
  ] as const)('$by opens $opens', async ({ options, opens }) => {
    const terminal = await terminalWithLinks();
    await print(terminal, `see ${URL}`);
    await click(terminal, URL, options);
    if (opens.length === 0) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(terminal.openExternal).not.toHaveBeenCalled();
      await click(terminal, URL);
      await expect.poll(() => terminal.openExternal.mock.calls).toEqual([[URL]]);
    } else await expect.poll(() => terminal.openExternal.mock.calls).toEqual(opens);
  });

  test('is not opened by the Shift-click that ends a selection on it', async () => {
    const terminal = await terminalWithLinks();
    await print(terminal, `start of the line ${URL}`);
    await userEvent.click(terminalScreen(terminal.box), { position: { x: 4, y: 5 } });
    await click(terminal, URL, { modifiers: ['Shift'] });
    await expect
      .poll(() => terminal.box.querySelectorAll('.xterm-selection > div').length)
      .toBeGreaterThan(0);
    expect(terminal.openExternal).not.toHaveBeenCalled();
    await click(terminal, URL, { button: 'middle' });
    await expect.poll(() => terminal.openExternal.mock.calls).toEqual([[URL, { newWindow: true }]]);
  });

  test('that did not open says so and opens on Try again, unless its terminal has closed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const terminal = await terminalWithLinks();
    const failed = page.getByText("Couldn't open the link.");
    terminal.openExternal.mockRejectedValueOnce(new Error('no browser'));
    await print(terminal, `see ${URL}\r\nand ${OTHER_URL}`, OTHER_URL);
    await click(terminal, URL);
    await expect.element(failed).toBeVisible();
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => terminal.openExternal.mock.calls).toEqual([[URL], [URL]]);
    await expect.element(failed).not.toBeInTheDocument();

    const opening = Promise.withResolvers<void>();
    terminal.openExternal.mockReturnValueOnce(opening.promise);
    await click(terminal, OTHER_URL);
    await expect.poll(() => terminal.openExternal.mock.lastCall).toEqual([OTHER_URL]);
    terminal.replace(<BaseToaster />);
    opening.reject(new Error('no browser'));
    await expect.poll(() => vi.mocked(console.warn).mock.calls).toHaveLength(2);
    toast.show({ title: 'Something later' });
    await expect.element(page.getByText('Something later')).toBeVisible();
    expect(failed.elements()).toEqual([]);
  });

  test('is left to a program that tracks the mouse, while a file still opens', async () => {
    const terminal = await terminalWithLinks();
    await print(terminal, `see ${URL}\r\nwrote data/x.csv\x1b[?1000h\x1b[?1006h`, 'x.csv');
    await click(terminal, 'data/x.csv');
    await expect.poll(() => terminal.openAsset.mock.calls).toEqual([['data/x.csv']]);
    await click(terminal, URL);
    await expect.poll(() => terminal.typed().join('')).toContain('\x1b[<0;');
    expect(terminal.openExternal).not.toHaveBeenCalled();
  });
});

describe('a file path', () => {
  test.for([
    { line: 'edited notes/a.md', text: 'notes/a.md', hash: '#/notes/a.md' },
    { line: 'cd packages/app/', text: 'packages/app', hash: '#/packages/app/' },
    { line: 'edited ./tool.py, a page in this brain', text: './tool.py', hash: '#/tool.py' },
  ])('in "$line" shows the editor and then opens $hash there', async ({ line, text, hash }) => {
    onTestFinished(() => {
      __resetPaneVisibilityStoreForTests();
      __resetPageListCacheForTests();
    });
    setPageListCache({
      pages: new Set(['tool.py']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Set([storedDocumentPath('tool.py')]), true),
    });
    const asked: unknown[] = [];
    paneVisibilityStore.subscribeRequests((request) => {
      asked.push({ ...request, before: window.location.hash });
    });
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    const terminal = await terminalWithLinks();
    await print(terminal, line);
    await click(terminal, text);
    await expect.poll(() => window.location.hash).toBe(hash);
    expect(asked).toEqual([{ pane: 'editor', open: true, before: '' }]);
  });

  test('that is no page opens in its own app, one outside the brain folder is shown in its folder, and one that is gone is said', async () => {
    const terminal = await terminalWithLinks();
    await print(terminal, 'wrote data/x.csv and /tmp/out/report.pdf');
    await click(terminal, 'data/x.csv');
    await expect.poll(() => terminal.openAsset.mock.calls).toEqual([['data/x.csv']]);
    terminal.revealExternal.mockResolvedValue({ ok: false, reason: 'not-found' });
    await click(terminal, '/tmp/out/report.pdf');
    await expect.poll(() => terminal.revealExternal.mock.calls).toEqual([['/tmp/out/report.pdf']]);
    await expect.element(page.getByText("Couldn't find report.pdf.")).toBeVisible();
  });

  test.for([
    { started: 'in a brain folder', options: { folder: '/brains/wine' }, page: true },
    { started: 'outside any brain folder', options: { folder: null }, page: false },
    { started: 'before a reload', options: { adoptFolder: '/brains/wine' }, page: true },
  ])(
    'written in full, from a shell started $started, opens as a page: $page',
    async ({ options, page: opensPage }) => {
      const terminal = await terminalWithLinks(options);
      await print(terminal, 'edited /brains/wine/notes/a.md');
      await click(terminal, '/brains/wine/notes/a.md');
      if (opensPage) await expect.poll(() => window.location.hash).toBe('#/notes/a.md');
      else
        await expect
          .poll(() => terminal.revealExternal.mock.calls)
          .toEqual([['/brains/wine/notes/a.md']]);
    },
  );

  test('that wraps onto the next line opens whole from either half', async () => {
    const terminal = await terminalWithLinks();
    const cols = terminal.sizes.at(-1)?.cols ?? terminal.requests.create[0]?.cols;
    assert.isDefined(cols);
    await print(terminal, `${'.'.repeat(cols - 13)} docs/guide/very-long.md`);
    for (const half of ['docs/guide', 'y-long.md']) {
      window.location.hash = '';
      await click(terminal, half);
      await expect.poll(() => window.location.hash).toBe('#/docs/guide/very-long.md');
    }
  });
});
