import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { AppHeader } from '@/components/AppHeader';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibility,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  fillContrast,
  rgba,
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const shell = vi.hoisted(() => ({ singleFile: false }));

vi.mock('@/lib/single-file-mode', () => ({
  useSingleFileMode: () => shell.singleFile,
}));
vi.mock('@/lib/brain-capabilities', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-capabilities')>(
    '@/lib/brain-capabilities',
  );
  return { ...actual, useServerServesSearch: () => true };
});
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: 'docs/notes',
    activeTarget: { kind: 'doc' },
    activeProvider: null,
  }),
}));
vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));
vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <button type="button">Resources</button>,
}));

const PANE_HIDDEN: PaneVisibility = { open: false, onScreen: false };
const PANE_SHOWN: PaneVisibility = { open: true, onScreen: true };

function setElectronHost(
  options: { platform?: string; menu?: boolean; instanceLabel?: string } = {},
) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: options.platform,
      instanceLabel: options.instanceLabel,
      menu: options.menu ? { dispatch: async () => null } : undefined,
      config: {
        mode: 'editor',
        projectName: 'Field Notes',
        projectPath: '/projects/field-notes',
        capabilities: { localFs: true },
      },
      state: { query: () => Promise.resolve({}) },
      project: { listRecent: () => Promise.resolve([]) },
    },
  });
}

function publishPanes(
  editor: PaneVisibility | null = null,
  { terminal = true }: { terminal?: boolean } = {},
) {
  act(() => {
    paneVisibilityStore.publish({
      editor,
      agents: PANE_HIDDEN,
      terminal: terminal ? PANE_HIDDEN : null,
    });
  });
}

function renderHeader(
  onOpenSearch: () => void = () => {},
  { width = 1280, reserve }: { width?: number; reserve?: { left?: number; right?: number } } = {},
) {
  const frame = document.createElement('div');
  frame.style.width = `${width}px`;
  frame.style.setProperty('--ok-titlebar-reserve-left', `${reserve?.left ?? 0}px`);
  frame.style.setProperty('--ok-titlebar-reserve-right', `${reserve?.right ?? 0}px`);
  document.body.append(frame);
  const view = renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <AppHeader onOpenSearch={onOpenSearch} onSearchIntent={() => {}} />
    </QueryClientProvider>,
    { container: frame },
  );
  return { frame, view };
}

function group(name: 'leading' | 'center' | 'trailing'): HTMLElement {
  const element = screen
    .getByRole('banner')
    .querySelector<HTMLElement>(`[data-app-header-${name}]`);
  if (element === null) throw new Error(`The header has no ${name} group`);
  return element;
}

function follows(earlier: Element, later: Element): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function trailingInOrder(): HTMLElement[] {
  return [
    screen.getByTestId('presence-bar'),
    screen.getByRole('button', { name: 'Settings' }),
    screen.getByRole('button', { name: 'Resources' }),
    screen.getByTestId('header-pane-divider'),
    screen.getByRole('button', { name: 'Terminal' }),
    screen.getByRole('button', { name: 'Agents' }),
  ];
}

function overflowTrigger(): HTMLElement | null {
  return screen.queryByTestId('header-overflow-actions-trigger');
}

async function nextFrame(): Promise<void> {
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function readEachFrame<Reading>(read: () => Reading): Promise<Reading[]> {
  await nextFrame();
  const readings: Reading[] = [];
  for (let frame = 0; frame < 5; frame += 1) {
    await nextFrame();
    readings.push(read());
  }
  return readings;
}

function narrowestWidth(holds: (width: number) => boolean): number {
  let fails = 200;
  let passes = 2400;
  expect(holds(fails), 'at the narrowest width tried').toBe(false);
  expect(holds(passes), 'at the widest width tried').toBe(true);
  while (passes - fails > 1) {
    const middle = Math.floor((fails + passes) / 2);
    if (holds(middle)) passes = middle;
    else fails = middle;
  }
  return passes;
}

function windowRegion(element: Element): string {
  return getComputedStyle(element).getPropertyValue('-webkit-app-region');
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  shell.singleFile = false;
  Reflect.deleteProperty(window, 'okDesktop');
  __resetPaneVisibilityStoreForTests();
});

