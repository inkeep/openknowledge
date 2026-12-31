import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { expect, onTestFinished, type TestContext, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { paneButton } from '@/components/pane-window.test-helper';
import { retryAgentHost } from '@/lib/acp/agent-host';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { appliedWindowView } from '@/lib/applied-window-report';
import { readShownDockArrangement } from '@/lib/dock-arrangement-store';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import { deepActiveElement } from '@/lib/focus-return';
import { isFollowingAgent } from '@/presence/follow-target-store';
import { playAnimationsAtTheirOwnSpeed } from '../../../tests/foundation/animation-speed';
import { recordEveryFrame } from '../../../tests/foundation/frame-recorder.test-helper';
import { sidebarBrainRow, sidebarBrainRowLocator } from '../shell-brain-tree.test-helper';
import { openWorkspaceSidebar } from '../shell-rail.test-helper';
import {
  agentSays,
  chatComposer,
  chatOf,
  chatPanel,
  chatTab,
  EVERY_PLACE,
  forgetAgentsBetweenTests,
  holdRestoreDeadlines,
  promptsTo,
  threadOf,
} from './held-chats.test-helper';
import { openTwoBrainsAndHome, type TwoBrainsAndHome } from './two-brains-and-home.test-helper';

forgetAgentsBetweenTests();

const LAST_TURN = 11;

const LONG_CHAT = chatOf(
  'p',
  'ready',
  Array.from({ length: LAST_TURN + 1 }, (_, turn) => [
    { kind: 'user_message' as const, content: `p question ${turn}`, ts: 10 + turn * 2 },
    agentSays(`p answer ${turn}: ${'a long line of agent text '.repeat(18)}`, 11 + turn * 2),
  ]).flat(),
);

function transcriptScroller(panel: HTMLElement): HTMLElement {
  const scrollers = Array.from(panel.querySelectorAll<HTMLElement>('*')).filter((element) => {
    const { overflowY } = getComputedStyle(element);
    return (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      element.scrollHeight > element.clientHeight + 100
    );
  });
  const scroller = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
  if (scroller === undefined) throw new Error('The chat has no scrolling transcript');
  return scroller;
}

function agentPanelOnScreen(): boolean {
  return Array.from(document.querySelectorAll('[data-testid="agent-panel-layout"]')).some(
    (layout) =>
      layout.checkVisibility({ visibilityProperty: true }) &&
      layout.getBoundingClientRect().width > 0,
  );
}

test("the open agent panel keeps brain P's chat mounted, scrolled, with its unsent text, focus and caret, through Q and Home and back", async () => {
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: LONG_CHAT });
  await paneButton('Agents').click();
  await expect
    .element(chatPanel('p').getByText(`p answer ${LAST_TURN}`, { exact: false }))
    .toBeVisible();
  const panel = chatPanel('p').element() as HTMLElement;
  const host = panel.closest('[data-session-tabs-host]');
  const composer = chatPanel('p').getByRole('textbox', { name: /^Message Claude/ });
  await composer.click();
  await userEvent.keyboard('unsent reply');
  await userEvent.keyboard('{ArrowLeft>6/}');
  await expect.element(composer).toHaveTextContent('unsent reply');
  const composerElement = composer.element();
  const scroller = transcriptScroller(panel);
  await expect.poll(() => scroller.hasAttribute('data-autoscrolling')).toBe(false);
  const end = scroller.scrollTop;
  let restedAboveEnd = false;
  scroller.addEventListener('scrollend', () => {
    restedAboveEnd = scroller.scrollTop < end;
  });
  await userEvent.wheel(scroller, { delta: { y: -Math.round(scroller.scrollHeight / 2) } });
  await expect.poll(() => restedAboveEnd).toBe(true);
  const topAnswer = () => {
    const view = scroller.getBoundingClientRect();
    return chatPanel('p')
      .getByText(/^p answer \d+/)
      .elements()
      .find((answer) => answer.getBoundingClientRect().top > view.top)
      ?.textContent?.split(':')[0];
  };
  const reading = topAnswer();
  expect(reading).toMatch(/^p answer \d+$/);
  expect(composerElement.contains(document.activeElement)).toBe(true);

  const frames = recordEveryFrame(agentPanelOnScreen);
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await window.goTo('p');
  await expect.element(chatTab('p')).toBeVisible();
  const visibleEveryFrame = frames.stop();

  expect(chatPanel('p').element()).toBe(panel);
  expect(panel.closest('[data-session-tabs-host]')).toBe(host);
  expect(composer.element()).toBe(composerElement);
  await expect.poll(topAnswer).toBe(reading);
  await expect.element(composer).toHaveTextContent('unsent reply');
  await expect.poll(() => composerElement.contains(document.activeElement)).toBe(true);
  await userEvent.keyboard('X');
  await expect.element(composer).toHaveTextContent('unsentX reply');
  expect(visibleEveryFrame.filter((visible) => !visible)).toEqual([]);
});

