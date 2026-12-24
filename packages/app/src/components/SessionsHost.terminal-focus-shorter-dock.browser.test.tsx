import { waitFor } from '@testing-library/react';
import { useState } from 'react';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { PaneCard } from '@/components/ui/pane-card';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SessionsHost } from './SessionsHost';
import { CommandDialog, CommandInput } from './ui/command';

function Dock({ bridge, height }: { readonly bridge: OkDesktopBridge; readonly height: number }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <PaneCard pane="terminal" style={{ width: 800, height }}>
        <div ref={setContainer} className="flex min-h-0 flex-1 flex-col overflow-hidden" />
      </PaneCard>
      <SessionsHost
        surface="terminal-dock"
        bridge={bridge}
        terminalCapable
        visible
        onVisibleChange={() => {}}
        installedClis={{}}
        container={container}
        isShowing={container !== null}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

async function longTerminal(tabs: 1 | 2) {
  const shells = liveTerminalPaneAnswers();
  installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      platform: 'darwin',
      terminal: shells.terminal,
      config: { e2eSmoke: true } as OkDesktopBridge['config'],
      editor: { notifyViewMenuStateChanged: () => {} } as unknown as OkDesktopBridge['editor'],
    },
  });
  const bridge = window.okDesktop;
  assert.isDefined(bridge);
  const view = renderWithI18n(<Dock bridge={bridge} height={400} />);
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
  shells.print('live-terminal-1', lines.join('\r\n'));
  await expect.poll(() => shells.requests.drain).toHaveLength(1);
  if (tabs === 2) {
    await page.getByRole('button', { name: 'New terminal' }).click();
    await expect.poll(() => shells.requests.start).toHaveLength(2);
  }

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
    const { rows } = shells.size(shell);
    view.rerender(<Dock bridge={bridge} height={200} />);
    await expect.poll(() => shells.size(shell).rows).toBeLessThan(rows);
  };
  const staysInViewWithTheKeyboard = async () => {
    await expect
      .poll(
        () => document.activeElement?.closest('.xterm')?.querySelector('.xterm-rows')?.textContent,
      )
      .toMatch(/line 60\s*$/);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(furthest).toBe(0);
  };
  return { shells, shrink, staysInViewWithTheKeyboard };
}

describe('a terminal made shorter while the keyboard is elsewhere stays in its panel and shows its last lines', () => {
  test('when its tab is selected', async () => {
    const { shells, shrink, staysInViewWithTheKeyboard } = await longTerminal(2);
    await shrink('live-terminal-2');
    await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();
    await expect.poll(() => shells.size('live-terminal-1')).toEqual(shells.size('live-terminal-2'));
    await staysInViewWithTheKeyboard();
  });

  test('when F6 goes back to it from its tab', async () => {
    const { shrink, staysInViewWithTheKeyboard } = await longTerminal(1);
    await userEvent.keyboard('{F6}');
    await expect.element(page.getByRole('tab', { name: 'Terminal 1', exact: true })).toHaveFocus();
    await shrink('live-terminal-1');
    await userEvent.keyboard('{F6}');
    await staysInViewWithTheKeyboard();
  });

  test('when Tab moves into it', async () => {
    const { shrink, staysInViewWithTheKeyboard } = await longTerminal(1);
    page.getByRole('tabpanel').element().focus();
    await expect.element(page.getByRole('tabpanel')).toHaveFocus();
    await shrink('live-terminal-1');
    await userEvent.keyboard('{Tab}');
    await staysInViewWithTheKeyboard();
  });

  test('when a dialog opened from it closes', async () => {
    const { shrink, staysInViewWithTheKeyboard } = await longTerminal(1);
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
    await shrink('live-terminal-1');
    view.rerender(dialog(false));
    await staysInViewWithTheKeyboard();
  });
});
