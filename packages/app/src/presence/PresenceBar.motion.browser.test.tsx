import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';
import type { FollowTarget } from './use-collaborator-follow';

const follow = vi.hoisted(() => ({ target: null as FollowTarget | null }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activePath: 'roadmap',
    systemProvider: null,
    openDocument: () => {},
    readOnlyDocument: undefined,
  }),
}));
vi.mock('./use-collaborator-follow', () => ({
  useCollaboratorFollow: () => ({ target: follow.target, startFollowing: () => {} }),
}));

withAppStylesheet();

afterEach(() => {
  cleanup();
  follow.target = null;
  vi.restoreAllMocks();
});

function person(principalId: string, name: string, color: string): HumanParticipant {
  return {
    kind: 'human',
    clientId: principalId.length,
    user: { type: 'human', name, color, tabId: `${principalId}-tab`, principalId },
    tabCount: 1,
    currentDoc: 'roadmap',
    lastActiveAt: 100,
  };
}

const sam = person('sam', 'Sam Lee', '#2563eb');
const ada = person('ada', 'Ada Park', '#16a34a');
const priya = person('priya', 'Priya Nair', '#9333ea');
const kim = person('kim', 'Kim Ito', '#0891b2');

function Header({ participants }: { participants: HumanParticipant[] }) {
  return (
    <div className="flex w-96 items-center justify-end gap-1">
      <PresenceBar current={participants} crossDoc={[]} />
      <span data-testid="neighbour" className="h-7 w-0 shrink-0" />
    </div>
  );
}

function avatar(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Follow ${name}` });
}

function box(element: Element): { x: number; y: number; width: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width };
}

async function motionSettled(): Promise<void> {
  await Promise.all(
    document.getAnimations().map((animation) => animation.finished.catch(() => {})),
  );
}

async function preferReducedMotion(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

test('a collaborator who leaves fades out in place and cannot be reached while fading', async () => {
  const view = render(<Header participants={[sam, ada]} />);
  const bar = view.container.querySelector<HTMLElement>('[data-slot="presence-bar"]');
  if (!bar) throw new Error('presence bar not rendered');
  const where = box(avatar('Ada Park'));
  expect(within(bar).getAllByText('A')).toHaveLength(1);

  view.rerender(<Header participants={[sam]} />);

  expect(screen.queryByRole('button', { name: 'Follow Ada Park' })).toBeNull();
  const fading = within(bar).getByText('A');
  expect(box(fading.closest('[style]') ?? fading).x).toBeCloseTo(where.x, 0);
  expect(fading.closest('[inert]')).not.toBeNull();

  await expect.poll(() => within(bar).queryByText('A')).toBeNull();
  expect(avatar('Sam Lee')).toBeTruthy();
});

test('with reduced motion, avatars land in place at full size, and one that leaves fades without shrinking', async () => {
  await preferReducedMotion();
  const view = render(<Header participants={[sam, ada, priya]} />);

  view.rerender(<Header participants={[priya, sam, ada, kim]} />);
  const now = ['Priya Nair', 'Sam Lee', 'Ada Park', 'Kim Ito'].map((name) => box(avatar(name)));
  await motionSettled();
  const settled = ['Priya Nair', 'Sam Lee', 'Ada Park', 'Kim Ito'].map((name) => box(avatar(name)));

  expect(now).toEqual(settled);

  view.rerender(<Header participants={[priya, sam, kim]} />);
  const copy = fadingCopy('A');
  for (const animation of copy.getAnimations()) animation.currentTime = 160;
  expect(Number(getComputedStyle(copy).opacity)).toBeLessThan(1);
  expect(box(copy).width).toBeCloseTo(settled[2].width, 0);
});

function fadingCopy(initial: string): HTMLElement {
  const copy = within(document.querySelector<HTMLElement>('[inert]') ?? document.body)
    .getByText(initial)
    .closest<HTMLElement>('[inert] > *');
  if (!copy) throw new Error(`no fading copy of ${initial}`);
  return copy;
}

function windowRegion(element: Element): string {
  for (let at: Element | null = element; at; at = at.parentElement) {
    const region = getComputedStyle(at).getPropertyValue('-webkit-app-region');
    if (region !== 'none') return region;
  }
  return 'none';
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function inDesktopTitleBar(): void {
  const titleBarRules = document.createElement('style');
  titleBarRules.textContent =
    '[data-test-title-bar]{-webkit-app-region:drag}[data-test-title-bar] button{-webkit-app-region:no-drag}';
  document.head.append(titleBarRules);
  onTestFinished(() => titleBarRules.remove());
}

function TitleBar({ participants }: { participants: HumanParticipant[] }) {
  return (
    <div data-test-title-bar="">
      <Header participants={participants} />
    </div>
  );
}

function drawnOver(face: Element, scope: Element): Element[] {
  return [...scope.querySelectorAll('*')].filter(
    (element) =>
      face.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING &&
      !face.contains(element) &&
      overlaps(element.getBoundingClientRect(), face.getBoundingClientRect()),
  );
}

test('in a desktop title bar, nothing drawn over an avatar returns it to the window drag region, before or while someone leaves', async () => {
  inDesktopTitleBar();
  const view = render(<TitleBar participants={[sam, ada, priya]} />);

  for (const name of ['Sam Lee', 'Ada Park', 'Priya Nair']) {
    for (const element of drawnOver(avatar(name), view.container)) {
      expect(windowRegion(element)).toBe('no-drag');
    }
  }

  view.rerender(<TitleBar participants={[sam, priya]} />);
  const fadingLayer = fadingCopy('A').parentElement;
  if (!fadingLayer) throw new Error('the fading copy has no layer');

  for (const name of ['Sam Lee', 'Priya Nair']) {
    const over = drawnOver(avatar(name), view.container);
    expect(over).toContain(fadingLayer);
    for (const element of over) expect(windowRegion(element)).toBe('no-drag');
  }
});

test('in a desktop title bar, the blank space below the avatars still drags the window while nobody is leaving', async () => {
  inDesktopTitleBar();
  const view = render(<TitleBar participants={[sam, ada, priya]} />);
  const bar = view.container.querySelector<HTMLElement>('[data-slot="presence-bar"]');
  if (!bar) throw new Error('presence bar not rendered');
  const barBox = bar.getBoundingClientRect();
  const avatarsBottom = Math.max(
    ...['Sam Lee', 'Ada Park', 'Priya Nair'].map(
      (name) => avatar(name).getBoundingClientRect().bottom,
    ),
  );
  const strip = new DOMRect(
    barBox.left,
    avatarsBottom,
    barBox.width,
    barBox.bottom - avatarsBottom,
  );
  expect(strip.height).toBeGreaterThan(0);

  const inStrip = [bar, ...bar.querySelectorAll('*')].filter((element) =>
    overlaps(element.getBoundingClientRect(), strip),
  );
  expect(inStrip).toContain(bar);
  for (const element of inStrip) expect(windowRegion(element)).toBe('drag');
});