test('going back to a cloud brain returns to the unsent message and its caret', async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE, { pInCloud: true });
  await paneButton('Agents').click();
  const composer = chatComposer('p');
  await expect.element(composer).toBeVisible();
  (composer.element() as HTMLElement).focus();
  await userEvent.keyboard('unsent reply{ArrowLeft>6/}');
  await expect.element(composer).toHaveTextContent('unsent reply');
  const caret = () => document.getSelection()?.focusOffset;
  const left = caret();

  await window.goTo('q');
  const caretWithTheKeyboard = Promise.withResolvers<number | undefined>();
  const noteCaret = ({ target }: FocusEvent) => {
    if (target === composer.query()) queueMicrotask(() => caretWithTheKeyboard.resolve(caret()));
  };
  document.addEventListener('focusin', noteCaret);
  onTestFinished(() => document.removeEventListener('focusin', noteCaret));
  await window.goTo('p');

  expect(await caretWithTheKeyboard.promise).toBe(left);
  await userEvent.keyboard('X');
  await expect.element(composer).toHaveTextContent('unsentX reply');
});

test.each([
  ['nothing remembered', undefined],
  ['a remembered width', { edge: 'end', lengthPx: 640 }],
] as const)(
  'a chat kept open because the window widened under a message leaves the saved layout alone until one opens it, with %s',
  async (_remembered, agentsPlacement) => {
    const window = await openTwoBrainsAndHome(EVERY_PLACE, { agentsPlacement });
    await expect.poll(window.reportedPlacement).toEqual(agentsPlacement);
    const saved = () => ({
      placement: window.reportedPlacement(),
      layout: readShownDockArrangement(),
    });
    const before = saved();
    await page.viewport(700, 900);
    await paneButton('Agents').click();
    const composer = chatComposer('p');
    await expect.element(composer).toHaveFocus();
    await expect.element(paneButton('Editor')).toBeVisible();
    await page.viewport(1600, 900);
    await expect.element(paneButton('Editor')).not.toBeInTheDocument();
    await userEvent.keyboard('unsent reply');
    await expect.element(composer).toHaveTextContent('unsent reply');
    expect(saved()).toEqual(before);

    await paneButton('Agents').click();
    await expect.element(composer).not.toBeInTheDocument();
    expect(saved()).toEqual(before);
    await paneButton('Agents').click();
    await expect.poll(saved).not.toEqual(before);
  },
);

