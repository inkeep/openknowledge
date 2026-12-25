import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { installWindowControlsReserve } from '@/lib/window-controls-reserve';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { CAPTION_WIDTH, openHeaderWindow } from './app-header-window.test-helper';
import { BENGALI_HEADER_FONT, expectHeaderFont, loadHeaderFont } from './header-font.test-helper';

class WindowControlsOverlay extends EventTarget {
  visible = true;
  area = new DOMRect(0, 0, innerWidth, 44);
  getTitlebarAreaRect() {
    return this.area;
  }
  report(width: number) {
    this.area = new DOMRect(0, 0, width, 44);
    this.dispatchEvent(new Event('geometrychange'));
  }
}

test('the pane buttons move clear of Linux window controls that report their size late, while the header lays out and once it has settled', async () => {
  await loadHeaderFont(BENGALI_HEADER_FONT);
  const overlay = new WindowControlsOverlay();
  Object.defineProperty(navigator, 'windowControlsOverlay', { configurable: true, value: overlay });
  onTestFinished(() => {
    Reflect.deleteProperty(navigator, 'windowControlsOverlay');
  });
  onTestFinished(installWindowControlsReserve());
  const { viewport } = await openHeaderWindow({
    platform: 'linux',
    locale: 'bn',
    beta: true,
    captionReserve: 'synced',
  });
  overlay.report(viewport.width);
  await expect.element(page.getByTestId('header-pane-button-agents')).toBeVisible();
  const controlsEdge = viewport.width - CAPTION_WIDTH.linux;
  const buttonsPastTheControls = () =>
    [...document.querySelectorAll('[data-testid^="header-pane-button-"]')]
      .filter((button) => button.getBoundingClientRect().right > controlsEdge + 0.5)
      .map((button) => button.getAttribute('data-testid'));
  expect(buttonsPastTheControls(), 'before the controls report their size').not.toEqual([]);

  overlay.report(controlsEdge);
  expect(buttonsPastTheControls()).toEqual([]);

  overlay.report(viewport.width);
  await expect.poll(buttonsPastTheControls).not.toEqual([]);
  await expect.element(page.getByRole('menuitem', { name: 'ফাইল', exact: true })).toBeVisible();
  await expectHeaderFont(BENGALI_HEADER_FONT, page.getByRole('menuitem').elements());
  await settleAnimations();
  overlay.report(controlsEdge);
  expect(buttonsPastTheControls()).toEqual([]);
});
