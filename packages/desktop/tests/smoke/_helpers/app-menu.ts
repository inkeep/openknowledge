import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './smoke-test';

export type AppMenuItemMatch =
  | { readonly label: string; readonly accelerator: null }
  | { readonly label: null; readonly accelerator: string };

export const APP_WINDOW_FOCUS_BOUND_MS = 5_000;

const APP_MENU_CLICK_BOUND_MS = 10_000;

export type MenuClickOutcome = 'clicked' | 'focusing' | 'disabled' | 'missing' | 'window-closed';

export type MenuClickMain = Pick<
  typeof Electron.CrossProcessExports,
  'app' | 'BrowserWindow' | 'Menu'
>;

export interface MenuClickRequest {
  readonly label: string | null;
  readonly accelerator: string | null;
  readonly windowId: number;
}

export function clickMenuItemInMain(
  main: MenuClickMain,
  request: MenuClickRequest,
): MenuClickOutcome {
  const target = main.BrowserWindow.fromId(request.windowId);
  if (target === null) return 'window-closed';
  if (main.BrowserWindow.getFocusedWindow()?.id !== request.windowId) {
    main.app.focus({ steal: true });
    target.show();
    target.focus();
    return 'focusing';
  }
  const pending = [...(main.Menu.getApplicationMenu()?.items ?? [])];
  for (let item = pending.shift(); item !== undefined; item = pending.shift()) {
    const matches =
      request.label === null
        ? item.accelerator === request.accelerator
        : item.label === request.label;
    if (matches) {
      if (!item.enabled) return 'disabled';
      item.click();
      return 'clicked';
    }
    pending.push(...(item.submenu?.items ?? []));
  }
  return 'missing';
}

export type WindowFocusOutcome = 'focused' | 'focusing' | 'window-closed';

export function focusWindowInMain(main: MenuClickMain, windowId: number): WindowFocusOutcome {
  const target = main.BrowserWindow.fromId(windowId);
  if (target === null) return 'window-closed';
  if (main.BrowserWindow.getFocusedWindow()?.id === windowId) return 'focused';
  main.app.focus({ steal: true });
  target.show();
  target.focus();
  return 'focusing';
}

export function refuseFocusBesideAnotherTest(running: {
  readonly workers: number;
  readonly locks: readonly string[];
}): void {
  if (running.workers === 1 || running.locks.includes('-exclusive-')) return;
  throw new Error(
    "This test takes the focus of the machine, and another test can take it back. Add test.describe.configure({ lock: '-exclusive-' }) to its file.",
  );
}

export async function focusAppWindow(app: ElectronApplication, page: Page): Promise<number> {
  const { config, locks } = test.info();
  refuseFocusBesideAnotherTest({ workers: config.workers, locks });
  const targetWindow = await app.browserWindow(page);
  const windowId = await targetWindow.evaluate((win: Electron.BrowserWindow) => win.id);
  await expect(async () => {
    const outcome = await app.evaluate(focusWindowInMain, windowId);
    expect(outcome, `window ${windowId} did not take focus: ${outcome}`).toBe('focused');
  }).toPass({ timeout: APP_WINDOW_FOCUS_BOUND_MS });
  return windowId;
}

export async function clickAppMenuItem(
  app: ElectronApplication,
  page: Page,
  match: AppMenuItemMatch,
): Promise<void> {
  const windowId = await focusAppWindow(app, page);
  const name = match.label ?? match.accelerator;
  await expect(async () => {
    const outcome = await app.evaluate(clickMenuItemInMain, {
      label: match.label,
      accelerator: match.accelerator,
      windowId,
    });
    expect(outcome, `the app menu item ${name} was not clicked: ${outcome}`).toBe('clicked');
  }).toPass({ timeout: APP_MENU_CLICK_BOUND_MS });
}