test('Agents keeps its remembered width beside a terminal kept open because the window widened under a command', async () => {
  await openTwoBrainsAndHome(EVERY_PLACE, {
    agentsPlacement: { edge: 'end', lengthPx: 480 },
    terminalsOpenIn: [],
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.poll(() => agentsPaneBox().width).toBeCloseTo(480, 0);

  await page.viewport(700, 900);
  await paneButton('Terminal').click();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus();
  await page.viewport(1400, 900);
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await expect.poll(() => agentsPaneBox().width).toBeCloseTo(480, 0);
});

test('the parked agent panel stays inside the window when the window narrows while brain Q is still opening', async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const releaseQ = window.holdOpen('q');
  const parked = () => {
    const card = document.querySelector<HTMLElement>('[data-window-agent-panel-parking]');
    if (card === null || !card.checkVisibility({ visibilityProperty: true })) return null;
    const { left, right, width } = card.getBoundingClientRect();
    return { left: Math.round(left), right: Math.round(right), width: Math.round(width) };
  };

  await window.navigate('q');
  await expect
    .poll(
      () =>
        document.querySelector('[data-slot="project-skeleton"]') !== null &&
        parked()?.left !== undefined,
      { message: 'brain Q is opening with the agent panel parked' },
    )
    .toBe(true);
  const wide = parked();
  expect(wide?.right).toBeGreaterThan(900);
  await page.viewport(900, 900);
  await expect.poll(() => globalThis.innerWidth).toBe(900);
  const narrow = parked();
  releaseQ();
  await window.arrived('q');

  expect(narrow).not.toBeNull();
  expect(narrow?.left).toBeGreaterThanOrEqual(0);
  expect(narrow?.right).toBeLessThanOrEqual(900);
  expect(narrow?.width).toBe(wide?.width);
});

test('the page skeleton while brain Q opens keeps its width and leaves room for an agent panel parked along the bottom, which stays inside a window that gets shorter', async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE, {
    agentsPlacement: { edge: 'bottom', lengthPx: 260 },
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const releaseQ = window.holdOpen('q');
  onTestFinished(releaseQ);
  const boxOf = (selector: string) => {
    const element = document.querySelector<HTMLElement>(selector);
    if (element === null || !element.checkVisibility({ visibilityProperty: true })) return null;
    return element.getBoundingClientRect();
  };
  const parkedCard = () => boxOf('[data-window-agent-panel-parking]');
  const skeletonCard = () => boxOf('[data-slot="project-skeleton"] > div');

  await window.navigate('q');
  await expect
    .poll(() => skeletonCard() !== null && parkedCard() !== null, {
      message: 'brain Q is opening parked',
    })
    .toBe(true);

  const parked = parkedCard();
  const skeleton = skeletonCard();
  if (parked === null || skeleton === null) throw new Error('The skeleton or the panel is gone');
  expect(parked.width).toBeGreaterThan(parked.height);
  expect(skeleton.width).toBeGreaterThan(parked.width / 2);
  expect(skeleton.bottom).toBeLessThanOrEqual(parked.top);

  await page.viewport(globalThis.innerWidth, 220);
  await expect.poll(() => globalThis.innerHeight).toBe(220);
  const short = parkedCard();
  expect(short).not.toBeNull();
  expect(Math.round(short?.top ?? -1)).toBeGreaterThanOrEqual(0);
  expect(Math.round(short?.bottom ?? 221)).toBeLessThanOrEqual(220);
});

test("going back to brain P with a click on its sidebar row keeps focus on that row, not on P's composer that had focus when the window left, and Ask AI's Send into P's open chat then sends once, in a panel that keeps the side it was moved to and its width", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const onP = await moveAgentsPaneToTheLeft();
  await chatComposer('p').click();
  const composer = chatComposer('p').element();
  expect(composer.contains(document.activeElement)).toBe(true);
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(await settledAgentsPaneBox()).toEqual(onP);

  await openWorkspaceSidebar();
  await userEvent.click(sidebarBrainRowLocator('P'));
  await expect.poll(deepActiveElement).toBe(sidebarBrainRow('P'));
  await window.desktop.shownAt(window.paths.p);
  await expect.element(chatComposer('p')).toBeVisible();
  await expect
    .poll(
      () =>
        composer.closest('[inert]') === null &&
        new URL(getAgentThreadClient().getThreadScope() ?? 'ws://none').searchParams.get('place'),
    )
    .toBe('p');
  expect(chatComposer('p').element()).toBe(composer);
  expect(deepActiveElement()).toBe(sidebarBrainRow('P'));
  await expectAgentsPaneOnTheLeftAsWideAs(onP);

  requestActiveTerminalInput('explain this passage', { target: 'agents', submit: true });
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'explain this passage' }]);
  await expect.poll(() => composer.textContent).toBe('');
  expect(promptsTo(window.servers.p)).toHaveLength(1);
});

test("the open agent panel stays on screen, on the side it was moved to, while main has not yet taken the window's report that it shows Home after brain P, and lets go of P's chat and socket once P's last chat is archived elsewhere", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatComposer('p')).toBeVisible();
  const pPlace = chatPanel('p').element().closest('[data-agent-panel-place]');
  const pClient = getAgentThreadClient();
  const onP = await moveAgentsPaneToTheLeft();
  const releaseHome = window.holdHomeReport();
  const waiting = () =>
    window.desktop.router.state.resolvedLocation?.pathname === window.paths.home &&
    appliedWindowView()?.kind !== 'home';
  const frames = recordEveryFrame(() => ({ waiting: waiting(), onScreen: agentPanelOnScreen() }));

  await window.navigate('home');
  await frames.framesWhere((frame) => frame.waiting, 6);
  releaseHome();
  await window.arrived('home');
  await expect.element(chatTab('home')).toBeVisible();

  expect(frames.stop().filter((frame) => !frame.onScreen)).toEqual([]);
  await expectAgentsPaneOnTheLeftAsWideAs(onP);
  expect(pPlace?.isConnected).toBe(true);
  expect(window.servers.p.openSockets()).toBe(1);

  window.servers.p.push({ op: 'info', info: threadOf('p', { archived: true }) });

  await expect.poll(() => pClient.getOpenTabs()).toEqual([]);
  await expect.poll(() => pPlace?.isConnected).toBe(false);
  await expect.poll(() => window.servers.p.openSockets()).toBe(0);
  await expect.element(chatComposer('home')).toBeVisible();
});

