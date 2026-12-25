import type { ComponentProps, ReactElement } from 'react';
import { assert, expect, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  type DesktopBridgeStandInAnswers,
  installDesktopBridgeStandIn,
} from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge, OkPtyExit, OkPtyNotice } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalPanel } from './TerminalPanel';

type Terminal = OkDesktopBridge['terminal'];

export function terminalHost(answers: Partial<Terminal> = {}) {
  const shells = liveTerminalPaneAnswers();
  const exitListeners = new Set<(message: OkPtyExit) => void>();
  const noticeListeners = new Set<(message: OkPtyNotice) => void>();
  const sizes: { readonly cols: number; readonly rows: number }[] = [];
  let dataListeners = 0;
  const terminal: Terminal = {
    ...shells.terminal,
    onData: (listener) => {
      dataListeners += 1;
      const stop = shells.terminal.onData(listener);
      return () => {
        dataListeners -= 1;
        stop();
      };
    },
    resize: (ptyId, cols, rows) => {
      sizes.push({ cols, rows });
      shells.terminal.resize(ptyId, cols, rows);
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    onNotice: (listener) => {
      noticeListeners.add(listener);
      return () => noticeListeners.delete(listener);
    },
    claudePreflight: async () => ({ claude: 'present' }),
    cliPreflight: async () => ({ onPath: 'present' }),
    ...answers,
  };
  return {
    terminal,
    requests: shells.requests,
    sizes,
    print: shells.print,
    size: shells.size,
    list: shells.terminal.list,
    listeners: () => dataListeners + exitListeners.size + noticeListeners.size,
    typed: () => shells.requests.input.map(([, data]) => data),
    exit: (message: OkPtyExit) => {
      for (const listener of exitListeners) listener(message);
    },
    notify: (message: OkPtyNotice) => {
      for (const listener of noticeListeners) listener(message);
    },
  };
}

export async function survivingShell(host: ReturnType<typeof terminalHost>, screen: string) {
  const created = await host.terminal.create({ cols: 80, rows: 24 });
  assert(created.ok);
  await host.terminal.start(created.ptyId);
  host.print(created.ptyId, screen);
  return created.ptyId;
}

export function openTerminal({
  host = terminalHost(),
  platform = 'darwin',
  answers,
  members,
  wrap = (panel) => panel,
  ...props
}: {
  readonly host?: ReturnType<typeof terminalHost>;
  readonly platform?: OkDesktopBridge['platform'];
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly members?: Partial<OkDesktopBridge>;
  readonly wrap?: (panel: ReactElement) => ReactElement;
} & Omit<ComponentProps<typeof TerminalPanel>, 'bridge'> = {}) {
  const standIn = installDesktopBridgeStandIn({
    windowKind: 'terminal',
    answers,
    otherMembers: {
      platform,
      terminal: host.terminal,
      config: { e2eSmoke: true } as OkDesktopBridge['config'],
      getPathForFile: (file) => `/dropped/${file.name}`,
      ...members,
    },
  });
  const bridge = window.okDesktop;
  assert.isDefined(bridge);
  const box = document.createElement('div');
  box.style.cssText = 'width: 800px; height: 400px';
  document.body.append(box);
  onTestFinished(() => box.remove());
  const ui = (next: Partial<typeof props>) =>
    wrap(<TerminalPanel bridge={bridge} {...props} {...next} />);
  const view = renderWithI18n(ui({}), { container: box });
  const status = () =>
    box.querySelector<HTMLElement>('[data-terminal-status]')?.dataset.terminalStatus;
  return {
    ...host,
    host,
    bridge,
    standIn,
    box,
    status,
    running: () => expect.poll(status).toBe('running'),
    input: page.elementLocator(box).getByRole('textbox', { name: 'Terminal input' }),
    shown: () => shownRows(box),
    rerender: (next: Partial<typeof props>) => view.rerender(ui(next)),
    replace: view.rerender,
    unmount: view.unmount,
  };
}

function shownRows(box: HTMLElement): string[] {
  return [...box.querySelectorAll('.xterm-rows > div')]
    .map((row) => row.textContent?.replaceAll('\u00a0', ' ').trimEnd() ?? '')
    .filter((row) => row !== '');
}

export function terminalScreen(box: HTMLElement): HTMLElement {
  const screen = box.querySelector<HTMLElement>('.xterm-screen');
  assert(screen !== null, 'the terminal has no screen');
  return screen;
}

export function dropFiles(
  box: HTMLElement,
  names: readonly string[],
  data: DataTransfer = new DataTransfer(),
): boolean {
  const target = box.querySelector('[data-terminal-status]');
  assert(target !== null, 'the terminal left its panel');
  for (const name of names) data.items.add(new File(['x'], name, { type: 'text/markdown' }));
  const taken = (type: 'dragover' | 'drop') =>
    !target.dispatchEvent(
      new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }),
    );
  return taken('dragover') && taken('drop');
}
