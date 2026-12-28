import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { getBrainScope } from '@/lib/brain-scope';
import { deepActiveElement } from '@/lib/focus-return';
import {
  leaveHoverOn,
  startForcingStyles,
  tapElementCenter,
} from '@/test-utils/chromium-touch.test-helper';
import {
  sidebarBrainMenuButton,
  sidebarBrainNames,
  sidebarBrainRow,
} from './shell-brain-tree.test-helper';
import {
  ACME,
  closeShell,
  LAUNCH,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';

const EVERY_BRAIN = [LAUNCH.name, ROADMAP.name];
const SHARED_PAGE = {
  id: '00000000-0000-4000-8000-0000000000f1',
  brainId: LAUNCH.brainId,
  title: 'Launch plan',
  etag: '"shared-grant"',
  sharedBy: null,
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspaceId: ACME.workspaceId,
  workspaceAlias: ACME.alias,
  workspaceName: ACME.name,
  workspaceStanding: 'member',
  url: 'https://example.com/acme/launch/~/launch-plan.md',
} as const;

const findField = page.getByRole('textbox', { name: 'Find a brain', exact: true });

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(closeShell);

function workspaceSidebar(): HTMLElement {
  const sidebar = document.querySelector<HTMLElement>('[data-slot="shell-sidebar"]');
  if (sidebar === null) throw new Error('The shell rendered no workspace sidebar.');
  return sidebar;
}

function findToggle(): HTMLElement {
  return within(workspaceSidebar()).getByRole('button', { name: 'Find a brain' });
}

async function openBrains() {
  const shell = await openShellAt('/acme', [], [[SHARED_PAGE]], 'mounted');
  await screen.findByRole('heading', { level: 1 });
  await waitFor(() => expect(sidebarBrainNames()).toEqual(EVERY_BRAIN));
  return shell;
}

async function openFind(): Promise<void> {
  await userEvent.hover(within(workspaceSidebar()).getByText('Brains', { exact: true }));
  await userEvent.click(findToggle());
  await expect.element(findField).toBeVisible();
}

async function filterBrains(): Promise<void> {
  await openFind();
  await userEvent.keyboard(ROADMAP.alias);
  await waitFor(() => expect(sidebarBrainNames()).toEqual([ROADMAP.name]));
}

async function openRowMenu(): Promise<HTMLElement> {
  await userEvent.hover(sidebarBrainRow(ROADMAP.name));
  await userEvent.click(await waitFor(sidebarBrainMenuButton));
  const menu = await screen.findByRole('menu');
  await waitFor(() => expect(menu).toHaveFocus());
  return menu;
}

async function openFilteredBrainMenu(): Promise<HTMLElement> {
  await filterBrains();
  const menu = await openRowMenu();
  await expect.element(findField).toHaveValue(ROADMAP.alias);
  expect(findToggle()).toHaveAttribute('aria-pressed', 'true');
  expect(sidebarBrainNames()).toEqual([ROADMAP.name]);
  return menu;
}

async function expectMenuAndFindClosed(when: string): Promise<void> {
  await expect.poll(() => screen.queryByRole('menu'), { message: `the menu ${when}` }).toBeNull();
  await expect
    .poll(() => findToggle().getAttribute('aria-pressed'), { message: `Find ${when}` })
    .toBe('false');
  await expect.poll(sidebarBrainNames, { message: `the brains ${when}` }).toEqual(EVERY_BRAIN);
  await expect.element(findField).not.toBeInTheDocument();
}

interface DriverPoint {
  readonly x: number;
  readonly y: number;
}

function inTopFrame(element: Element): DriverPoint {
  const box = element.getBoundingClientRect();
  let x = box.left + box.width / 2;
  let y = box.top + box.height / 2;
  let frame: Window = window;
  while (frame.frameElement instanceof HTMLElement) {
    const host = frame.frameElement;
    const hostBox = host.getBoundingClientRect();
    const scale = host.offsetWidth === 0 ? 1 : hostBox.width / host.offsetWidth;
    x = hostBox.left + (host.clientLeft + x) * scale;
    y = hostBox.top + (host.clientTop + y) * scale;
    frame = frame.parent;
  }
  return { x, y };
}

async function penTap(element: Element): Promise<void> {
  const point = inTopFrame(element);
  const tip = { ...point, pointerType: 'pen', button: 'left', clickCount: 1 } as const;
  await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...tip, buttons: 1 });
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...tip, buttons: 0 });
}