function agentsPaneRects() {
  const unit = document
    .querySelector('[data-window-agent-panel]')
    ?.closest<HTMLElement>('[data-dock-unit="agents"]');
  const workspace = unit?.closest<HTMLElement>('[data-dock-workspace]');
  if (unit == null || workspace == null) throw new Error('No agent pane on screen');
  return { pane: unit.getBoundingClientRect(), dock: workspace.getBoundingClientRect() };
}

function agentsPaneBox() {
  const { pane, dock } = agentsPaneRects();
  return {
    left: Math.round(pane.left),
    width: Math.round(pane.width),
    atDockStart: Math.abs(pane.left - dock.left) <= 1,
  };
}

function animationLabel(animation: Animation, target: Element) {
  const name =
    animation instanceof CSSAnimation
      ? animation.animationName
      : animation instanceof CSSTransition
        ? animation.transitionProperty
        : animation.id;
  const where = target.getAttribute('data-dock-unit') ?? target.className.toString();
  return `${target.tagName.toLowerCase()} ${where}: ${name} at ${Math.round(Number(animation.currentTime))}ms`;
}

function animationsMovingAgentsPane() {
  const unit = document
    .querySelector('[data-window-agent-panel]')
    ?.closest<HTMLElement>('[data-dock-unit="agents"]');
  const workspace = unit?.closest<HTMLElement>('[data-dock-workspace]');
  if (unit == null || workspace == null) throw new Error('No agent pane on screen');
  return document.getAnimations().flatMap((animation) => {
    const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
    if (target == null || animation.playState !== 'running') return [];
    if (animation.timeline !== document.timeline) return [];
    if (animation.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY) return [];
    const movesPane =
      target.contains(unit) || (workspace.contains(target) && !unit.contains(target));
    return movesPane ? [animationLabel(animation, target)] : [];
  });
}

function activeAgentsRow() {
  const pane = document.querySelector(
    '[data-dock-unit="agents"]:not([data-dock-unit-off]):has([data-window-agent-panel])',
  );
  const dock = pane?.closest('[data-dock-workspace]');
  return pane && dock ? { pane, dock } : undefined;
}

function agentsRowGeometry(pane: DOMRectReadOnly, dock: DOMRectReadOnly) {
  return {
    paneWidth: pane.width,
    dockWidth: dock.width,
    paneBottom: pane.bottom,
    dockBottom: dock.bottom,
    fillsDockWidth: Math.abs(pane.width - dock.width) <= 1,
    atDockBottom: Math.abs(pane.bottom - dock.bottom) <= 1,
    height: Math.round(pane.height),
  };
}

