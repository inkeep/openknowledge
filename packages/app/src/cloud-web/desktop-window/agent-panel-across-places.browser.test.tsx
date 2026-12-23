import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { beforeEach, expect, onTestFinished, type TestContext, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { requestPreferredSession } from '@/components/handoff/preferred-session-events';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { paneButton } from '@/components/pane-window.test-helper';
import { retryAgentHost } from '@/lib/acp/agent-host';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { appliedWindowView } from '@/lib/applied-window-report';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import { deepActiveElement } from '@/lib/focus-return';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import { isFollowingAgent } from '@/presence/follow-target-store';
import { recordEveryFrame } from '../../../tests/foundation/frame-recorder.test-helper';
import { sidebarBrainRow, sidebarBrainRowLocator } from '../shell-brain-tree.test-helper';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import {
  CHAT_AGENT,
  type ChatPlace,
  openTwoBrainsAndHome,
  type PlaceChats,
} from './two-brains-and-home.test-helper';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

const TITLES: Readonly<Record<ChatPlace, string>> = {
  p: 'P notes',
  q: 'Q plans',
  home: 'Home ideas',
};

function longTranscript(place: ChatPlace): readonly ThreadEvent[] {
  return Array.from({ length: 40 }, (_, index): ThreadEvent[] => [
    { kind: 'user_message', content: `${place} question ${index}`, ts: 10 + index * 2 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `${place} answer ${index}: ${'a long line of agent text '.repeat(6)}`,
        },
      },
      ts: 11 + index * 2,
    },
  ]).flat();
}

function placeChats(place: ChatPlace): PlaceChats {
  const transcript = longTranscript(place);
  const thread: ThreadInfo = {
    threadId: `${place}-chat`,
    agent: CHAT_AGENT,
    title: TITLES[place],
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: transcript.length - 1,
    archived: false,
  };
  return { threads: [thread], transcripts: { [thread.threadId]: transcript } };
}

function chatTab(place: ChatPlace) {
  return page.getByRole('tab', { name: new RegExp(`^${TITLES[place]}\\b`) });
}

function chatPanel(place: ChatPlace) {
  return page.getByRole('tabpanel', { name: new RegExp(`^${TITLES[place]}\\b`) });
}

function chatComposer(place: ChatPlace) {
  return chatPanel(place).getByRole('textbox', { name: /^Message Claude/ });
}

function promptsTo(
  server: BrainThreadServer,
): readonly { readonly threadId: string; readonly content: string }[] {
  return server
    .received()
    .flatMap((frame) =>
      frame.op === 'prompt' ? [{ threadId: frame.threadId, content: frame.content }] : [],
    );
}

function createdBy(server: BrainThreadServer): number {
  return server.received().filter((frame) => frame.op === 'create').length;
}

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
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByText('p answer 39', { exact: false })).toBeVisible();
  const panel = chatPanel('p').element() as HTMLElement;
  const host = panel.closest('[data-session-tabs-host]');
  const composer = chatPanel('p').getByRole('textbox', { name: /^Message Claude/ });
  await composer.click();
  await userEvent.keyboard('unsent reply');
  await userEvent.keyboard('{ArrowLeft>6/}');
  await expect.element(composer).toHaveTextContent('unsent reply');
  const composerElement = composer.element();
  const scroller = transcriptScroller(panel);
  let restedAboveEnd = false;
  const rest = () => {
    restedAboveEnd = scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight;
  };
  scroller.addEventListener('scrollend', rest);
  onTestFinished(() => scroller.removeEventListener('scrollend', rest));
  let autoscrolled = false;
  const autoscroll = new MutationObserver(() => {
    if (scroller.hasAttribute('data-autoscrolling')) autoscrolled = true;
  });
  autoscroll.observe(scroller, { attributeFilter: ['data-autoscrolling'] });
  onTestFinished(() => autoscroll.disconnect());
  await page.viewport(1600, 860);
  await expect.poll(() => autoscrolled).toBe(true);
  autoscroll.disconnect();
  await userEvent.wheel(scroller, { delta: { y: -Math.round(scroller.scrollHeight / 2) } });
  await expect.poll(() => restedAboveEnd).toBe(true);
  scroller.removeEventListener('scrollend', rest);
  const scrolledTo = scroller.scrollTop;
  expect(scrolledTo).toBeGreaterThan(0);
  expect(scrolledTo).toBeLessThan(scroller.scrollHeight - scroller.clientHeight);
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
  await expect.poll(() => scroller.scrollTop).toBe(scrolledTo);
  await expect.element(composer).toHaveTextContent('unsent reply');
  await expect.poll(() => composerElement.contains(document.activeElement)).toBe(true);
  await userEvent.keyboard('X');
  await expect.element(composer).toHaveTextContent('unsentX reply');
  expect(visibleEveryFrame.filter((visible) => !visible)).toEqual([]);
});

