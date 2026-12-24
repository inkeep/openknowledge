import { waitFor } from '@testing-library/react';
import { useState } from 'react';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { PaneCard } from '@/components/ui/pane-card';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SessionsHost } from './SessionsHost';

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

function scrolledOutOfItsPanel() {
  let furthest = Number.NEGATIVE_INFINITY;
  let frame = requestAnimationFrame(function look() {
    for (const panel of document.querySelectorAll('section[aria-label="Terminal"]'))
      furthest = Math.max(furthest, panel.scrollTop);
    frame = requestAnimationFrame(look);
  });
  onTestFinished(() => cancelAnimationFrame(frame));
  return () => furthest;
}

test('a terminal whose tab is selected after the dock got shorter stays in its panel, shows its last lines and takes the keyboard', async () => {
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
  await page.getByRole('button', { name: 'New terminal' }).click();
  await expect.poll(() => shells.requests.start).toHaveLength(2);

  view.rerender(<Dock bridge={bridge} height={200} />);
  await expect
    .poll(() => shells.size('live-terminal-2').rows)
    .toBeLessThan(shells.size('live-terminal-1').rows);
  const scrolled = scrolledOutOfItsPanel();
  await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();

  await expect.poll(() => shells.size('live-terminal-1')).toEqual(shells.size('live-terminal-2'));
  await expect
    .poll(
      () => document.activeElement?.closest('.xterm')?.querySelector('.xterm-rows')?.textContent,
    )
    .toMatch(/line 60\s*$/);
  expect(scrolled()).toBe(0);
});
