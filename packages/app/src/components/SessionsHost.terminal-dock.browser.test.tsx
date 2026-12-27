import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act } from '@testing-library/react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { terminalEnabledKey } from '@/lib/acp/enabled-agents';
import { hasInflightThreadLaunch, launchAgentThread } from '@/lib/acp/launch-agent-thread';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { deepActiveElement } from '@/lib/focus-return';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { writePreferBareTerminal } from '@/lib/terminal-new-tab-store';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { requestPreferredSession } from './handoff/preferred-session-events';
import { requestActiveTerminalInput } from './handoff/terminal-input-events';
import { subscribeToTerminalLaunchRequests } from './handoff/terminal-launch-events';
import { openDock, terminalDockHost } from './terminal-dock.test-helper';
import { CommandDialog, CommandInput } from './ui/command';

const [FIRST, SECOND, THIRD] = ['live-terminal-1', 'live-terminal-2', 'live-terminal-3'];

beforeEach(() => {
  localStorage.clear();
  __resetLocalMenuActionBusForTests();
});
afterEach(__resetLocalMenuActionBusForTests);

async function dockWith(tabs: number, options: Omit<Parameters<typeof openDock>[0], 'host'> = {}) {
  const dock = openDock({ host: await terminalDockHost(), ...options });
  await dock.running(1);
  for (let count = 2; count <= tabs; count++) {
    await page.getByRole('button', { name: 'New terminal' }).click();
    await dock.running(count);
  }
  return dock;
}

type Dock = Awaited<ReturnType<typeof dockWith>>;

function typedInto(dock: Dock, shell: string) {
  return dock.requests.input.filter(([ptyId]) => ptyId === shell).map(([, data]) => data);
}

function keysLeftAlone() {
  const left: string[] = [];
  const record = (event: KeyboardEvent) => {
    if (!event.defaultPrevented && !['Meta', 'Shift', 'Control'].includes(event.key))
      left.push(event.key);
  };
  document.addEventListener('keydown', record, { capture: true });
  onTestFinished(() => document.removeEventListener('keydown', record, { capture: true }));
  return left;
}

describe('opening', () => {
  test.for([
    { pick: 'nothing yet', cli: null, bare: false, starts: undefined },
    { pick: 'an agent CLI', cli: 'cursor', bare: false, starts: 'cursor' },
    { pick: 'a plain terminal, after an agent CLI', cli: 'cursor', bare: true, starts: undefined },
  ] as const)(
    'an empty terminal starts one tab of what the person last picked: $pick; asking for a new one adds another',
    async ({ cli, bare, starts }) => {
      if (cli !== null) saveStickyAgent(terminalCliId(cli));
      writePreferBareTerminal(bare);
      const ready = vi.fn();
      const dock = openDock({
        host: await terminalDockHost(),
        visible: false,
        onPreferredSessionHostReady: ready,
      });
      await expect.poll(() => ready.mock.calls.length).toBe(1);
      expect(dock.panels()).toEqual([]);

      dock.update({ visible: true });
      await dock.running(1);
      expect(dock.created().map(({ launchCli }) => launchCli)).toEqual([starts]);

      let claimed = false;
      act(() => {
        claimed = requestPreferredSession();
      });
      expect(claimed).toBe(true);
      await dock.running(2);
      expect(dock.created().map(({ launchCli }) => launchCli)).toEqual([starts, starts]);
    },
  );

  test('each launch opens its own tab beside a running shell, once', async () => {
    const launch = (nonce: number) => ({ prompt: null, cli: 'claude', nonce }) as const;
    const dock = await dockWith(1, { launch: launch(1) });
    expect(dock.created().map(({ launchCli }) => launchCli)).toEqual(['claude']);
    dock.update({ launch: launch(1) });
    dock.update({ launch: launch(2) });
    await dock.running(2);
    expect(dock.selected()).toBe('Terminal 2');
    dock.update({ launch: launch(2) });
    expect(dock.tabs()).toHaveLength(2);
    expect(dock.created()).toHaveLength(2);
    expect(dock.requests.input).toEqual([]);

    await page.getByRole('button', { name: 'New terminal' }).click();
    await dock.running(3);
    dock.update({ launch: launch(3) });
    await dock.running(4);
    expect(dock.requests.kill).toEqual([]);
  });

  test('an agent chat still starting does not keep the terminal from opening its shell', async () => {
    const agent = { source: 'registry', id: 'claude-acp', name: 'Claude' } as const;
    const created = Promise.withResolvers<ThreadInfo>();
    const create = vi
      .spyOn(getAgentThreadClient(), 'createThread')
      .mockReturnValueOnce(created.promise);
    onTestFinished(() => create.mockRestore());
    const launch = launchAgentThread({ agent, prompt: 'Review the notes' });
    onTestFinished(async () => {
      created.resolve({
        threadId: 'agent-launch',
        agent,
        title: 'Review the notes',
        status: 'ready',
        createdAt: 1,
        lastActivityAt: 2,
        lastSeq: 0,
      });
      await launch;
    });
    expect(hasInflightThreadLaunch()).toBe(true);
    const dock = openDock({ host: await terminalDockHost(), visible: false });
    await expect.poll(dock.saved).toBeDefined();
    dock.update({ visible: true });
    await dock.running(1);
    expect(dock.tabs()).toEqual(['Terminal 1']);
  });
});