test('a single-file window keeps global actions and the pane buttons, with no search or history', async () => {
  shell.singleFile = true;
  setElectronHost({ platform: 'win32', menu: true });
  publishPanes({ open: true, onScreen: true });
  renderHeader();

  expect(screen.getByRole('banner', { name: 'Application' })).toBeVisible();
  expect(screen.getByTestId('presence-bar')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Resources' })).toBeVisible();
  expect(await screen.findByTestId('app-menubar')).toBeVisible();
  const panes = screen.getByRole('group', { name: 'Panels' });
  expect(
    within(panes)
      .getAllByRole('button')
      .map((button) => button.ariaLabel),
  ).toEqual(['Editor', 'Terminal', 'Agents']);
  expect(screen.queryByRole('button', { name: SEARCH_NAME })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  expect(screen.queryByTestId('navigation-history-controls')).toBeNull();
});

test('on Electron the pane divider, the gaps beside it and the strip above a button move the window', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 720);
  setElectronHost();
  publishPanes();
  renderHeader();
  const regionAt = (x: number, y: number) => {
    let element = document.elementFromPoint(x, y);
    while (element !== null && windowRegion(element) === 'none') element = element.parentElement;
    return element === null ? 'nothing there' : windowRegion(element);
  };
  const header = screen.getByRole('banner').getBoundingClientRect();
  const divider = screen.getByTestId('header-pane-divider').getBoundingClientRect();
  const before = screen.getByRole('button', { name: 'Resources' }).getBoundingClientRect();
  const after = screen.getByRole('button', { name: 'Terminal' }).getBoundingClientRect();
  const middle = (header.top + header.bottom) / 2;

  expect(before.right).toBeLessThan(divider.left);
  expect(divider.right).toBeLessThan(after.left);
  expect(before.top).toBeGreaterThan(header.top + 1);
  expect({
    onButton: regionAt((before.left + before.right) / 2, middle),
    beforeDivider: regionAt((before.right + divider.left) / 2, middle),
    onDivider: regionAt((divider.left + divider.right) / 2, middle),
    afterDivider: regionAt((divider.right + after.left) / 2, middle),
    aboveButton: regionAt((before.left + before.right) / 2, header.top + 1),
  }).toEqual({
    onButton: 'no-drag',
    beforeDivider: 'drag',
    onDivider: 'drag',
    afterDivider: 'drag',
    aboveButton: 'drag',
  });
});

test('on Electron the pane buttons are buttons the header lets through, and the divider beside them is not', () => {
  setElectronHost();
  publishPanes();
  renderHeader();

  const header = screen.getByRole('banner');
  expect(header.dataset.electronDrag).toBe('');
  for (const name of ['Terminal', 'Agents']) {
    const button = screen.getByRole('button', { name });
    expect(header.contains(button)).toBe(true);
    expect(button.tagName, `${name} must be a <button> for the header's no-drag rule`).toBe(
      'BUTTON',
    );
  }
  const divider = screen.getByTestId('header-pane-divider');
  expect(header.contains(divider)).toBe(true);
  expect(divider.closest('button, a')).toBeNull();
});

test('in light and dark the search bar shows keyboard focus and its label can be read', async () => {
  renderHeader();
  onTestFinished(() => document.documentElement.classList.remove('dark'));
  const search = screen.getByRole('button', { name: SEARCH_NAME });
  const edgeContrast = () => {
    const edge = rgba(getComputedStyle(search).borderTopColor);
    return edge[3] === 0
      ? 0
      : fillContrast(edge, textMeasurement(screen.getByRole('banner')).background);
  };
  for (const theme of ['light', 'dark']) {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    search.blur();
    await settleAnimations();
    const label = within(search).getByText(SEARCH_NAME);
    expect(textMeasurement(label).ratio, `${theme} label`).toBeGreaterThanOrEqual(4.5);
    expect(edgeContrast(), `${theme} at rest`).toBe(0);
    await userEvent.keyboard('{Shift}');
    search.focus();
    expect(search.matches(':focus-visible')).toBe(true);
    await settleAnimations();
    expect(edgeContrast(), `${theme} focus`).toBeGreaterThanOrEqual(3);
  }
});

describe('a web host', () => {
  test('puts search in the centre and shows no navigation history', () => {
    renderHeader();

    const search = screen.getByRole('button', { name: SEARCH_NAME });
    expect(group('center').contains(search)).toBe(true);
    expect(group('leading').contains(search)).toBe(false);
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Forward' })).toBeNull();
  });

  test('search shows its shortcut and opens the command palette', async () => {
    const onOpenSearch = vi.fn();
    renderHeader(onOpenSearch);

    const search = screen.getByRole('button', { name: SEARCH_NAME });
    expect(search.querySelector('kbd')).toBeVisible();
    await userEvent.click(search);
    expect(onOpenSearch).toHaveBeenCalledOnce();
  });

  test('the centre holds the search bar alone', () => {
    renderHeader();

    const centre = group('center');
    expect(
      within(centre)
        .getAllByRole('button')
        .map((button) => button.ariaLabel),
    ).toEqual(['Search']);
  });

  test('the trailing group holds presence, settings and resources, then a divider, Terminal and Agents, in that order', () => {
    publishPanes();
    renderHeader();

    const controls = trailingInOrder();
    for (const control of controls) expect(group('trailing').contains(control)).toBe(true);
    for (let index = 1; index < controls.length; index += 1) {
      expect(follows(controls[index - 1], controls[index])).toBe(true);
    }
  });
});