test('the open agent panel stays on screen while brain Q is still opening after the window left brain P', async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const releaseQ = window.holdOpen('q');
  const opening = () =>
    window.desktop.router.state.resolvedLocation?.pathname === window.paths.q &&
    document.querySelector('[data-slot="project-skeleton"]') !== null &&
    document.querySelector('[data-window-agent-panel]')?.closest('[data-dock-unit]') == null;
  const frames = recordEveryFrame(() => ({ opening: opening(), onScreen: agentPanelOnScreen() }));

  await window.navigate('q');
  await frames.framesWhere((frame) => frame.opening, 6);
  releaseQ();
  await window.arrived('q');
  await expect.element(chatTab('q')).toBeVisible();

  const recorded = frames.stop();
  expect(recorded.filter((frame) => frame.opening).length).toBeGreaterThan(5);
  expect(recorded.filter((frame) => !frame.onScreen)).toEqual([]);
});

test('the parked agent panel stays inside the window when the window narrows while brain Q is still opening', async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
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
      'brain Q is opening with the agent panel parked',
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

test('an agent panel parked along the bottom stays inside the window when the window gets shorter while brain Q is still opening', async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome(
    { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
    { agentsPlacement: { edge: 'bottom', lengthPx: 260 } },
  );
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const releaseQ = window.holdOpen('q');
  onTestFinished(releaseQ);
  const parked = () => {
    const card = document.querySelector<HTMLElement>('[data-window-agent-panel-parking]');
    if (card === null || !card.checkVisibility({ visibilityProperty: true })) return null;
    const { top, bottom } = card.getBoundingClientRect();
    return { top: Math.round(top), bottom: Math.round(bottom) };
  };

  await window.navigate('q');
  await expect
    .poll(
      () => document.querySelector('[data-slot="project-skeleton"]') !== null && parked() !== null,
      'brain Q is opening with the agent panel parked',
    )
    .toBe(true);
  const width = globalThis.innerWidth;
  await page.viewport(width, 220);
  await expect.poll(() => globalThis.innerHeight).toBe(220);
  const short = parked();

  expect(short).not.toBeNull();
  expect(short?.top).toBeGreaterThanOrEqual(0);
  expect(short?.bottom).toBeLessThanOrEqual(220);
});

test('the page skeleton while brain Q opens keeps its width and leaves room below it for an agent panel parked along the bottom', async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome(
    { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
    { agentsPlacement: { edge: 'bottom', lengthPx: 260 } },
  );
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
    .poll(() => skeletonCard() !== null && parkedCard() !== null, 'brain Q is opening parked')
    .toBe(true);

  const parked = parkedCard();
  const skeleton = skeletonCard();
  if (parked === null || skeleton === null) throw new Error('The skeleton or the panel is gone');
  expect(parked.width).toBeGreaterThan(parked.height);
  expect(skeleton.width).toBeGreaterThan(parked.width / 2);
  expect(skeleton.bottom).toBeLessThanOrEqual(parked.top);
});

test("the open agent panel stays on screen while main has not yet taken the window's report that it shows Home after brain P", async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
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

  const recorded = frames.stop();
  expect(recorded.filter((frame) => frame.waiting).length).toBeGreaterThan(5);
  expect(recorded.filter((frame) => !frame.onScreen)).toEqual([]);
});

