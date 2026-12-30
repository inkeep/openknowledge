import { fireEvent } from '@testing-library/react';
import { type ComponentProps, useEffect, useRef, useState } from 'react';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, type Locator, page, userEvent } from 'vitest/browser';
import { ContextMenuItem } from '@/components/ui/base-context-menu';
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  rgba,
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { ChatWidthMenu } from './acp/ChatWidthMenu';
import { type TerminalTabDescriptor, TerminalTabStrip } from './TerminalTabStrip';
import { TooltipProvider } from './ui/base-tooltip';

withAppStylesheet();

const SESSIONS = [
  { id: 's1', label: 'Terminal 1' },
  { id: 's2', label: 'Terminal 2' },
  { id: 's3', label: 'Terminal 3' },
];

type StripProps = ComponentProps<typeof TerminalTabStrip>;

function openStrip({ width, ...props }: Partial<StripProps> & { readonly width?: number } = {}) {
  const calls = {
    onSelect: vi.fn<StripProps['onSelect']>(),
    onTabActivate: vi.fn<NonNullable<StripProps['onTabActivate']>>(),
    onClose: vi.fn<StripProps['onClose']>(),
    onRename: vi.fn<NonNullable<StripProps['onRename']>>(),
    onPlacementChange: vi.fn<NonNullable<StripProps['onPlacementChange']>>(),
  };
  const strip = (next: Partial<StripProps>) => (
    <TooltipProvider>
      <button type="button" aria-label="Before" />
      <div style={{ width }}>
        <TerminalTabStrip
          sessions={SESSIONS}
          activeSessionId="s1"
          sessionKind="terminal"
          edge="bottom"
          {...calls}
          {...props}
          {...next}
        />
      </div>
    </TooltipProvider>
  );
  const view = renderWithI18n(strip({}));
  return { ...calls, update: (next: Partial<StripProps>) => view.rerender(strip(next)) };
}

const tab = (name: string | RegExp) => page.getByRole('tab', { name });
const tablist = page.getByRole('tablist');

function boxOf(element: Element) {
  return element.getBoundingClientRect();
}

function centerOf(element: Element) {
  const { left, top, width, height } = boxOf(element);
  return { x: left + width / 2, y: top + height / 2 };
}