describe('opening while the settings of this computer are being read', () => {
  async function openDuringRead() {
    const device = createDeviceSettingsFixture();
    const read = Promise.withResolvers<{ settings: object }>();
    device.endpoint.answerLocal('device.settings.get', () => read.promise);
    const ready = vi.fn();
    const dock = openDock({
      host: await terminalDockHost(),
      visible: false,
      wrapper: device.Wrapper,
      onPreferredSessionHostReady: ready,
    });
    await expect.poll(() => ready.mock.calls.length).toBe(1);
    dock.update({ visible: true });
    return {
      ...dock,
      answerCursorCli: (inMenus: boolean) =>
        read.resolve({
          settings: {
            'agents.inMenus': {
              value: { [terminalEnabledKey('cursor')]: inMenus },
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        }),
    };
  }

  test.for([
    {
      cursor: 'on, every tab asked for meanwhile opens with it',
      inMenus: true,
      asked: 2,
      starts: ['cursor', 'cursor'],
    },
    { cursor: 'off, a plain shell opens', inMenus: false, asked: 0, starts: [undefined] },
  ])(
    'a tab for an agent CLI waits, and once that CLI turns out to be $cursor',
    async ({ inMenus, asked, starts }) => {
      saveStickyAgent(terminalCliId('cursor'));
      writePreferBareTerminal(false);
      const dock = await openDuringRead();
      for (let ask = 0; ask < asked; ask++) act(() => requestPreferredSession());
      expect(dock.panels()).toEqual([]);

      dock.answerCursorCli(inMenus);
      await dock.running(starts.length);
      expect(dock.created().map(({ launchCli }) => launchCli)).toEqual(starts);
    },
  );

  test('a plain shell opens at once', async () => {
    writePreferBareTerminal(true);
    const dock = await openDuringRead();
    await dock.running(1);
    expect(dock.created().map(({ launchCli }) => launchCli)).toEqual([undefined]);
  });
});

test('moving the terminal, even through a moment with no place for it, keeps every shell, its order and the selected tab, under the same controls', async () => {
  const dock = await dockWith(2, { onTerminalPlacementChange: () => {} });
  const terminals = dock.terminals();
  await dock.tab('Terminal 1').click();
  for (const place of ['right', 'nowhere', 'bottom'] as const) {
    dock.update({ place });
    if (place === 'nowhere') {
      expect(dock.panels()).toEqual([]);
      continue;
    }
    await expect
      .poll(() => page.getByTestId(`terminal-${place}`).element().querySelectorAll('.xterm').length)
      .toBe(2);
    expect(dock.terminals()).toEqual(terminals);
    expect(dock.selected()).toBe('Terminal 1');
    const controls = page.getByTestId(`terminal-${place}`).getByRole('button').elements();
    expect(controls.map((control) => control.getAttribute('aria-label'))).toEqual([
      'Close Terminal 1',
      'Close Terminal 2',
      'New terminal',
      'Choose what a new tab starts',
      place === 'right' ? 'Move Terminal to bottom' : 'Move Terminal to right',
    ]);
  }
  expect(dock.created()).toHaveLength(2);
  expect(dock.requests.kill).toEqual([]);
});

test('what is typed goes to the terminal shown: the new one, the one selected, and the same one after hiding', async () => {
  const dock = await dockWith(2);
  await userEvent.keyboard('b');
  await dock.tab('Terminal 1').click();
  await userEvent.keyboard('a');
  dock.update({ visible: false });
  await expect.element(dock.editor).toHaveFocus();
  await userEvent.keyboard('x');
  dock.update({ visible: true });
  await expect.poll(() => document.activeElement?.className).toContain('xterm-helper-textarea');
  await userEvent.keyboard('c');

  await expect.poll(() => typedInto(dock, FIRST)).toEqual(['a', 'c']);
  expect(typedInto(dock, SECOND)).toEqual(['b']);
  expect(dock.selected()).toBe('Terminal 1');
  expect(dock.created()).toHaveLength(2);
  expect(dock.requests.kill).toEqual([]);
});

describe('hiding the terminal by keyboard', () => {
  async function dockBesideField() {
    const field = document.createElement('input');
    const tree = document.createElement('div');
    tree.attachShadow({ mode: 'open' }).append(field);
    document.body.append(tree);
    onTestFinished(() => tree.remove());
    const dock = await dockWith(1);
    dock.update({ visible: false });
    return {
      ...dock,
      field,
      openFromField: async (last: () => Promise<void>) => {
        field.focus();
        await last();
        dock.update({ visible: true });
        await expect.element(dock.input).toHaveFocus();
      },
      typeAndHide: async () => {
        await userEvent.keyboard('ls');
        dock.update({ visible: false });
      },
    };
  }

  test('returns to the field it was opened from by keyboard', async () => {
    const dock = await dockBesideField();
    await dock.openFromField(() => userEvent.keyboard('x'));
    await dock.typeAndHide();
    await expect.poll(deepActiveElement).toBe(dock.field);
  });

  test('returns to the editor when the field it was opened from was reached by a click', async () => {
    const dock = await dockBesideField();
    await dock.openFromField(() => userEvent.click(dock.field));
    await dock.typeAndHide();
    await expect.element(dock.editor).toHaveFocus();
  });

  test('returns to the editor once the person has been elsewhere since, also when that place is gone', async () => {
    const dock = await dockBesideField();
    await dock.openFromField(() => userEvent.keyboard('x'));
    const passing = document.createElement('input');
    document.body.append(passing);
    passing.focus();
    passing.remove();
    await userEvent.keyboard('x');
    dock.input.element().focus();
    await dock.typeAndHide();
    await expect.element(dock.editor).toHaveFocus();
  });

  test('returns to the editor when the last thing done in it was a click', async () => {
    const dock = await dockBesideField();
    await dock.openFromField(() => userEvent.keyboard('x'));
    await dock.tab('Terminal 1').click();
    dock.update({ visible: false });
    await expect.element(dock.editor).toHaveFocus();
  });
});

test("a tab carries its own program's title, then the name the person gives it, until they clear that name", async () => {
  const dock = await dockWith(2);
  const title = (text: string) => dock.print(FIRST, `\x1b]0;${text}\x07`);
  title('vim plan.md');
  await expect.poll(dock.tabs).toEqual(['vim plan.md', 'Terminal 2']);
  title('vim notes.md');
  await expect.poll(dock.tabs).toEqual(['vim notes.md', 'Terminal 2']);
  title('   ');
  await expect.poll(dock.tabs).toEqual(['Terminal 1', 'Terminal 2']);

  await dock.tab('Terminal 1').dblClick();
  await page.getByRole('textbox', { name: 'Rename Terminal 1' }).fill('deploy');
  await userEvent.keyboard('{Enter}');
  await expect.poll(dock.tabs).toEqual(['deploy', 'Terminal 2']);
  await expect.poll(() => dock.meta).toContainEqual([FIRST, { customLabel: 'deploy' }]);
  title('claude');
  dock.print(FIRST, 'drawn');
  await expect.poll(() => dock.requests.drain.at(-1)).toEqual([FIRST, 'drawn'.length]);
  expect(dock.tabs()).toEqual(['deploy', 'Terminal 2']);

  await dock.tab('deploy').dblClick();
  await page.getByRole('textbox', { name: 'Rename deploy' }).fill('');
  await userEvent.keyboard('{Enter}');
  await expect.poll(dock.tabs).toEqual(['claude', 'Terminal 2']);
});

describe('a terminal made shorter while the keyboard is elsewhere stays in its panel and shows its last lines', () => {
  async function longTerminal(tabs: number) {
    const dock = await dockWith(tabs, { height: 400 });
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    dock.print(FIRST, lines.join('\r\n'));
    await expect.poll(() => dock.requests.drain).toHaveLength(1);
    let furthest = Number.NEGATIVE_INFINITY;
    let frame = requestAnimationFrame(function look() {
      for (const around of document.querySelectorAll(
        'section[aria-label="Terminal"], :has(section[aria-label="Terminal"])',
      ))
        furthest = Math.max(furthest, around.scrollTop);
      frame = requestAnimationFrame(look);
    });
    onTestFinished(() => cancelAnimationFrame(frame));
    const shrink = async (shell: string) => {
      const { rows } = dock.size(shell);
      dock.update({ height: 200 });
      await expect.poll(() => dock.size(shell).rows).toBeLessThan(rows);
    };
    const shownWithTheKeyboard = async () => {
      await expect
        .poll(
          () =>
            document.activeElement?.closest('.xterm')?.querySelector('.xterm-rows')?.textContent,
        )
        .toMatch(/line 60\s*$/);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(furthest).toBe(0);
    };
    return { dock, shrink, shownWithTheKeyboard };
  }

  test('when its tab is selected', async () => {
    const { dock, shrink, shownWithTheKeyboard } = await longTerminal(2);
    await shrink(SECOND);
    await dock.tab('Terminal 1').click();
    await expect.poll(() => dock.size(FIRST)).toEqual(dock.size(SECOND));
    await shownWithTheKeyboard();
  });

  test('when F6 goes back to it from its tab', async () => {
    const { dock, shrink, shownWithTheKeyboard } = await longTerminal(1);
    await userEvent.keyboard('{F6}');
    await expect.element(dock.tab('Terminal 1')).toHaveFocus();
    await shrink(FIRST);
    await userEvent.keyboard('{F6}');
    await shownWithTheKeyboard();
  });

  test('when Tab moves into it', async () => {
    const { shrink, shownWithTheKeyboard } = await longTerminal(1);
    page.getByRole('tabpanel').element().focus();
    await expect.element(page.getByRole('tabpanel')).toHaveFocus();
    await shrink(FIRST);
    await userEvent.keyboard('{Tab}');
    await shownWithTheKeyboard();
  });

  test('when a dialog opened from it closes', async () => {
    const { shrink, shownWithTheKeyboard } = await longTerminal(1);
    const dialog = (open: boolean) => (
      <CommandDialog
        open={open}
        title="Commands"
        description="Search for a command to run"
        label="Commands"
        query=""
        onQueryChange={() => {}}
        resetHighlightKey=""
      >
        <CommandInput />
      </CommandDialog>
    );
    const view = renderWithI18n(dialog(false));
    view.rerender(dialog(true));
    await expect.element(page.getByRole('combobox')).toHaveFocus();
    await shrink(FIRST);
    view.rerender(dialog(false));
    await shownWithTheKeyboard();
  });
});

describe('keys', () => {
  test('on a Mac Command+Shift+arrow moves the selected tab and Command+number selects by place, from a focused terminal only', async () => {
    const dock = await dockWith(3);
    const terminals = dock.terminals();
    await userEvent.keyboard('{Meta>}{Shift>}{ArrowLeft}{/Shift}{/Meta}');
    await expect.poll(dock.tabs).toEqual(['Terminal 1', 'Terminal 3', 'Terminal 2']);
    await expect
      .element(page.getByTestId('terminal-reorder-announcer'))
      .toHaveTextContent('Moved Terminal 3 to position 2 of 3');
    expect(dock.terminals()).toEqual(terminals);

    await userEvent.keyboard('{Meta>}3{/Meta}');
    await expect.poll(dock.selected).toBe('Terminal 2');
    await expect.poll(() => document.activeElement?.className).toContain('xterm-helper-textarea');

    expect(dock.requests.input).toEqual([]);

    const left = keysLeftAlone();
    await userEvent.keyboard('{Meta>}{Shift>}{ArrowRight}{/Shift}5{/Meta}1{Escape}');
    expect(left).toEqual(['ArrowRight', '5', '1', 'Escape']);
    await expect.poll(() => typedInto(dock, SECOND).slice(-2)).toEqual(['1', '\x1b']);
    await dock.editor.click();
    await userEvent.keyboard('{Meta>}1{/Meta}');
    expect(left.at(-1)).toBe('1');
    expect(dock.selected()).toBe('Terminal 2');
    expect(dock.tabs()).toEqual(['Terminal 1', 'Terminal 3', 'Terminal 2']);
  });

  test('on Linux the same keys take Control, and a name being typed keeps them for its text', async () => {
    const dock = await dockWith(3, { platform: 'linux' });
    await userEvent.keyboard('{Control>}{Shift>}{ArrowLeft}{/Shift}{/Control}');
    await expect.poll(dock.tabs).toEqual(['Terminal 1', 'Terminal 3', 'Terminal 2']);
    await userEvent.keyboard('{Control>}3{/Control}');
    await expect.poll(dock.selected).toBe('Terminal 2');
    expect(dock.requests.input).toEqual([]);

    await dock.tab('Terminal 2').dblClick();
    const left = keysLeftAlone();
    await userEvent.keyboard('{Control>}{Shift>}{ArrowLeft}{/Shift}{/Control}');
    expect(left).toEqual(['ArrowLeft']);
    expect(dock.tabs()).toEqual(['Terminal 1', 'Terminal 3', 'Terminal 2']);
  });
});

describe('closing', () => {
  test('a tab ends its own shell only, hands the keyboard to the tab on its left, or its right, and leaves the other names alone', async () => {
    const dock = await dockWith(3);
    await dock.tab('Terminal 2').click();
    await page.getByRole('button', { name: 'Close Terminal 2' }).click();
    await expect.poll(() => dock.requests.kill).toEqual([SECOND]);
    expect(dock.tabs()).toEqual(['Terminal 1', 'Terminal 3']);
    await userEvent.keyboard('a');
    await expect.poll(() => typedInto(dock, FIRST)).toEqual(['a']);

    await page.getByRole('button', { name: 'Close Terminal 1' }).click();
    await expect.poll(() => dock.requests.kill).toEqual([SECOND, FIRST]);
    await userEvent.keyboard('c');
    await expect.poll(() => typedInto(dock, THIRD)).toEqual(['c']);
    await page.getByRole('button', { name: 'New terminal' }).click();
    await dock.running(2);
    expect(dock.tabs()).toEqual(['Terminal 3', 'Terminal 4']);

    await page.getByRole('button', { name: 'Close Terminal 3' }).click();
    await expect.poll(dock.tabs).toEqual(['Terminal 4']);
    expect(dock.selected()).toBe('Terminal 4');
  });

  test('the last tab hides the terminal and goes back to the editor', async () => {
    const dock = await dockWith(1);
    await page.getByRole('button', { name: 'Close Terminal 1' }).click();
    await expect.poll(dock.panels).toEqual([]);
    expect(dock.visibility).toEqual([[false, 'session-close']]);
    await expect.element(dock.editor).toHaveFocus();
  });

  test('a terminal that cannot start here closes from its own notice', async () => {
    const dock = openDock({
      host: await terminalDockHost({ create: async () => ({ ok: false, reason: 'no-project' }) }),
    });
    const close = page.getByRole('button', { name: 'Close terminal', exact: true });
    await expect.element(close).toBeVisible();
    expect(page.getByRole('button', { name: 'Report a bug' }).elements()).toEqual([]);
    await close.click();
    await expect.poll(dock.panels).toEqual([]);
  });
});

test('the menu opens and ends terminals, knows whether one is running, and leaves closing a tab to the editor', async () => {
  const dock = openDock({ host: await terminalDockHost(), visible: false });
  await expect.poll(() => dock.liveness.at(-1)).toBe(false);
  dock.update({ visible: true });
  await dock.running(1);
  expect(dock.liveness.at(-1)).toBe(true);
  act(() => emitLocalMenuAction('new-terminal'));
  await dock.running(2);
  expect(dock.selected()).toBe('Terminal 2');
  act(() => emitLocalMenuAction('close-active-tab-or-window'));
  expect(dock.tabs()).toHaveLength(2);

  act(() => emitLocalMenuAction('kill-terminal'));
  await expect.poll(dock.tabs).toEqual(['Terminal 1']);
  act(() => emitLocalMenuAction('kill-terminal'));
  await expect.poll(dock.tabs).toEqual([]);
  expect(dock.liveness.at(-1)).toBe(false);
  expect(dock.requests.kill).toEqual([SECOND, FIRST]);
});

describe('text sent to the terminal from a page', () => {
  const passage = 'explain\u0003 this\r\n';
  const labeled =
    'explain<control-0003> this\n\nControl characters in the text above are shown as <control-NNNN> labels; the source document holds the raw characters.\n';

  test('goes to the agent CLI running there without being submitted, whole when the CLI takes pastes', async () => {
    const dock = await dockWith(1, { launch: { prompt: null, cli: 'codex', nonce: 1 } });
    await act(async () => requestActiveTerminalInput(passage));
    await expect.poll(() => typedInto(dock, FIRST)).toEqual([labeled]);

    dock.print(FIRST, '\x1b[?2004hready');
    await expect.poll(() => dock.requests.drain).toHaveLength(1);
    await act(async () => requestActiveTerminalInput(passage));
    await expect
      .poll(() => typedInto(dock, FIRST))
      .toEqual([labeled, `\x1b[200~${labeled}\x1b[201~`]);
    expect(dock.tabs()).toHaveLength(1);
  });

  test.for(['a plain shell', 'a shell kept from before a reload'])(
    'is never typed into %s: a new agent CLI is asked for instead',
    async (running) => {
      const survivors = running === 'a plain shell' ? [] : [{ customLabel: null, ordinal: 1 }];
      const dock = openDock({ host: await terminalDockHost({ survivors }) });
      await dock.running(1);
      const asked: unknown[] = [];
      onTestFinished(
        subscribeToTerminalLaunchRequests((request) => {
          assert(request.kind === 'cli');
          asked.push([request.prompt, request.cli, request.stage]);
        }),
      );
      await act(async () => requestActiveTerminalInput('explain this'));
      expect(asked).toEqual([['explain this', 'claude', true]]);
      expect(dock.requests.input).toEqual([]);
      expect(dock.tabs()).toHaveLength(1);
    },
  );

  test('is given back as unsent, and never typed, when it is a question for the agents panel', async () => {
    const dock = await dockWith(1, { launch: { prompt: null, cli: 'claude', nonce: 1 } });
    const onSettled = vi.fn();
    act(() =>
      requestActiveTerminalInput('Is this needed?', { submit: true, target: 'agents', onSettled }),
    );
    expect(onSettled.mock.calls).toEqual([['failed']]);
    expect(dock.requests.input).toEqual([]);
  });
});