async function whileMousePressed(
  element: Element,
  check: () => Promise<void>,
  releaseOver: Element = element,
): Promise<void> {
  const left = { button: 'left', clickCount: 1 } as const;
  const start = inTopFrame(element);
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    ...start,
    ...left,
    buttons: 1,
  });
  try {
    await check();
  } finally {
    const end = inTopFrame(releaseOver);
    await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, buttons: 1 });
    await cdp().send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...end,
      ...left,
      buttons: 0,
    });
  }
}

function recordClicks(target: HTMLElement): string[] {
  const origins: string[] = [];
  target.addEventListener(
    'click',
    (event) => {
      origins.push(event.isTrusted && event instanceof PointerEvent ? event.pointerType : 'other');
    },
    true,
  );
  return origins;
}

test('a brain that a finger has left looks as it did before', async () => {
  expect(matchMedia('(any-hover: none)').matches).toBe(true);
  await openBrains();
  const brain = sidebarBrainRow(ROADMAP.name);
  const resting = getComputedStyle(brain).backgroundColor;
  await startForcingStyles();

  await leaveHoverOn(brain);

  expect(getComputedStyle(brain).backgroundColor).toBe(resting);
});

describe('Find a brain with a filtered brain row menu open', () => {
  test.each([
    { pointer: 'mouse', press: (target: HTMLElement) => userEvent.click(target) },
    { pointer: 'pen', press: penTap },
    { pointer: 'touch', press: tapElementCenter },
  ])(
    'one $pointer press on Find closes the menu and the search and restores all brains',
    async ({ pointer, press }) => {
      await openBrains();
      await openFilteredBrainMenu();
      const find = findToggle();
      const clicks = recordClicks(find);

      await press(find);

      await expect.poll(() => clicks).toEqual([pointer]);
      await expectMenuAndFindClosed('after the press');
    },
  );
});

test('a brain row menu opens at its row over the brains Find left, and Escape closes both and returns focus to the row', async () => {
  await openBrains();
  const menu = await openFilteredBrainMenu();
  await expect
    .poll(() => {
      const row = sidebarBrainRow(ROADMAP.name).getBoundingClientRect();
      const { left, top } = menu.getBoundingClientRect();
      return (
        left >= row.left + row.width / 2 && left <= row.right && top >= row.top && top <= row.bottom
      );
    })
    .toBe(true);

  await userEvent.keyboard('{Escape}');
  await expectMenuAndFindClosed('after Escape');
  await expect.poll(deepActiveElement).toBe(sidebarBrainRow(ROADMAP.name));

  await openFind();
  await openRowMenu();
  await waitFor(() => expect(findToggle()).toHaveAttribute('aria-pressed', 'false'));
  expect(sidebarBrainNames()).toEqual(EVERY_BRAIN);
});

describe('a press outside a filtered brain row menu', () => {
  test('by touch closes the menu and the search when the finger lands, before it lifts', async () => {
    await openBrains();
    await openFilteredBrainMenu();
    const heading = screen.getByRole('heading', { level: 1 });

    await tapElementCenter(heading, () => expectMenuAndFindClosed('while the finger is down'));

    await expectMenuAndFindClosed('after the finger lifts');
  });

  test('by mouse closes the menu and the search at the press, and a link pressed that way takes the focus', async () => {
    const { router } = await openBrains();
    const sidebar = within(workspaceSidebar());

    await openFilteredBrainMenu();
    await whileMousePressed(sidebarBrainRow(ROADMAP.name), () =>
      expectMenuAndFindClosed('while the press on the list is held'),
    );
    expect(router.state.location.pathname).toBe('/acme');

    await openFilteredBrainMenu();
    const home = sidebar.getByRole('link', { name: 'Home' });
    await userEvent.click(home);
    await expectMenuAndFindClosed('after a click on Home');
    expect(home).toHaveFocus();

    await openFilteredBrainMenu();
    await whileMousePressed(sidebar.getByRole('link', { name: SHARED_PAGE.title }), () =>
      expectMenuAndFindClosed('while the press on the link below the list is held'),
    );
  });
});