function observeAgentsBottomRow({ signal, onTestFailed }: TestContext) {
  playAnimationsAtTheirOwnSpeed();
  let targets: ReturnType<typeof activeAgentsRow>;
  let latest: { pane: Element; dock: Element; time: number } | undefined;
  let firstBadRow: ReturnType<typeof agentsRowGeometry> | undefined;
  let incompleteBatch = false;
  let checking = 'before the first check';
  let moving: string[] = [];
  let delivery = Promise.withResolvers<void>();
  const expected = { fillsDockWidth: true, atDockBottom: true, height: 260 };

  function record(entries: IntersectionObserverEntry[]) {
    const rowTargets = targets;
    if (entries.length === 0 || rowTargets === undefined) return;
    const pane = entries.find((entry) => entry.target === rowTargets.pane);
    const dock = entries.find((entry) => entry.target === rowTargets.dock);
    if (!pane || !dock || pane.time !== dock.time) {
      incompleteBatch = true;
      return;
    }
    const row = agentsRowGeometry(pane.boundingClientRect, dock.boundingClientRect);
    if (!row.fillsDockWidth || !row.atDockBottom || row.height !== expected.height) {
      firstBadRow ??= row;
    }
    latest = { pane: pane.target, dock: dock.target, time: dock.time };
    delivery.resolve();
    delivery = Promise.withResolvers<void>();
  }

  const intersection = new IntersectionObserver(record);
  function observeCurrentRow(refresh: boolean) {
    const row = activeAgentsRow();
    if (!refresh && row?.pane === targets?.pane && row?.dock === targets?.dock) return;
    record(intersection.takeRecords());
    intersection.disconnect();
    targets = row;
    if (row) {
      intersection.observe(row.pane);
      intersection.observe(row.dock);
    }
  }

  const adoption = new MutationObserver(() => observeCurrentRow(false));
  let frame = requestAnimationFrame(function refresh() {
    observeCurrentRow(true);
    frame = requestAnimationFrame(refresh);
  });
  onTestFinished(() => {
    cancelAnimationFrame(frame);
    adoption.disconnect();
    record(intersection.takeRecords());
    intersection.disconnect();
    delivery.resolve();
  });
  adoption.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-dock-unit-off'],
  });
  observeCurrentRow(false);
  signal.addEventListener('abort', () => {
    const row = activeAgentsRow();
    const lastState = {
      firstBadRow,
      incompleteBatch,
      row: row
        ? {
            ...agentsRowGeometry(
              row.pane.getBoundingClientRect(),
              row.dock.getBoundingClientRect(),
            ),
            moving,
          }
        : 'no active row',
    };
    const stalled = new Error(
      `The agent pane row at the test timeout, last checked ${checking}: ${JSON.stringify(lastState)}`,
    );
    onTestFailed(() => {
      throw stalled;
    });
  });

  return async (where: string) => {
    checking = where;
    let motionEndedOn: Element | undefined;
    for (;;) {
      const requestedAt = performance.now();
      do {
        await delivery.promise;
        signal.throwIfAborted();
      } while (latest === undefined || latest.time <= requestedAt);

      const row = activeAgentsRow();
      if (!row || row.pane !== latest.pane || row.dock !== latest.dock) {
        motionEndedOn = undefined;
        continue;
      }
      const gap = row.dock
        .closest('[data-slot="shell-sidebar-wrapper"]')
        ?.querySelector('[data-slot="shell-sidebar-slot"] [data-slot="sidebar-gap"]');
      if (!gap) throw new Error(`No sidebar gap for the agent pane ${where}`);
      const sidebarMotion = gap
        .getAnimations()
        .filter(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.transitionProperty === 'width' &&
            (animation.pending || animation.playState === 'running'),
        )
        .map((animation) => animationLabel(animation, gap));
      moving = [...sidebarMotion, ...animationsMovingAgentsPane()];
      if (moving.length > 0) {
        motionEndedOn = undefined;
        continue;
      }
      if (motionEndedOn !== row.dock) {
        motionEndedOn = row.dock;
        continue;
      }

      record(intersection.takeRecords());
      const final = agentsRowGeometry(
        row.pane.getBoundingClientRect(),
        row.dock.getBoundingClientRect(),
      );
      expect(incompleteBatch, `paired layout observations for the agent pane ${where}`).toBe(false);
      expect(
        firstBadRow,
        `the agent pane fills the bottom row during the switch ${where}. Observed ${JSON.stringify(firstBadRow)}. Settled ${JSON.stringify(final)}`,
      ).toBeUndefined();
      expect(final, `the settled agent pane fills the bottom row ${where}`).toMatchObject(expected);
      const terminal = row.dock.querySelector('[data-dock-unit="terminal"]');
      expect(
        terminal?.checkVisibility({ visibilityProperty: true }),
        `the terminal is closed ${where}`,
      ).toBe(false);
      return;
    }
  };
}

async function settledAgentsPaneBox() {
  await expect.poll(animationsMovingAgentsPane).toEqual([]);
  return agentsPaneBox();
}

type PaneBox = ReturnType<typeof agentsPaneBox>;

async function moveAgentsPaneToTheLeft(): Promise<PaneBox> {
  expect((await settledAgentsPaneBox()).atDockStart).toBe(false);
  requestDockPaneMove({ pane: 'agents', side: 'left' });
  await expect.poll(() => agentsPaneBox().atDockStart).toBe(true);
  return settledAgentsPaneBox();
}

async function expectAgentsPaneOnTheLeftAsWideAs({ width }: PaneBox): Promise<void> {
  const box = await settledAgentsPaneBox();
  expect(box.atDockStart).toBe(true);
  expect(Math.abs(box.width - width)).toBeLessThanOrEqual(1);
}