test("going back to brain P with a click on its sidebar row keeps focus on that row, not on P's composer that had focus when the window left", async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await chatComposer('p').click();
  await userEvent.keyboard('unsent reply');
  const composer = chatComposer('p').element();
  expect(composer.contains(document.activeElement)).toBe(true);
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');

  await userEvent.click(page.getByRole('button', { name: 'Workspace sidebar' }));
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
});

test("brain P's held panel lets go of P's chat and socket once P's last chat is archived elsewhere while the window stays on Home", async () => {
  registerAgent(CHAT_AGENT);
  const chats = placeChats('p');
  const pThread = chats.threads[0] as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    p: chats,
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatComposer('p')).toBeVisible();
  const pPlace = chatPanel('p').element().closest('[data-agent-panel-place]');
  const pClient = getAgentThreadClient();
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  expect(pPlace?.isConnected).toBe(true);
  expect(window.servers.p.openSockets()).toBe(1);

  window.servers.p.push({ op: 'info', info: { ...pThread, archived: true } });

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

test('the agent panel moved to the left on brain P keeps that side and pixel width on Q, on Home and back on P', async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const before = await settledAgentsPaneBox();
  requestDockPaneMove({ pane: 'agents', side: 'left' });
  await expect.poll(() => agentsPaneBox().atDockStart).toBe(true);
  const onP = await settledAgentsPaneBox();

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  const onQ = await settledAgentsPaneBox();
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  const onHome = await settledAgentsPaneBox();
  await window.goTo('p');
  await expect.element(chatTab('p')).toBeVisible();
  const backOnP = await settledAgentsPaneBox();
  expect(before.atDockStart).toBe(false);
  expect(onP.atDockStart).toBe(true);
  expect(onQ).toEqual(onP);
  expect(onHome.atDockStart).toBe(true);
  expect(Math.abs(onHome.width - onP.width)).toBeLessThanOrEqual(1);
  expect(backOnP.atDockStart).toBe(true);
  expect(Math.abs(backOnP.width - onP.width)).toBeLessThanOrEqual(1);
});

test("the agent panel docked beside brain P's closed terminal keeps its row on Q, on Home and back on P", async (context) => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome(
    { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
    {
      agentsPlacement: {
        edge: 'bottom',
        lengthPx: 260,
        terminal: { edge: 'end', lengthPx: 480 },
      },
    },
  );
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

test("Ask AI's Send into brain P's open chat sends it once after the window went to Q and back", async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatComposer('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await window.goTo('p');
  await expect.element(chatComposer('p')).toBeVisible();
  const composer = chatComposer('p').element();

  requestActiveTerminalInput('explain this passage', { target: 'agents', submit: true });

  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'explain this passage' }]);
  await expect.poll(() => composer.textContent).toBe('');
  expect(promptsTo(window.servers.p)).toEqual([
    { threadId: 'p-chat', content: 'explain this passage' },
  ]);
});

test("Ask AI and a new-chat request on brain Q reach only Q's chat, never brain P's tab the window still holds", async () => {
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome({
    p: placeChats('p'),
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatComposer('p')).toBeVisible();
  const heldComposer = chatComposer('p').element();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  const composer = chatComposer('q').element();
  expect(heldComposer.isConnected).toBe(true);

  requestActiveTerminalInput('send from Q', { target: 'agents', submit: true });
  await expect
    .poll(() => promptsTo(window.servers.q))
    .toEqual([{ threadId: 'q-chat', content: 'send from Q' }]);
  await expect.poll(() => composer.textContent).toBe('');

  requestActiveTerminalInput('stage from Q', { target: 'agents' });
  await expect.poll(() => composer.textContent).toBe('stage from Q');

  requestPreferredSession();
  await expect
    .element(page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) }))
    .toHaveAttribute('aria-selected', 'true');
  expect(createdBy(window.servers.q)).toBe(1);

  expect(promptsTo(window.servers.p)).toEqual([]);
  expect(createdBy(window.servers.p)).toBe(0);
  expect(heldComposer.textContent).toBe('');
});

