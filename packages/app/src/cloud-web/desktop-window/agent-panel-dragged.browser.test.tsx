import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { paneButton, paneUnit } from '@/components/pane-window.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import {
  CHAT_AGENT,
  type ChatPlace,
  openTwoBrainsAndHome,
  type PlaceChats,
  type TwoBrainsAndHomeOptions,
} from './two-brains-and-home.test-helper';

const PANES = ['editor', 'agents', 'terminal'] as const;
type Pane = (typeof PANES)[number];

interface PaneBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  registerAgent(CHAT_AGENT);
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

function chatIn(place: ChatPlace): PlaceChats {
  const thread: ThreadInfo = {
    threadId: `${place}-chat`,
    agent: CHAT_AGENT,
    title: `Chat in ${place}`,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    archived: false,
  };
  return { threads: [thread] };
}

function boxOf(pane: Pane): PaneBox | undefined {
  const unit = Array.from(document.querySelectorAll(`[data-dock-unit="${pane}"]`)).find(
    (candidate) =>
      candidate.checkVisibility({ visibilityProperty: true }) &&
      !candidate.hasAttribute('data-dock-unit-off') &&
      candidate.closest('[inert]') === null,
  );
  if (unit === undefined) return undefined;
  const { x, y, width, height } = unit.getBoundingClientRect();
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function panesOnScreen(): Partial<Record<Pane, PaneBox>> {
  return Object.fromEntries(
    PANES.flatMap((pane) => {
      const box = boxOf(pane);
      return box === undefined ? [] : [[pane, box] as const];
    }),
  );
}

function panesMoving(): number {
  return document
    .getAnimations()
    .filter(
      (animation) =>
        animation.playState === 'running' &&
        animation.timeline === document.timeline &&
        animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY,
    ).length;
}

async function settledPanes(shown: readonly Pane[]): Promise<Record<Pane, PaneBox>> {
  await expect
    .poll(() => ({ moving: panesMoving(), shown: Object.keys(panesOnScreen()) }))
    .toEqual({ moving: 0, shown });
  return panesOnScreen() as Record<Pane, PaneBox>;
}

const DROP_POINTS = {
  start: { x: 0.06, y: 0.5 },
  end: { x: 0.94, y: 0.5 },
  bottom: { x: 0.5, y: 0.94 },
  center: { x: 0.5, y: 0.5 },
} as const;

function freePlaceToDragAgentsBy(): { readonly x: number; readonly y: number } {
  const handle = paneUnit('agents').querySelector('[data-dock-handle]');
  if (handle === null) throw new Error('The Agents panel has no header to drag it by');
  const box = handle.getBoundingClientRect();
  const y = box.top + box.height / 2;
  for (let x = box.right - 4; x > box.left; x -= 4) {
    const hit = document.elementFromPoint(x, y);
    if (
      hit !== null &&
      handle.contains(hit) &&
      hit.closest('button, a[href], [role="tab"], [role="button"], [contenteditable]') === null
    )
      return { x, y };
  }
  throw new Error('The Agents panel has no free place to drag it by');
}

async function dropAgentsOn(
  pane: 'editor' | 'terminal',
  target: PaneBox,
  zone: keyof typeof DROP_POINTS,
): Promise<void> {
  const at = DROP_POINTS[zone];
  await expect.element(page.getByRole('tab', { name: /^Chat in p\b/ })).toBeVisible();
  await userEvent.pointer([
    { keys: '[MouseLeft>]', coords: freePlaceToDragAgentsBy() },
    { coords: { x: target.x + target.width * at.x, y: target.y + target.height * at.y } },
  ]);
  await expect
    .poll(() => document.querySelector('[data-dock-drag-chip]')?.textContent)
    .toBe('Agents');
  await expect
    .poll(() =>
      document.querySelector(`[data-dock-drop-pane="${pane}"][data-dock-drop-zone="${zone}"]`),
    )
    .not.toBeNull();
  await userEvent.pointer({ keys: '[/MouseLeft]' });
  await expect.poll(() => document.querySelector('[data-dock-drag-chip]')).toBeNull();
}

function openWithAgentsShown(options: TwoBrainsAndHomeOptions = {}) {
  return openTwoBrainsAndHome({ p: chatIn('p'), q: chatIn('q'), home: chatIn('home') }, options);
}

test.for([
  { zone: 'start', place: 'to its left', lands: { x: 'editor', y: 'editor' } },
  { zone: 'bottom', place: 'under it', lands: { x: 'editor', y: 'below' } },
  { zone: 'center', place: 'in its place', lands: { x: 'editor', y: 'editor' } },
] as const)(
  'the agent panel dropped on the $zone of the editor sits $place on brain P, on Q and back on P',
  async ({ zone, lands }) => {
    const window = await openWithAgentsShown();
    await paneButton('Agents').click();
    const before = await settledPanes(['editor', 'agents']);
    await dropAgentsOn('editor', before.editor, zone);
    await expect.poll(() => boxOf('agents')?.x).toBe(before.editor.x);
    const dropped = await settledPanes(['editor', 'agents']);
    if (lands.y === 'below')
      expect(dropped.agents.y).toBeGreaterThanOrEqual(dropped.editor.y + dropped.editor.height);
    else {
      expect(dropped.agents.y).toBe(before.editor.y);
      expect(dropped.editor.x).toBeGreaterThanOrEqual(dropped.agents.x + dropped.agents.width);
    }
    if (zone === 'center') expect(dropped.agents.width).toBe(before.editor.width);

    await window.goTo('q');
    await expect.poll(panesOnScreen).toEqual(dropped);
    await window.goTo('p');
    await expect.poll(panesOnScreen).toEqual(dropped);
  },
);

test("the agent panel dropped beside the terminal on brain P sits there on Q, on Home and back on P, and fills the terminal's room where the terminal is closed", async () => {
  const window = await openWithAgentsShown({ terminalsOpenIn: ['p', 'q'] });
  await paneButton('Agents').click();
  const before = await settledPanes(PANES);
  await dropAgentsOn('terminal', before.terminal, 'end');
  await expect.poll(() => boxOf('agents')?.y).toBe(before.terminal.y);
  const onP = await settledPanes(PANES);
  expect(onP.agents.x).toBeGreaterThanOrEqual(onP.terminal.x + onP.terminal.width);
  expect(onP.agents.height).toBe(onP.terminal.height);
  await expect
    .poll(window.reportedPlacement)
    .toMatchObject({ edge: 'bottom', terminal: { edge: 'end' } });

  const withTerminalClosed = {
    editor: onP.editor,
    agents: { ...onP.agents, x: onP.terminal.x, width: onP.editor.width },
  };
  await paneButton('Terminal').click();
  await expect.poll(panesOnScreen).toEqual(withTerminalClosed);
  await paneButton('Terminal').click();
  await expect.poll(panesOnScreen).toEqual(onP);

  await window.goTo('q');
  await expect.poll(panesOnScreen).toEqual(onP);
  await paneButton('Terminal').click();
  await expect.poll(panesOnScreen).toEqual(withTerminalClosed);

  await window.goTo('home');
  await expect
    .poll(panesOnScreen)
    .toMatchObject({ agents: { y: onP.agents.y, height: onP.agents.height } });

  await window.goTo('p');
  await expect.poll(panesOnScreen).toEqual(onP);
});