test('when folded, the divider and the pane buttons stay in the header after "More actions" and out of its panel, and keep their place when room returns', async () => {
  publishPanes();
  const { frame } = renderHeader();

  act(() => {
    frame.style.width = '220px';
  });
  await expect.poll(overflowTrigger).not.toBeNull();
  const trigger = overflowTrigger() as HTMLElement;
  const paneControls = [
    screen.getByTestId('header-pane-divider'),
    screen.getByRole('button', { name: 'Terminal' }),
    screen.getByRole('button', { name: 'Agents' }),
  ];
  for (const control of paneControls) {
    expect(group('trailing').contains(control)).toBe(true);
    expect(follows(trigger, control)).toBe(true);
  }
  await userEvent.click(trigger);
  const panel = await screen.findByRole('dialog', { name: 'More actions' });
  expect(within(panel).getByRole('button', { name: 'Resources' })).toBeTruthy();
  expect(within(panel).getByTestId('presence-bar')).toBeTruthy();
  for (const control of paneControls) expect(panel.contains(control)).toBe(false);
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => screen.queryByRole('dialog', { name: 'More actions' })).toBeNull();

  act(() => {
    frame.style.width = '1280px';
  });
  await expect.poll(overflowTrigger).toBeNull();
  const controls = trailingInOrder();
  for (const control of controls) expect(group('trailing').contains(control)).toBe(true);
  for (let index = 1; index < controls.length; index += 1) {
    expect(follows(controls[index - 1], controls[index])).toBe(true);
  }
});

test('when the actions fold, Agents drops its text and search drops its shortcut, and both return with the room', async () => {
  publishPanes();
  const { frame } = renderHeader();
  const agents = () => screen.getByRole('button', { name: 'Agents' });
  const shortcut = () => screen.getByRole('button', { name: SEARCH_NAME }).querySelector('kbd');
  expect(agents().textContent).toBe('Agents');
  expect(shortcut()).not.toBeNull();

  act(() => {
    frame.style.width = '220px';
  });
  await expect.poll(overflowTrigger).not.toBeNull();
  expect(agents().textContent).toBe('');
  expect(shortcut()).toBeNull();

  act(() => {
    frame.style.width = '1280px';
  });
  await expect.poll(overflowTrigger).toBeNull();
  expect(agents().textContent).toBe('Agents');
  expect(shortcut()).not.toBeNull();
});

test('on a very narrow header search shrinks to its icon only after the actions fold, and the bar comes back with the room', async () => {
  publishPanes();
  const { frame } = renderHeader();
  const searchHasLabel = () =>
    within(screen.getByRole('button', { name: SEARCH_NAME })).queryByText(SEARCH_NAME) !== null;
  expect(searchHasLabel()).toBe(true);

  act(() => {
    frame.style.width = '150px';
  });
  await expect.poll(searchHasLabel).toBe(false);
  expect(overflowTrigger()).not.toBeNull();
  const search = screen.getByRole('button', { name: SEARCH_NAME });
  expect(group('center').contains(search)).toBe(true);
  expect(search.textContent).toBe('');

  act(() => {
    frame.style.width = '1280px';
  });
  await expect.poll(searchHasLabel).toBe(true);
  await expect.poll(overflowTrigger).toBeNull();
});

test.each([
  { setting: 'forced colors', divider: 3, emulate: () => emulateForcedColors('light') },
  {
    setting: 'forced colors on a dark theme',
    divider: 3,
    emulate: () => emulateForcedColors('dark'),
  },
  {
    setting: 'more contrast',
    divider: 0,
    emulate: () =>
      cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-contrast', value: 'more' }],
      }),
  },
])(
  'with $setting the header outlines the shown pane alone, among toggles and in the one-pane switcher',
  async ({ emulate, divider }) => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      document.documentElement.classList.remove('dark');
    });
    renderHeader();
    await emulate();
    const outlineContrast = (name: string) => {
      const button = screen.getByRole('button', { name });
      const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(button);
      if (outlineStyle === 'none' || Number.parseFloat(outlineWidth) < 1) return 0;
      return fillContrast(rgba(outlineColor), textMeasurement(button).background);
    };
    for (const { panes, exclusive, shown, hidden } of [
      {
        panes: { editor: null, agents: PANE_SHOWN, terminal: PANE_HIDDEN },
        exclusive: false,
        shown: 'Agents',
        hidden: 'Terminal',
      },
      {
        panes: { editor: PANE_SHOWN, agents: PANE_HIDDEN, terminal: null },
        exclusive: true,
        shown: 'Editor',
        hidden: 'Agents',
      },
    ]) {
      act(() => paneVisibilityStore.publish(panes, exclusive));
      await settleAnimations();
      const line = screen.getByTestId('header-pane-divider');
      const lineColor = rgba(getComputedStyle(line).backgroundColor);
      const behind = textMeasurement(screen.getByTestId('header-pane-buttons')).background;
      expect(fillContrast(lineColor, behind), 'the line before the panes').toBeGreaterThanOrEqual(
        divider,
      );
      expect(outlineContrast(shown), `${shown} is outlined`).toBeGreaterThanOrEqual(3);
      expect(outlineContrast(hidden), `${hidden} has no outline`).toBe(0);
    }
  },
);