test('a press on Find let go elsewhere keeps the filter, or only dismisses an open row menu, and Find still works after it', async () => {
  await openBrains();
  const abandonFindPress = () =>
    whileMousePressed(
      findToggle(),
      async () => {},
      within(workspaceSidebar()).getByRole('button', { name: 'New brain' }),
    );

  await filterBrains();
  await abandonFindPress();
  await expect.element(findField).toHaveValue(ROADMAP.alias);
  expect(findToggle()).toHaveAttribute('aria-pressed', 'true');
  expect(sidebarBrainNames()).toEqual([ROADMAP.name]);
  await userEvent.click(findToggle());
  await expectMenuAndFindClosed('after the next click on Find');

  await openFilteredBrainMenu();
  await abandonFindPress();
  await expectMenuAndFindClosed('after the abandoned press');
  findToggle().focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(findField).toBeVisible();
  await expect.poll(deepActiveElement).toBe(findField.element());
  await expect.element(findField).toHaveValue('');
  expect(findToggle()).toHaveAttribute('aria-pressed', 'true');
});

test('Find is closed when the collapsed workspace sidebar opens again, whether Find or a row menu was open', async () => {
  await openBrains();
  const toggle = screen.getByRole('button', { name: 'Workspace sidebar' });
  const reopen = async () => {
    await waitFor(() => expect(sidebarBrainNames()).toEqual([]));
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'));
    await expectMenuAndFindClosed('after the sidebar opens again');
  };

  await filterBrains();
  await userEvent.click(toggle);
  await reopen();

  await openFilteredBrainMenu();
  act(() => toggle.click());
  await reopen();
});

test('Settings in a filtered brain row menu closes it and moves focus into the settings of that brain', async () => {
  const { router } = await openBrains();
  const menu = await openFilteredBrainMenu();

  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Settings' }));

  const dialog = page.getByTestId('brain-settings-dialog');
  await expect.element(dialog.getByRole('heading', { name: 'General' })).toBeVisible();
  expect(router.state.location.href).toBe(`/acme/${ROADMAP.alias}/?settings=general`);
  await expect.poll(() => dialog.element().contains(document.activeElement)).toBe(true);
  expect(screen.queryByRole('menu')).toBeNull();
  await expect.element(findField).not.toBeInTheDocument();
});

function opacityOnScreen(element: Element): number {
  let opacity = 1;
  for (let node: Node | null = element; node !== null; ) {
    if (node instanceof Element) opacity *= Number(getComputedStyle(node).opacity);
    node = node instanceof ShadowRoot ? node.host : node.parentNode;
  }
  return opacity;
}

test('on a phone a brain row in the drawer shows its menu button untouched, and a tap on it opens the whole menu on screen, whose Settings opens that brain with its settings', async () => {
  await page.viewport(440, 763);
  const { router } = await openShellAt(`/acme/${LAUNCH.alias}/`, [], [], 'mounted');
  await expect.poll(() => getBrainScope().brainPath).toBe(`/acme/${LAUNCH.alias}`);
  await tapElementCenter(
    page.getByRole('button', { name: 'Workspace sidebar', exact: true }).element(),
  );
  const drawer = page.getByRole('dialog', { name: 'Workspace', exact: true });
  await expect.poll(() => drawer.element().getBoundingClientRect().left).toBe(0);
  const menuButton = sidebarBrainRow(ROADMAP.name).querySelector('[data-item-action-affordance]');
  if (menuButton === null) throw new Error('The brain row shows no menu button.');
  expect(opacityOnScreen(menuButton)).toBeGreaterThan(0.3);

  await tapElementCenter(menuButton);
  const menu = page.getByRole('menu');
  await expect.element(menu).toBeVisible();
  await expect.element(menu).toBeInViewport({ ratio: 1 });
  expect(document.documentElement.scrollWidth).toBe(440);
  expect(router.state.location.pathname).toBe(`/acme/${LAUNCH.alias}/`);

  await tapElementCenter(menu.getByRole('menuitem', { name: 'Settings', exact: true }).element());
  await expect.element(page.getByRole('dialog', { name: 'General', exact: true })).toBeVisible();
  expect(router.state.location.href).toBe(`/acme/${ROADMAP.alias}/?settings=general`);
});