describe('the tabs', () => {
  test.for([
    { sessionKind: 'terminal', edge: 'bottom', name: 'Terminal sessions' },
    { sessionKind: 'terminal', edge: 'right', name: 'Terminal sessions' },
    { sessionKind: 'agent', edge: undefined, name: 'Agent chats' },
  ] as const)(
    'of a strip of $sessionKind sessions ($edge) are a list named "$name", with the shown one selected and the close buttons beside the list',
    async ({ name, ...props }) => {
      openStrip({ ...props, activeSessionId: 's2' });
      await expect.element(tablist).toHaveAccessibleName(name);
      expect(
        tablist
          .getByRole('tab')
          .elements()
          .map((element) => [element.textContent, element.getAttribute('aria-selected')]),
      ).toEqual([
        ['Terminal 1', 'false'],
        ['Terminal 2', 'true'],
        ['Terminal 3', 'false'],
      ]);
      expect(tablist.getByRole('button').elements()).toEqual([]);
      expect(page.getByRole('button', { name: /^Close Terminal/ }).elements()).toHaveLength(3);
    },
  );

  test('report a click as opening a session and an arrow key only as selecting it, and wait to be told which is shown', async () => {
    const { onSelect, onTabActivate } = openStrip();
    await tab('Terminal 2').click();
    expect(onSelect).toHaveBeenLastCalledWith('s2');
    expect(onTabActivate.mock.calls).toEqual([['s2']]);
    await expect.element(tab('Terminal 1')).toHaveAttribute('aria-selected', 'true');

    await userEvent.keyboard('{ArrowRight}');
    await expect.element(tab('Terminal 3')).toHaveFocus();
    expect(onSelect).toHaveBeenLastCalledWith('s3');
    expect(onTabActivate).toHaveBeenCalledOnce();
  });

  test('scroll to the selected one when they do not fit', async () => {
    openStrip({ activeSessionId: 's3', width: 305 });
    const scroller = tablist.element().parentElement;
    assert(scroller !== null);
    await expect.poll(() => scroller.scrollLeft).toBeGreaterThan(0);
    const selected = boxOf(tab('Terminal 3').element());
    expect(selected.left).toBeGreaterThanOrEqual(boxOf(scroller).left - 1);
    expect(selected.right).toBeLessThanOrEqual(boxOf(scroller).right + 1);
  });

  test('leave the new session button clear of the window buttons when tabs overflow', () => {
    openStrip({
      width: 720,
      draggable: true,
      onPlacementChange: undefined,
      sessions: Array.from({ length: 6 }, (_, i) => ({
        id: `s${i + 1}`,
        label: `Terminal ${i + 1}`,
      })),
      newButton: <button type="button">New session</button>,
    });
    const row = document.querySelector('[data-terminal-tab-row]');
    assert.instanceOf(row, HTMLElement);
    const reserve = 138;
    row.style.setProperty('--ok-titlebar-reserve-right', `${reserve}px`);
    const button = page.getByRole('button', { name: 'New session' }).element();
    expect(boxOf(button).right).toBeLessThanOrEqual(boxOf(row).right - reserve);
  });

  test('close one at a time, by the button of that tab', async () => {
    const { onClose, onSelect } = openStrip();
    await page.getByRole('button', { name: 'Close Terminal 2' }).click();
    expect(onClose.mock.calls).toEqual([['s2']]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test('dragged to a new place report the new order', async () => {
    const onReorder = vi.fn<NonNullable<StripProps['onReorder']>>();
    const onDragActiveChange = vi.fn<NonNullable<StripProps['onDragActiveChange']>>();
    openStrip({ onReorder, onDragActiveChange });
    const start = centerOf(tab('Terminal 1').element());
    const destination = tab('Terminal 3').element();
    const end = centerOf(destination);
    onTestFinished(async () => {
      await userEvent.pointer({ keys: '[/MouseLeft]' });
    });
    await userEvent.pointer([
      { keys: '[MouseLeft>]', coords: start },
      { coords: { x: start.x + 16, y: start.y } },
    ]);
    await expect.poll(() => onDragActiveChange.mock.lastCall).toEqual([true]);
    await userEvent.pointer({ coords: end });
    await expect.poll(() => centerOf(destination).x).toBeLessThan(end.x);
    await userEvent.pointer({ keys: '[/MouseLeft]' });
    expect(onReorder).toHaveBeenCalledExactlyOnceWith(['s2', 's3', 's1']);
  });
});

describe('a tab tooltip', () => {
  const shownTooltips = () =>
    [...document.querySelectorAll('[data-slot="tooltip-content"]')].map(
      (popup) => `${popup.textContent} ${popup.hasAttribute('data-closed') ? 'closed' : 'open'}`,
    );

  test('shows the whole title of a tab', async () => {
    const label = 'claude — refactor the terminal dock reveal affordance across every view kind';
    openStrip({ sessions: [{ id: 's1', label }] });
    await commands.parkPointerOutsideViewport();
    await tab(label).hover();
    await expect.element(page.getByRole('tooltip')).toMatchTextContent(label);
  });

  test('mounts its content once, only while open, describes the tab with the time it opened, and unmounts it on Escape or when focus leaves', async () => {
    const mounts = vi.fn();
    const unmounts = vi.fn();
    function Peek() {
      useEffect(() => {
        mounts();
        return unmounts;
      }, []);
      return <span>Peek body</span>;
    }
    await commands.parkPointerOutsideViewport();
    openStrip({
      sessions: [
        {
          id: 's1',
          label: 'Chat',
          tooltip: <Peek />,
          tooltipDescription: (at) => `Opened at ${at}`,
        },
        { id: 's2', label: 'Other chat' },
      ],
    });
    expect(mounts).not.toHaveBeenCalled();

    const before = Date.now();
    await tab('Chat').hover();
    await expect.element(page.getByRole('tooltip')).toMatchTextContent('Peek body');
    expect(mounts).toHaveBeenCalledOnce();
    await expect.element(tab('Chat')).toHaveAccessibleDescription(/^Opened at \d+$/);
    const describedBy = tab('Chat').element().getAttribute('aria-describedby');
    const description = document.getElementById(describedBy ?? '')?.getAttribute('aria-label');
    expect(Number(description?.replace('Opened at ', ''))).toBeGreaterThanOrEqual(before);

    await userEvent.keyboard('{Escape}');
    await expect.poll(shownTooltips).toEqual([]);
    expect(unmounts).toHaveBeenCalledOnce();

    await commands.parkPointerOutsideViewport();
    page.getByRole('button', { name: 'Before' }).element().focus();
    await userEvent.tab();
    await expect.element(tab('Chat')).toHaveFocus();
    await expect.element(page.getByRole('tooltip')).toBeInTheDocument();
    await userEvent.tab();
    await expect.poll(shownTooltips).toEqual([]);
    expect(unmounts).toHaveBeenCalledTimes(2);
  });

  test('gives way to that of the next tab', async () => {
    openStrip({
      sessions: [
        { id: 's1', label: 'First chat', tooltip: <span>First peek</span> },
        { id: 's2', label: 'Second chat', tooltip: <span>Second peek</span> },
      ],
    });
    await commands.parkPointerOutsideViewport();
    await tab('First chat').hover();
    await expect.poll(shownTooltips).toEqual(['First peek open']);
    page.getByRole('button', { name: 'Before' }).element().focus();
    await userEvent.tab();
    await expect.element(tab('First chat')).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(tab('Second chat')).toHaveFocus();
    await expect.poll(shownTooltips).toEqual(['Second peek open']);
  });
});

describe('renaming a tab', () => {
  const field = (label: string) => page.getByRole('textbox', { name: `Rename ${label}` });

  test('by double click opens it once and offers its name in a focused field, whose trimmed text Enter keeps', async () => {
    const { onRename, onTabActivate } = openStrip();
    await tab('Terminal 2').dblClick();
    await expect.element(field('Terminal 2')).toHaveFocus();
    await expect.element(field('Terminal 2')).toHaveValue('Terminal 2');
    expect(onTabActivate.mock.calls).toEqual([['s2']]);
    expect(tablist.getByRole('textbox').elements()).toEqual([]);

    await field('Terminal 2').fill('  build  ');
    await userEvent.keyboard('{Enter}');
    expect(onRename.mock.calls).toEqual([['s2', 'build']]);
    await expect.element(field('Terminal 2')).not.toBeInTheDocument();
    await expect.element(tab('Terminal 2')).toHaveFocus();
  });

  test.for([
    { ends: 'Enter on a blank name', text: '   ', leave: '{Enter}', renames: [['s1', '']] },
    { ends: 'leaving the field', text: 'logs', leave: '{Tab}', renames: [['s1', 'logs']] },
    { ends: 'Escape', text: 'discard me', leave: '{Escape}', renames: [] },
  ])('by F2 ends on $ends with $renames', async ({ text, leave, renames }) => {
    const { onRename } = openStrip();
    tab('Terminal 1').element().focus();
    await userEvent.keyboard('{F2}');
    await field('Terminal 1').fill(text);
    await userEvent.keyboard(leave);
    await expect.element(field('Terminal 1')).not.toBeInTheDocument();
    expect(onRename.mock.calls).toEqual(renames);
  });

  test('ends when the tab is gone, and the strip has its menu again', async () => {
    const { update, onRename } = openStrip();
    await tab('Terminal 3').dblClick();
    await expect.element(field('Terminal 3')).toHaveFocus();
    update({ sessions: SESSIONS.slice(0, 2) });
    await expect.element(field('Terminal 3')).not.toBeInTheDocument();
    expect(onRename).not.toHaveBeenCalled();
    await tab('Terminal 1').click({ button: 'right' });
    await expect.element(page.getByRole('menuitem', { name: 'Move to right panel' })).toBeVisible();
  });

  test('leaves the menu of the field to its text, and the strip has its own again afterwards', async () => {
    const { onRename } = openStrip();
    await tab('Terminal 2').dblClick();
    await expect.element(field('Terminal 2')).toHaveFocus();
    const input = field('Terminal 2').element();
    for (const event of [
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }),
    ])
      expect(input.dispatchEvent(event)).toBe(true);
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(field('Terminal 2')).toHaveFocus();
    expect(onRename).not.toHaveBeenCalled();

    await userEvent.keyboard('{Escape}');
    await tab('Terminal 1').click({ button: 'right' });
    await expect.element(page.getByRole('menuitem', { name: 'Move to right panel' })).toBeVisible();
  });
});

describe('the place of the terminal', () => {
  test.for([
    { edge: 'bottom', target: 'right' },
    { edge: 'right', target: 'bottom' },
  ] as const)('$edge changes to $target from the strip', async ({ edge, target }) => {
    const { onPlacementChange } = openStrip({ edge });
    await page.getByRole('button', { name: `Move Terminal to ${target}` }).click();
    expect(onPlacementChange.mock.calls).toEqual([[target]]);
  });

  test.for([
    { key: '{Shift>}{F10}{/Shift}', leave: '{Enter}', moves: [['right']] },
    { key: '{ContextMenu}', leave: '{Escape}', moves: [] },
  ])(
    'is in the menu $key opens, and $leave gives the tab its focus back',
    async ({ key, leave, moves }) => {
      const { onPlacementChange } = openStrip();
      tab('Terminal 2').element().focus();
      await userEvent.keyboard(key);
      await expect
        .element(page.getByRole('menuitem', { name: 'Move to right panel' }))
        .toHaveFocus();
      await userEvent.keyboard(leave);
      await expect.element(tab('Terminal 2')).toHaveFocus();
      expect(onPlacementChange.mock.calls).toEqual(moves);
    },
  );

  test('is not offered on the agents strip', async () => {
    openStrip({ sessionKind: 'agent', edge: undefined });
    await tab('Terminal 1').click({ button: 'right' });
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    expect(page.getByRole('button', { name: /Move Terminal/ }).elements()).toEqual([]);
  });
});

test('a menu action that moves the control its menu was opened from leaves the focus on that control in its new place', async () => {
  function MovingControl() {
    const [atStart, setAtStart] = useState(false);
    const controlRef = useRef<HTMLButtonElement>(null);
    const control = <button ref={controlRef} type="button" aria-label="Moving control" />;
    return (
      <TooltipProvider>
        <TerminalTabStrip
          sessions={SESSIONS}
          activeSessionId="s1"
          onSelect={() => {}}
          onClose={() => {}}
          sessionKind="agent"
          leadingControls={atStart ? control : null}
          trailingControls={atStart ? null : control}
          rowMenu={
            <ContextMenuItem aria-label="Move" onClick={() => setAtStart((current) => !current)} />
          }
          rowMenuFocusFallback={controlRef}
        />
      </TooltipProvider>
    );
  }
  renderWithI18n(<MovingControl />);
  const control = page.getByRole('button', { name: 'Moving control' });
  const before = control.element();
  before.focus();
  await userEvent.keyboard('{Shift>}{F10}{/Shift}');
  await expect.element(page.getByRole('menuitem', { name: 'Move' })).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(control).toHaveFocus();
  expect(control.element()).not.toBe(before);
});

describe('inside a menu opened from the row, asking for a context menu leaves the row menu closed', () => {
  const rowMenu = page.getByRole('menuitem', { name: 'Move chat history' });
  const widthButton = page.getByRole('button', { name: 'Chat width' });

  async function openWidthMenuFromRow() {
    openStrip({
      sessionKind: 'agent',
      edge: undefined,
      trailingControls: <ChatWidthMenu />,
      rowMenu: <ContextMenuItem>Move chat history</ContextMenuItem>,
    });
    widthButton.element().focus();
    await userEvent.keyboard('{Enter}');
    const wide = page.getByRole('menuitemradio', { name: 'Wide' });
    await wide.hover();
    await expect.element(wide).toHaveFocus();
    return wide;
  }

  test.for([
    { by: 'a right-click', ask: (item: Locator) => item.click({ button: 'right' }) },
    { by: 'Shift+F10', ask: () => userEvent.keyboard('{Shift>}{F10}{/Shift}') },
    { by: 'the context-menu key', ask: () => userEvent.keyboard('{ContextMenu}') },
  ])('by $by', async ({ ask }) => {
    const wide = await openWidthMenuFromRow();
    await ask(wide);
    expect(rowMenu.elements()).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await expect.element(widthButton).toHaveFocus();
    expect(page.getByRole('menu').elements()).toEqual([]);

    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    await expect.element(rowMenu).toBeVisible();
  });

  test('by a long press', async () => {
    const wide = await openWidthMenuFromRow();
    const longPress = async (target: Element) => {
      const touch = new Touch({ identifier: 1, target, clientX: 5, clientY: 5 });
      fireEvent.touchStart(target, { touches: [touch] });
      await advanceTime(1_000);
    };
    useControlledTime();

    await longPress(wide.element());
    expect(rowMenu.elements()).toEqual([]);

    await longPress(page.getByRole('tab', { name: 'Terminal 1', includeHidden: true }).element());
    expect(rowMenu.elements()).toHaveLength(1);
  });
});

test.for([
  { where: 'the terminal window', draggable: true, desktop: true, region: 'drag' },
  { where: 'a dock on desktop', draggable: false, desktop: true, region: 'drag' },
  { where: 'a dock in the browser', draggable: false, desktop: false, region: 'none' },
])(
  'in $where the empty part of the strip has the $region region, and no control does',
  async ({ draggable, desktop, region }) => {
    if (desktop) vi.stubGlobal('okDesktop', { config: { mode: 'editor' } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    openStrip({
      draggable,
      newButton: <button type="button" aria-label="New session" />,
      trailingControls: <button type="button" aria-label="Past chats" />,
    });
    const row = document.querySelector('[data-terminal-tab-row]');
    assert.instanceOf(row, HTMLElement);
    const regionOf = (element: Element) =>
      getComputedStyle(element).getPropertyValue('-webkit-app-region');
    expect(regionOf(row)).toBe(region);
    expect(row.hasAttribute('data-electron-drag')).toBe(region === 'drag');
    if (region === 'none') return;
    for (const control of row.querySelectorAll('button, [role="tab"]')) {
      let holder: Element | null = control;
      while (holder !== null && regionOf(holder) === 'none') holder = holder.parentElement;
      assert(holder !== null);
      expect(regionOf(holder), control.getAttribute('aria-label') ?? '').toBe('no-drag');
    }
  },
);

describe("a chat tab's brain", () => {
  const partOf = (chat: string | RegExp, part: 'title' | 'brain') => {
    const element = tab(chat).element().querySelector(`[data-tab-${part}]`);
    assert.instanceOf(element, HTMLElement);
    return element;
  };

  function openChats(sessions: readonly TerminalTabDescriptor[]) {
    openStrip({ sessions, sessionKind: 'agent', edge: undefined });
  }

  test('stays readable on the line of a long title, and names its workspace to a screen reader only', async () => {
    const title = 'what is the color of the sky over the harbour at dusk';
    openChats([
      { id: 's1', label: title, brain: { name: 'Docs', fullName: 'Acme · Docs' } },
      { id: 's2', label: 'Plain chat' },
    ]);
    const chat = tab(/^what is the color/);
    await expect
      .element(chat)
      .toHaveAccessibleName(
        /^what is the color of the sky over the harbour at dusk ?, Acme · Docs$/,
      );
    const [label, brain] = [partOf(/^what is/, 'title'), partOf(/^what is/, 'brain')];
    expect(brain.parentElement?.textContent).toBe('·Docs');
    expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    expect(brain.scrollWidth).toBe(brain.clientWidth);
    expect(boxOf(brain).left).toBeGreaterThan(boxOf(label).right);
    expect(boxOf(brain).right).toBeLessThanOrEqual(boxOf(chat.element()).right);
    expect(centerOf(brain).y).toBe(centerOf(label).y);
    expect(boxOf(chat.element()).height).toBe(boxOf(tab('Plain chat').element()).height);
  });

  test.for(THEME_CASES.filter((theme) => theme.id === 'default'))(
    'reads at 4.5:1 or better in the $id $kind theme, on the selected tab and on another',
    async (theme) => {
      applyTheme(theme);
      openChats([
        { id: 's1', label: 'Selected chat', brain: { name: 'Notes', fullName: 'Notes' } },
        { id: 's2', label: 'Other chat', brain: { name: 'Plans', fullName: 'Plans' } },
      ]);
      await commands.parkPointerOutsideViewport();
      await settleAnimations();
      expect(textMeasurement(partOf(/^Selected chat/, 'brain')).ratio).toBeGreaterThanOrEqual(4.5);
      expect(textMeasurement(partOf(/^Other chat/, 'brain')).ratio).toBeGreaterThanOrEqual(4.5);
    },
  );

  test('stays visible with the close button on highlighted tabs of a theme whose quiet text fades there', async () => {
    applyTheme({ id: 'solarized', kind: 'dark' });
    await commands.parkPointerOutsideViewport();
    openStrip({
      sessions: [
        { id: 's1', label: 'Selected chat', brain: { name: 'Notes', fullName: 'Notes' } },
        { id: 's2', label: 'Split chat', brain: { name: 'Plans', fullName: 'Plans' } },
        { id: 's3', label: 'Other chat', brain: { name: 'Docs', fullName: 'Docs' } },
      ],
      splitPartnerId: 's2',
      sessionKind: 'agent',
      edge: undefined,
    });
    await settleAnimations();
    const brainOn = (chat: RegExp) => textMeasurement(partOf(chat, 'brain'));
    const resting = brainOn(/^Other chat/).background;
    expect(brainOn(/^Split chat/).ratio).toBeGreaterThanOrEqual(3);

    for (const chat of [/^Selected chat/, /^Split chat/, /^Other chat/]) {
      const close = page.getByRole('button', { name: new RegExp(`Close ${chat.source.slice(1)}`) });
      await tab(chat).hover();
      await settleAnimations();
      expect(brainOn(chat).background).not.toEqual(resting);
      expect(brainOn(chat).ratio).toBeGreaterThanOrEqual(3);
      for (const pointedAt of [tab(chat), close]) {
        await pointedAt.hover();
        await settleAnimations();
        const mark = getComputedStyle(close.element());
        expect(mark.opacity).toBe('1');
        expect(
          fillContrast(rgba(mark.color), textMeasurement(tab(chat).element()).background),
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