test("the agent panel docked beside brain P's closed terminal keeps its row on Q, on Home and back on P", async (context) => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE, {
    agentsPlacement: {
      edge: 'bottom',
      lengthPx: 260,
      terminal: { edge: 'end', lengthPx: 480 },
    },
  });
  const expectAgentsPaneFillsBottomRow = observeAgentsBottomRow(context);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expectAgentsPaneFillsBottomRow('on P');

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expectAgentsPaneFillsBottomRow('on Q');
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expectAgentsPaneFillsBottomRow('on Home');
  await window.goTo('p');
  await expect.element(chatTab('p')).toBeVisible();
  await expectAgentsPaneFillsBottomRow('back on P');
});

test("brain P's held message, sent once its agent is ready after the window went to Q, leaves Q's follow alone", async () => {
  const pThread = threadOf('p', { status: 'spawning' });
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { ...EVERY_PLACE.p, threads: [pThread] },
  });
  await paneButton('Agents').click();
  const heldComposer = chatComposer('p');
  await heldComposer.click();
  await userEvent.keyboard('held reply{Enter}');
  await expect.element(heldComposer).toHaveTextContent('held reply');
  expect(promptsTo(window.servers.p)).toEqual([]);
  const heldComposerElement = heldComposer.element();

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  const pAgent = threadAgentSessionId(pThread.threadId);
  const qAgent = threadAgentSessionId('q-chat');
  const followedP = recordEveryFrame(() => isFollowingAgent(pAgent));
  window.servers.p.push({ op: 'info', info: { ...pThread, status: 'ready' } });
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'held reply' }]);
  await expect.poll(() => heldComposerElement.textContent).toBe('');

  await chatTab('q').click();
  await chatComposer('q').click();
  await userEvent.keyboard('from Q{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.q))
    .toEqual([{ threadId: 'q-chat', content: 'from Q' }]);
  await expect.poll(() => isFollowingAgent(qAgent)).toBe(true);
  expect(followedP.stop().filter(Boolean)).toEqual([]);
});

function tabThreadId(tab: Element): string {
  const label = tab.textContent ?? '';
  if (label.includes('P older chat')) return 'p-older';
  return label.includes('P notes') ? 'p-chat' : label.includes('Q plans') ? 'q-chat' : label;
}

function tabStrip(place: Element): readonly string[] {
  return Array.from(place.querySelectorAll('[role="tab"]'), tabThreadId);
}

function selectedTab(place: Element): string | null {
  const selected = place.querySelector('[role="tab"][aria-selected="true"]');
  return selected === null ? null : tabThreadId(selected);
}

function shownChats(place: Element): readonly string[] {
  return Array.from(place.querySelectorAll<HTMLElement>('[role="tabpanel"][data-session-id]'))
    .filter((panel) => !panel.hidden && !panel.inert && panel.getBoundingClientRect().width > 0)
    .map((panel) => panel.dataset.sessionId ?? '')
    .sort();
}

test("brain P's saved chats, one reopened from history during the visit, come back as tabs with their selection and split when the window returns to P after its agent host restarted, and P's saved tabs are never written empty", async () => {
  const saved = threadOf('p', { archived: true });
  const older: ThreadInfo = {
    ...saved,
    threadId: 'p-older',
    title: 'P older chat',
    createdAt: 0,
    lastActivityAt: 0,
    lastSeq: -1,
  };
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { ...EVERY_PLACE.p, threads: [saved, older], savedTabs: [saved.threadId] },
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
  await userEvent.click(page.getByRole('button', { name: /^P older chat\b/ }));
  await expect.element(page.getByRole('tab', { name: /^P older chat\b/ })).toBeVisible();
  const pPlace = chatTab('p').element().closest('[data-agent-panel-place]');
  if (pPlace === null) throw new Error("Brain P's chats are not in the agent panel");
  await userEvent.click(chatTab('p'), { button: 'right' });
  await userEvent.click(page.getByRole('menuitem', { name: 'Open in split view' }));
  await expect.poll(() => selectedTab(pPlace)).toBe(saved.threadId);
  await expect.poll(() => shownChats(pPlace)).toEqual([saved.threadId, older.threadId]);
  const arranged = {
    order: [saved.threadId, older.threadId],
    activeKey: saved.threadId,
    split: { first: older.threadId, second: saved.threadId },
  };
  await expect.poll(() => window.savedTabs('p').at(-1)).toEqual(arranged);
  const pClient = getAgentThreadClient();
  const firstAddress = pClient.getThreadScope();

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await window.restartAgentHost('p');
  await window.goTo('p');
  await expect.poll(() => pClient.getThreadScope()).not.toBe(firstAddress);
  await expect
    .poll(() => new Set(pClient.getOpenTabs().map((info) => info.threadId)))
    .toEqual(new Set([saved.threadId, older.threadId]));
  await expect.poll(() => tabStrip(pPlace)).toEqual([saved.threadId, older.threadId, 'q-chat']);
  await expect.poll(() => selectedTab(pPlace)).toBe(saved.threadId);
  await expect.poll(() => shownChats(pPlace)).toEqual([saved.threadId, older.threadId]);

  await expect.poll(() => window.savedTabs('p').at(-1)).toEqual(arranged);
  expect(window.savedTabOrders('p')).not.toContainEqual([]);
});

