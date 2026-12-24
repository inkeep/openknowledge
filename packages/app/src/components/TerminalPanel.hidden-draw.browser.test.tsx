import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  liveTerminalPaneAnswers,
  terminalPanelBridge,
} from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalPanel } from './TerminalPanel';

const PRINTED = 'what a program printed earlier';

function drawBeforeXtermHearsItIsHidden() {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

function countTextMeasurements() {
  let count = 0;
  const observer = new MutationObserver((changes) => {
    for (const { target } of changes)
      if (target instanceof Element && target.matches('.xterm-width-cache-measure-container > *'))
        count += 1;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => count;
}

function firstRow(): Element {
  const row = document.querySelector('.xterm-rows > *');
  if (row === null) throw new Error('the terminal has no rows');
  return row;
}

function firstRowWidthInCells(cols: number): number {
  const text = document.createRange();
  text.selectNodeContents(firstRow());
  const screenWidth = document.querySelector('.xterm-screen')?.getBoundingClientRect().width ?? 0;
  return text.getBoundingClientRect().width / (screenWidth / cols);
}

test('a terminal taken back in a hidden tab measures no text until the tab is shown, and then draws at full width', async () => {
  drawBeforeXtermHearsItIsHidden();
  const shells = liveTerminalPaneAnswers();
  await shells.terminal.create({ cols: 120, rows: 14 });
  await shells.terminal.start('live-terminal-1');
  shells.print('live-terminal-1', Array(13).fill(PRINTED).join('\r\n'));
  const measurements = countTextMeasurements();

  renderWithI18n(
    <div data-testid="tab" hidden className="h-60 w-[60rem]">
      <TerminalPanel bridge={terminalPanelBridge(shells.terminal)} adoptPtyId="live-terminal-1" />
    </div>,
  );
  await expect.poll(() => firstRow().textContent).toBe(PRINTED);
  expect(measurements()).toBe(0);

  page.getByTestId('tab').element().removeAttribute('hidden');

  await expect
    .poll(() => firstRowWidthInCells(shells.size('live-terminal-1').cols))
    .toBeCloseTo(PRINTED.length, 0);
  expect(measurements()).toBeGreaterThan(0);
  expect(firstRow().textContent).toBe(PRINTED);
});