test("brain P's held message, sent once its agent is ready after the window went to Q, leaves Q's follow alone", async () => {
  registerAgent(CHAT_AGENT);
  const starting = placeChats('p');
  const pThread = { ...starting.threads[0], status: 'spawning' } as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    p: { ...starting, threads: [pThread] },
    q: placeChats('q'),
    home: placeChats('home'),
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

test("a reply that lands in brain P's chat while the window shows Q stays unread until P is shown again", async () => {
  registerAgent(CHAT_AGENT);
  const chats = placeChats('p');
  const pThread = chats.threads[0] as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    p: chats,
    q: placeChats('q'),
    home: placeChats('home'),
  });
  await paneButton('Agents').click();
  await expect.element(chatComposer('p')).toBeVisible();
  const pClient = getAgentThreadClient();

  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  window.servers.p.push({ op: 'info', info: { ...pThread, lastActivityAt: 500 } });
  await expect.poll(() => pClient.getThread(pThread.threadId)?.info.lastActivityAt).toBe(500);
  await expect.poll(() => pClient.getThreadUnread(pThread.threadId)).toBe(true);

  await window.goTo('p');
  await chatTab('p').click();
  await expect.element(chatComposer('p')).toBeVisible();
  await expect.poll(() => pClient.getThreadUnread(pThread.threadId)).toBe(false);
});

function tabThreadId(tab: Element): string {
  const label = tab.textContent ?? '';
  if (label.includes('P older chat')) return 'p-older';
  const place = (['p', 'q', 'home'] as const).find((key) => label.includes(TITLES[key]));
  return place === undefined ? label : `${place}-chat`;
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
  registerAgent(CHAT_AGENT);
  const chats = placeChats('p');
  const saved = { ...chats.threads[0], archived: true } as ThreadInfo;
  const older: ThreadInfo = {
    ...saved,
    threadId: 'p-older',
    title: 'P older chat',
    createdAt: 0,
    lastActivityAt: 0,
    lastSeq: -1,
  };
  const window = await openTwoBrainsAndHome({
    p: { ...chats, threads: [saved, older], savedTabs: [saved.threadId] },
    q: placeChats('q'),
    home: placeChats('home'),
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
  window.restartAgentHost('p');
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
  registerAgent(CHAT_AGENT);
  const warnings = vi.spyOn(console, 'warn');
  onTestFinished(() => warnings.mockRestore());
  const chats = placeChats('p');
  const saved = { ...chats.threads[0], archived: true } as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    p: { ...chats, threads: [saved], savedTabs: [saved.threadId] },
    q: placeChats('q'),
    home: placeChats('home'),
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
      "brain P's agent host lookup was refused",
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
  registerAgent(CHAT_AGENT);
  const errors = vi.spyOn(console, 'error');
  onTestFinished(() => errors.mockRestore());
  const window = await openTwoBrainsAndHome({
    p: { ...placeChats('p'), dockReads: 'refused' },
    q: { ...placeChats('q'), panelOpen: true },
    home: placeChats('home'),
  });
  await expect
    .poll(
      () =>
        errors.mock.calls.some((call) =>
          String(call[0]).includes('[dock] dock-state restore failed'),
        ),
      "brain P's dock read was refused",
    )
    .toBe(true);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');

  await window.goTo('q');

  await expect.poll(() => window.answeredDockReads('q')).toBeGreaterThan(0);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(chatTab('q')).toBeVisible();
});

function holdRestoreDeadlines(): () => number {
  const scheduled = globalThis.setTimeout;
  let held = 0;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: TimerHandler,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms !== RESTORE_SETTLE_TIMEOUT_MS) return scheduled(handler, ms, ...rest);
    held += 1;
    return scheduled(() => {}, 0);
  }) as typeof setTimeout);
  onTestFinished(() => spy.mockRestore());
  return () => held;
}