test("brain P's saved chat, reopened from history when the window opened P, is a tab again once a refused agent host lookup on the way back to P is retried at the same address", async () => {
  const warnings = vi.spyOn(console, 'warn');
  onTestFinished(() => warnings.mockRestore());
  const saved = threadOf('p', { archived: true });
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { ...EVERY_PLACE.p, threads: [saved], savedTabs: [saved.threadId] },
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const pClient = getAgentThreadClient();
  const address = pClient.getThreadScope();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();

  window.refuseAgentHostOnce('p');
  await window.navigate('p');
  await expect
    .poll(
      () =>
        warnings.mock.calls.some((call) =>
          String(call[0]).includes('[agent-host] endpoint request failed'),
        ),
      { message: "brain P's agent host lookup was refused" },
    )
    .toBe(true);
  await expect.poll(() => pClient.getThreadScope()).toBeNull();
  expect(pClient.getOpenTabs()).toEqual([]);

  retryAgentHost();
  await window.arrived('p');
  expect(pClient.getThreadScope()).toBe(address);
  await expect.element(chatTab('p')).toBeVisible();
  expect(pClient.getOpenTabs().map((info) => info.threadId)).toEqual([saved.threadId]);
});

test("the agent panel opens on brain Q from Q's saved level after brain P's saved level could not be read", async () => {
  const errors = vi.spyOn(console, 'error');
  onTestFinished(() => errors.mockRestore());
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { ...EVERY_PLACE.p, dockReads: 'refused' },
    q: { ...EVERY_PLACE.q, panelOpen: true },
  });
  await expect
    .poll(
      () =>
        errors.mock.calls.some((call) =>
          String(call[0]).includes('[dock] dock-state restore failed'),
        ),
      { message: "brain P's dock read was refused" },
    )
    .toBe(true);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');

  await window.goTo('q');

  await expect.poll(() => window.answeredDockReads('q')).toBeGreaterThan(0);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(chatTab('q')).toBeVisible();
});

test("the agent panel opened on brain P before P's saved level was read stays open on brain Q, whose saved level is closed", async () => {
  const { count: heldDeadlines } = holdRestoreDeadlines();
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { ...EVERY_PLACE.p, dockReads: 'unanswered' },
  });
  await paneButton('Agents').click();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  expect(heldDeadlines(), "brain P's restore deadline is armed and held").toBeGreaterThan(0);
  expect(window.answeredDockReads('p'), "brain P's saved level is still unread").toBe(0);

  await window.goTo('q');

  await expect.poll(() => window.answeredDockReads('q')).toBeGreaterThan(0);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(chatTab('q')).toBeVisible();
});

function chatHistory() {
  return page.getByRole('complementary', { name: 'Chat history' });
}

function chatHistoryToggle() {
  return page.getByRole('button', { name: 'Chat history' });
}