test('on Windows the build label gives way before the actions fold, and no width flickers between the two or runs under the window buttons', async () => {
  const WINDOW_BUTTONS = 138;
  setElectronHost({ platform: 'win32', instanceLabel: 'wt-header' });
  publishPanes();
  const read = () => {
    const label = group('leading').querySelector('[data-instance-badge-label]');
    const header = screen.getByRole('banner');
    return {
      label: label !== null && label.getBoundingClientRect().width > 1,
      folded: overflowTrigger() !== null,
      underWindowButtons:
        screen.getByRole('button', { name: 'Agents' }).getBoundingClientRect().right >
        header.getBoundingClientRect().left + header.offsetWidth - WINDOW_BUTTONS,
    };
  };
  const firstPaintAt = (width: number) => {
    const { frame, view } = renderHeader(undefined, { width, reserve: { right: WINDOW_BUTTONS } });
    const reading = read();
    view.unmount();
    frame.remove();
    return reading;
  };
  firstPaintAt(1280);
  await document.fonts.ready;
  const labelled = narrowestWidth((width) => firstPaintAt(width).label);
  const inline = narrowestWidth((width) => !firstPaintAt(width).folded);
  expect(inline, 'the actions stay out at widths where only the label gave way').toBeLessThan(
    labelled,
  );

  const roomy = { label: true, folded: false, underWindowButtons: false };
  const iconOnly = { label: false, folded: false, underWindowButtons: false };
  const folded = { label: false, folded: true, underWindowButtons: false };
  expect([labelled, labelled - 1, inline, inline - 1].map(firstPaintAt)).toEqual([
    roomy,
    iconOnly,
    iconOnly,
    folded,
  ]);

  const { frame } = renderHeader(undefined, { width: 1280, reserve: { right: WINDOW_BUTTONS } });
  for (const [width, expected] of [
    [labelled, roomy],
    [labelled - 1, iconOnly],
    [inline, iconOnly],
    [inline - 1, folded],
    [inline - 60, folded],
    [inline, iconOnly],
    [1280, roomy],
  ] as const) {
    act(() => {
      frame.style.width = `${width}px`;
    });
    expect(await readEachFrame(read), `each frame at ${width}px`).toEqual(
      Array.from({ length: 5 }, () => expected),
    );
  }
});

test('a pane button that leaves gives its room back to the actions, and one that arrives takes it, without another resize', async () => {
  publishPanes();
  renderHeader();
  await document.fonts.ready;
  cleanup();
  const foldedAt = (width: number) => {
    const { frame, view } = renderHeader(undefined, { width });
    const reading = overflowTrigger() !== null;
    view.unmount();
    frame.remove();
    return reading;
  };
  const width = narrowestWidth((candidate) => !foldedAt(candidate)) - 1;
  renderHeader(undefined, { width });
  const folded = () => overflowTrigger() !== null;
  const always = (reading: boolean) => Array.from({ length: 5 }, () => reading);
  expect(await readEachFrame(folded)).toEqual(always(true));

  publishPanes(null, { terminal: false });

  expect(await readEachFrame(folded)).toEqual(always(false));

  publishPanes();

  expect(await readEachFrame(folded)).toEqual(always(true));
});

test("a lone-file window moves by its header, whose controls stay clickable and clear of the window's own buttons", () => {
  shell.singleFile = true;
  setElectronHost({ platform: 'win32', instanceLabel: 'wt-header' });
  publishPanes({ open: true, onScreen: true });
  renderHeader(undefined, { reserve: { left: 80, right: 138 } });

  const header = screen.getByRole('banner', { name: 'Application' });
  const badge = screen.getByTestId('instance-badge');
  const controls = [badge, ...header.querySelectorAll('button, a')];
  expect(windowRegion(header)).toBe('drag');
  expect(controls.length).toBeGreaterThan(3);
  expect(controls.map(windowRegion)).toEqual(controls.map(() => 'no-drag'));
  const bar = header.getBoundingClientRect();
  const boxes = controls.map((control) => control.getBoundingClientRect());
  expect(Math.min(...boxes.map((box) => box.left))).toBeGreaterThanOrEqual(bar.left + 80);
  expect(Math.max(...boxes.map((box) => box.right))).toBeLessThanOrEqual(bar.right - 138);
});
