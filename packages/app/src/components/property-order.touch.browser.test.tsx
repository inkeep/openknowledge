import { HocuspocusProvider } from '@hocuspocus/provider';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { SKILL_RESERVED_KEYS } from '@/lib/reserved-property-keys';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';
import { liftWithKeyboard } from './property-panel.test-helper';

afterEach(cleanup);

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(390, 844);
  assert(matchMedia('(pointer: coarse) and (hover: none)').matches, 'a phone screen');
});

function openProperties(source: string, reservedKeys?: readonly string[]) {
  const provider = new HocuspocusProvider({ ...UNCONNECTED_SOCKET, name: crypto.randomUUID() });
  onTestFinished(() => provider.destroy());
  const text = provider.document.getText('source');
  text.insert(0, source);
  renderWithI18n(
    <PropertyProvider>
      <PropertyPanel provider={provider} reservedKeys={reservedKeys} />
    </PropertyProvider>,
  );
  return {
    storedKeys: () => [...text.toString().matchAll(/^(\w+):/gm)].map(([, key]) => key),
    shownKeys: () =>
      screen.getAllByTestId('property-row').map((row) => row.getAttribute('data-key')),
  };
}

const grip = (key: string) => screen.getByRole('button', { name: `Drag ${key} to reorder` });

// WARN: a finger lifted in motion is a flick to Chromium, and it swallows the next tap, even in the next test file.
const FINGER_RESTS_MS = 200;

async function touchDrag(from: Element, to: Element) {
  const centre = (element: Element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  };
  const start = centre(from);
  const end = centre(to);
  const touch = (type: 'touchStart' | 'touchMove', y: number) =>
    cdp().send('Input.dispatchTouchEvent', { type, touchPoints: [browserPoint(start.x, y)] });
  await touch('touchStart', start.y);
  for (const share of [0.25, 0.5, 0.75, 1])
    await touch('touchMove', start.y + (end.y - start.y) * share);
  await expect.element(page.getByText(/owner is over status\. 1 of 4/)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, FINGER_RESTS_MS));
  await touch('touchMove', end.y);
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function openMoveMenu(key: string) {
  await settleAnimations();
  await userEvent.click(grip(key));
  const menu = page.getByRole('menu', { name: `Move ${key}` });
  await expect.element(menu).toBeVisible();
  await settleAnimations();
  return menu;
}

async function chooseMove(key: string, direction: 'Move up' | 'Move down') {
  const menu = await openMoveMenu(key);
  const { left, right, top, bottom } = menu.element().getBoundingClientRect();
  expect(Math.min(left, top)).toBeGreaterThanOrEqual(0);
  expect(right).toBeLessThanOrEqual(innerWidth);
  expect(bottom).toBeLessThanOrEqual(innerHeight);
  await menu.getByRole('menuitem', { name: direction }).click();
  await expect.element(menu).not.toBeInTheDocument();
}

test('on a phone a property moves by a drag on its visible grip, by the menu a tap on it opens, and by keyboard', async () => {
  const { storedKeys, shownKeys } = openProperties(
    '---\ntitle: Page\nstatus: draft\nowner: Alex\ntags: []\n---\n',
  );
  const icon = grip('status').querySelector('svg');
  if (icon === null) throw new Error('The grip has no icon');
  expect(textMeasurement(icon).ratio, 'the resting grip').toBeGreaterThanOrEqual(3);

  const menu = await openMoveMenu('title');
  await expect.element(menu.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
  await userEvent.keyboard('{Escape}');
  await expect.element(menu).not.toBeInTheDocument();
  await chooseMove('title', 'Move down');
  await expect.poll(storedKeys).toEqual(['status', 'title', 'owner', 'tags']);
  await chooseMove('owner', 'Move up');
  await expect.poll(storedKeys).toEqual(['status', 'owner', 'title', 'tags']);

  await liftWithKeyboard(page.getByRole('button', { name: 'Drag title to reorder' }));
  await expect
    .element(page.getByText(/Picked up title from Properties\. 3 of 4/))
    .toBeInTheDocument();
  await userEvent.keyboard('{ArrowUp}');
  await expect.element(page.getByText(/title is over owner\. 2 of 4/)).toBeInTheDocument();
  await userEvent.keyboard(' ');
  await expect.poll(storedKeys).toEqual(['status', 'title', 'owner', 'tags']);
  await settleAnimations();

  await touchDrag(grip('owner'), grip('status'));
  await expect.poll(storedKeys).toEqual(['owner', 'status', 'title', 'tags']);
  await expect.poll(shownKeys).toEqual(['owner', 'status', 'title', 'tags']);
});

test('on a skill page a moved property passes the name, which keeps its place in the file', async () => {
  const { storedKeys } = openProperties(
    '---\ndescription: Checks a move.\nname: tapped\nlicense: MIT\nowner: Alex\ntags: []\n---\n',
    SKILL_RESERVED_KEYS,
  );
  await chooseMove('description', 'Move down');
  await expect.poll(storedKeys).toEqual(['license', 'name', 'description', 'owner', 'tags']);
});

describe('with the styles of the app', () => {
  withAppStylesheet();

  test('a group gives up no width on a tablet for a date inside it, saved or half typed', async () => {
    await page.viewport(1024, 800);
    openProperties('---\nreviewed:\n  due: 2027-04-12\n---\n');
    await page.getByRole('button', { name: 'Add property to reviewed' }).click();
    await page.getByRole('textbox', { name: 'New property name' }).fill('sent');
    await page.getByRole('button', { name: 'sent type: Text. Click to change.' }).click();
    await page.getByRole('menuitemradio', { name: 'Date' }).click();
    for (const key of ['due', 'sent']) {
      const calendar = page.getByRole('button', { name: `Open date picker for ${key}` });
      await expect.element(calendar).toBeVisible();
    }
    assert(document.activeElement instanceof HTMLElement);
    document.activeElement.blur();

    const [group] = screen.getAllByTestId('property-row');
    const value = group.querySelector('[data-slot="property-value"]');
    assert(value !== null);
    await expect
      .poll(() => group.getBoundingClientRect().right - value.getBoundingClientRect().right)
      .toBeLessThan(8);
  });
});