async function openWithChatHistoryOnP() {
  const window = await openTwoBrainsAndHome(EVERY_PLACE, {
    agentsPlacement: { edge: 'end', lengthPx: 640 },
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await chatHistoryToggle().click();
  await expect.element(chatHistory()).toBeVisible();
  await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
  return window;
}

function paints(element: Element): boolean {
  const style = getComputedStyle(element);
  return style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.boxShadow !== 'none';
}

function arrivingPlaceOverPanel(): readonly string[] | null {
  const card = document
    .querySelector('[data-window-agent-panel]')
    ?.closest<HTMLElement>('[data-slot="pane-card"]');
  if (card == null || !card.checkVisibility({ visibilityProperty: true })) return null;
  const panel = card.getBoundingClientRect();
  const content = document.querySelector('[data-slot="shell-content"]');
  return Array.from(content?.querySelectorAll('*') ?? []).flatMap((element) => {
    if (element.contains(card) || card.contains(element)) return [];
    const box = element.getBoundingClientRect();
    const overlaps =
      Math.min(box.right, panel.right) > Math.max(box.left, panel.left) &&
      Math.min(box.bottom, panel.bottom) > Math.max(box.top, panel.top);
    if (!overlaps || !paints(element)) return [];
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return [];
    const slot = element.closest('[data-slot]')?.getAttribute('data-slot');
    return [`${element.tagName.toLowerCase()} in ${slot ?? 'shell content'}`];
  });
}

function shownChatHistoryModes(): string {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-window-agent-panel] [data-testid="agent-thread-history-panel"]',
    ),
  )
    .filter(
      (history) =>
        history.checkVisibility({ visibilityProperty: true }) &&
        history.getBoundingClientRect().width > 0,
    )
    .map((history) => history.getAttribute('data-history-mode') ?? 'none')
    .join();
}

function recordWhileQOpens() {
  return recordEveryFrame(() => ({
    loading:
      document.querySelector('[data-slot="project-skeleton"]') !== null &&
      document.querySelector('[data-window-agent-panel-parking] [data-window-agent-panel]') !==
        null,
    onScreen: agentPanelOnScreen(),
    over: arrivingPlaceOverPanel(),
    history: shownChatHistoryModes(),
  }));
}

function expectPanelSteady(recorded: ReturnType<ReturnType<typeof recordWhileQOpens>['stop']>) {
  expect(recorded.filter((frame) => frame.loading).length).toBeGreaterThan(30);
  expect(recorded.filter((frame) => !frame.onScreen || frame.over === null)).toEqual([]);
  expect(recorded.flatMap((frame) => frame.over ?? [])).toEqual([]);
  expect(recorded.filter((frame) => frame.history !== 'docked')).toEqual([]);
}

async function openQSlowly(window: TwoBrainsAndHome): Promise<void> {
  const releaseQ = window.holdOpen('q');
  const frames = recordWhileQOpens();
  await window.navigate('q');
  await frames.framesWhere((frame) => frame.loading, 31);
  releaseQ();
  await window.arrived('q');
  await chatTab('q').click();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('q')).toBeVisible();
  expectPanelSteady(frames.stop());
}

async function openQAgainFrom(window: TwoBrainsAndHome, from: 'p' | 'home'): Promise<void> {
  await window.goTo(from);
  await expect.element(chatTab(from)).toBeVisible();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
  await expect.element(chatHistoryToggle()).toHaveAttribute('aria-expanded', 'true');
  await chatHistory().getByRole('searchbox').click();
  expect(document.activeElement?.closest('[data-window-agent-panel]')).not.toBeNull();
  const releaseQ = window.holdOpen('q');
  const frames = recordWhileQOpens();
  await window.navigate('q');
  await frames.framesWhere((frame) => frame.loading, 31);
  releaseQ();
  await window.arrived('q');
  await expect.element(chatPanel('q')).toBeVisible();
  expectPanelSteady(frames.stop());
}

test("the agent panel with chat history docked in it stays on screen on every frame, uncovered, while brain Q opens after brain P, and again after Home with Q's chat the selected tab", async () => {
  const window = await openWithChatHistoryOnP();
  await openQSlowly(window);
  await openQAgainFrom(window, 'home');
});

test('the agent panel with chat history docked in it stays on screen on every frame, uncovered, while Home opens after brain P, brain Q after Home, and Q again after P with its chat the selected tab, until history closed on Q stays closed on P', async () => {
  const window = await openWithChatHistoryOnP();
  const frames = recordEveryFrame(shownChatHistoryModes);
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await chatTab('home').click();
  await expect.element(chatTab('home')).toHaveAttribute('aria-selected', 'true');
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
  expect(frames.stop().filter((history) => history !== 'docked')).toEqual([]);

  await openQSlowly(window);
  await openQAgainFrom(window, 'p');

  await chatHistoryToggle().click();
  await expect.element(chatHistory()).not.toBeInTheDocument();
  await window.goTo('p');
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(chatHistoryToggle()).toHaveAttribute('aria-expanded', 'false');
  expect(document.querySelectorAll('[data-testid="agent-thread-history-panel"]')).toHaveLength(0);
});