test("the agent panel opened on brain P before P's saved level was read stays open on brain Q, whose saved level is closed", async () => {
  registerAgent(CHAT_AGENT);
  const heldDeadlines = holdRestoreDeadlines();
  const window = await openTwoBrainsAndHome({
    p: { ...placeChats('p'), dockReads: 'unanswered' },
    q: placeChats('q'),
    home: placeChats('home'),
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
  registerAgent(CHAT_AGENT);
  const window = await openTwoBrainsAndHome(
    { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
    { agentsPlacement: { edge: 'end', lengthPx: 640 } },
  );
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await chatHistoryToggle().click();
  await expect.element(chatHistory()).toBeVisible();
  await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
  return window;
}

test('chat history opened on brain P stays open through Q, Home, back on P and across tab changes', async () => {
  const window = await openWithChatHistoryOnP();

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatHistory()).toBeVisible();
  await chatTab('q').click();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatHistory()).toBeVisible();
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect.element(chatHistory()).toBeVisible();
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatHistory()).toBeVisible();
  await window.goTo('p');
  await expect.element(chatHistory()).toBeVisible();
  await expect.element(chatHistoryToggle()).toHaveAttribute('aria-expanded', 'true');
});

test('chat history opened on brain P and closed on Q stays closed on Home and back on P', async () => {
  const window = await openWithChatHistoryOnP();

  await window.goTo('q');
  await expect.element(chatHistory()).toBeVisible();
  await chatHistoryToggle().click();
  await expect.element(chatHistory()).not.toBeInTheDocument();
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect.element(chatHistoryToggle()).toHaveAttribute('aria-expanded', 'false');
  await window.goTo('p');
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(chatHistoryToggle()).toHaveAttribute('aria-expanded', 'false');
  expect(document.querySelectorAll('[data-testid="agent-thread-history-panel"]')).toHaveLength(0);
});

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

test.for(['p', 'home'] as const)(
  "nothing of brain Q's loading page sits under or over the agent panel on any frame while Q opens after %s",
  async (from) => {
    registerAgent(CHAT_AGENT);
    const window = await openTwoBrainsAndHome({
      p: placeChats('p'),
      q: placeChats('q'),
      home: placeChats('home'),
    });
    await paneButton('Agents').click();
    await expect.element(chatTab('p')).toBeVisible();
    if (from === 'home') {
      await window.goTo('home');
      await expect.element(chatTab('home')).toBeVisible();
    }
    const releaseQ = window.holdOpen('q');
    const frames = recordEveryFrame(() => ({
      loading:
        document.querySelector('[data-slot="project-skeleton"]') !== null &&
        document.querySelector('[data-window-agent-panel-parking] [data-window-agent-panel]') !==
          null,
      over: arrivingPlaceOverPanel(),
    }));

    await window.navigate('q');
    await frames.framesWhere((frame) => frame.loading, 31);
    releaseQ();
    await window.arrived('q');
    await expect.element(chatTab('q')).toBeVisible();

    const recorded = frames.stop();
    expect(recorded.filter((frame) => frame.loading).length).toBeGreaterThan(30);
    expect(recorded.filter((frame) => frame.over === null)).toEqual([]);
    expect(recorded.flatMap((frame) => frame.over ?? [])).toEqual([]);
  },
);

function shownChatHistories(): number {
  return Array.from(
    document.querySelectorAll(
      '[data-window-agent-panel] [data-testid="agent-thread-history-surface"]',
    ),
  ).filter(
    (surface) =>
      surface.checkVisibility({ visibilityProperty: true }) &&
      surface.getBoundingClientRect().width > 0,
  ).length;
}

test.for(['p', 'home'] as const)(
  'open chat history stays on screen in the agent panel on every frame while brain Q opens after %s',
  async (from) => {
    registerAgent(CHAT_AGENT);
    const window = await openTwoBrainsAndHome(
      { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
      { agentsPlacement: { edge: 'end', lengthPx: 640 } },
    );
    await paneButton('Agents').click();
    await expect.element(chatTab('p')).toBeVisible();
    await chatHistoryToggle().click();
    await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
    if (from === 'home') {
      await window.goTo('home');
      await expect.element(chatTab('home')).toBeVisible();
    }
    const releaseQ = window.holdOpen('q');
    const frames = recordEveryFrame(() => ({
      loading:
        document.querySelector('[data-slot="project-skeleton"]') !== null &&
        document.querySelector('[data-window-agent-panel-parking] [data-window-agent-panel]') !==
          null,
      histories: shownChatHistories(),
    }));

    await window.navigate('q');
    await frames.framesWhere((frame) => frame.loading, 31);
    releaseQ();
    await window.arrived('q');
    await expect.element(chatTab('q')).toBeVisible();
    await chatTab('q').click();
    await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');

    const recorded = frames.stop();
    expect(recorded.filter((frame) => frame.loading).length).toBeGreaterThan(30);
    expect(recorded.filter((frame) => frame.histories !== 1)).toEqual([]);
    await expect.element(chatHistory()).toBeVisible();
    expect(shownChatHistories()).toBe(1);
  },
);

function shownChatHistoryModes(): readonly string[] {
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
    .map((history) => history.getAttribute('data-history-mode') ?? 'none');
}

test.for(['q', 'home'] as const)(
  'open chat history docked in a wide agent panel never covers the chat on any frame when the window first shows %s after brain P',
  async (place) => {
    registerAgent(CHAT_AGENT);
    const window = await openTwoBrainsAndHome(
      { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
      { agentsPlacement: { edge: 'end', lengthPx: 640 } },
    );
    await paneButton('Agents').click();
    await expect.element(chatTab('p')).toBeVisible();
    await chatHistoryToggle().click();
    await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
    const frames = recordEveryFrame(shownChatHistoryModes);

    await window.goTo(place);
    await expect.element(chatTab(place)).toBeVisible();
    await chatTab(place).click();
    await expect.element(chatTab(place)).toHaveAttribute('aria-selected', 'true');
    await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');

    const recorded = frames.stop();
    expect(recorded.filter((modes) => modes.length !== 1 || modes[0] !== 'docked')).toEqual([]);
  },
);

test.for(['home', 'p'] as const)(
  'open chat history docked in a wide agent panel never covers the chat on any frame while brain Q, whose chat is the selected tab, opens again after %s',
  async (from) => {
    registerAgent(CHAT_AGENT);
    const window = await openTwoBrainsAndHome(
      { p: placeChats('p'), q: placeChats('q'), home: placeChats('home') },
      { agentsPlacement: { edge: 'end', lengthPx: 640 } },
    );
    await paneButton('Agents').click();
    await expect.element(chatTab('p')).toBeVisible();
    await chatHistoryToggle().click();
    await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
    await window.goTo('q');
    await chatTab('q').click();
    await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
    await window.goTo(from);
    await expect.element(chatTab(from)).toBeVisible();
    await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
    await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');
    await chatHistory().getByRole('searchbox').click();
    expect(document.activeElement?.closest('[data-window-agent-panel]')).not.toBeNull();
    const releaseQ = window.holdOpen('q');
    const frames = recordEveryFrame(() => {
      const loading =
        document.querySelector('[data-slot="project-skeleton"]') !== null &&
        document.querySelector('[data-window-agent-panel-parking] [data-window-agent-panel]') !==
          null;
      return { loading, modes: shownChatHistoryModes() };
    });

    await window.navigate('q');
    await frames.framesWhere((frame) => frame.loading, 31);
    releaseQ();
    await window.arrived('q');
    await expect.element(chatPanel('q')).toBeVisible();
    await expect.element(chatHistory()).toHaveAttribute('data-history-mode', 'docked');

    const recorded = frames.stop();
    expect(recorded.filter((frame) => frame.loading).length).toBeGreaterThan(30);
    expect(
      recorded.filter((frame) => frame.modes.length !== 1 || frame.modes[0] !== 'docked'),
    ).toEqual([]);
  },
);
