import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  fullScreenTui,
  observeTerminalScreens,
  WHILE_DRAWN_IN_SOFTWARE,
} from '@/cloud-web/desktop-window/terminal-tui-screen.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { openDock, terminalDockHost } from './terminal-dock.test-helper';

test('programs in terminal tabs out of sight show their screens when their tabs are selected: as drawn after a reload, and at the new size after the dock got taller', async () => {
  const { members, shownTerminalRows, expectShownTerminalRows } =
    observeTerminalScreens(WHILE_DRAWN_IN_SOFTWARE);
  const drawnAsInTheApp = {
    ...members,
    config: { e2eSmoke: false } as OkDesktopBridge['config'],
  };
  const host = await terminalDockHost();
  const opening = openDock({ host, members: drawnAsInTheApp, height: 200 });
  await opening.running(1, WHILE_DRAWN_IN_SOFTWARE);
  const [first, second] = ['live-terminal-1', 'live-terminal-2'];
  await expect
    .poll(() => shownTerminalRows('Terminal 1')?.length, WHILE_DRAWN_IN_SOFTWARE)
    .toBe(host.size(first).rows);
  const drawnAt = host.size(first);
  const programs = [fullScreenTui(drawnAt), fullScreenTui(drawnAt)];
  host.print(first, programs[0].firstFrame.bytes);
  await page.getByRole('button', { name: 'New terminal' }).click();
  await opening.running(2, WHILE_DRAWN_IN_SOFTWARE);
  await expect.poll(() => host.size(second), WHILE_DRAWN_IN_SOFTWARE).toEqual(drawnAt);
  host.print(second, programs[1].firstFrame.bytes);
  await page.getByRole('button', { name: 'New terminal' }).click();
  await opening.running(3, WHILE_DRAWN_IN_SOFTWARE);

  host.reload(opening.unmount);
  const dock = openDock({ host, members: drawnAsInTheApp, height: 200 });
  await dock.running(3, WHILE_DRAWN_IN_SOFTWARE);
  expect([...host.requests.adopt].sort()).toEqual([first, second, 'live-terminal-3']);
  expect(host.size(first)).toEqual(drawnAt);

  await dock.tab('Terminal 1').click();
  await expectShownTerminalRows('Terminal 1', programs[0].firstFrame.screen);
  const answer = programs[0].answer('written after the reload');
  host.print(first, answer.bytes);
  await expectShownTerminalRows('Terminal 1', answer.screen);

  dock.update({ height: 260 });
  await expect
    .poll(() => host.size(first).rows, WHILE_DRAWN_IN_SOFTWARE)
    .toBeGreaterThan(drawnAt.rows);
  const taller = host.size(first);
  expect(host.size(second)).toEqual(drawnAt);
  await dock.tab('Terminal 2').click();
  await expect.poll(() => host.size(second), WHILE_DRAWN_IN_SOFTWARE).toEqual(taller);
  const redrawn = programs[1].redraw(taller);
  host.print(second, redrawn.bytes);
  await expectShownTerminalRows('Terminal 2', redrawn.screen);
  const next = programs[1].answer('written after the dock got taller');
  host.print(second, next.bytes);
  await expectShownTerminalRows('Terminal 2', next.screen);

  dock.update({ height: 320 });
  await expect
    .poll(() => host.size(second).rows, WHILE_DRAWN_IN_SOFTWARE)
    .toBeGreaterThan(taller.rows);
  expect(host.size(first)).toEqual(taller);
  await dock.tab('Terminal 1').click();
  await expect.poll(() => host.size(first), WHILE_DRAWN_IN_SOFTWARE).toEqual(host.size(second));
  const shownAgain = programs[0].redraw(host.size(first));
  host.print(first, shownAgain.bytes);
  await expectShownTerminalRows('Terminal 1', shownAgain.screen);

  expect(host.requests.create).toHaveLength(3);
  expect(host.requests.kill).toEqual([]);
});
