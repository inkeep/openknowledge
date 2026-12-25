import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { AppHeader } from '@/components/AppHeader';
import { AGENT_PRESENCE_STALE_MS } from '@/lib/agent-presence';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const context = vi.hoisted(() => ({
  systemProvider: null as unknown,
  activePath: 'notes.md' as string | null,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeTarget: { kind: 'doc' },
    activeProvider: null,
    openDocument: () => {},
    readOnlyDocument: undefined,
    ...context,
  }),
}));

let awareness: Awareness;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const document = new Y.Doc();
  awareness = new Awareness(document);
  context.systemProvider = { document, awareness, on: () => {}, off: () => {} };
  onTestFinished(() => {
    context.activePath = 'notes.md';
    awareness.destroy();
    document.destroy();
    vi.useRealTimers();
  });
});

function anAgentWrites(): void {
  const entry: AgentPresenceEntry = {
    displayName: 'Claude',
    icon: 'claude',
    color: '#d97757',
    currentDoc: 'notes.md',
    mode: 'idle',
    ts: Date.now(),
  };
  awareness.setLocalStateField('agentPresence', { 'agent-1': entry });
}

function theAgentGoesQuiet(): void {
  vi.advanceTimersByTime(AGENT_PRESENCE_STALE_MS + 1_000);
}

function openHeader(width: number) {
  const frame = document.createElement('div');
  frame.style.width = `${width}px`;
  document.body.append(frame);
  const view = renderWithI18n(<AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />, {
    container: frame,
  });
  const close = () => {
    view.unmount();
    frame.remove();
  };
  onTestFinished(close);
  return close;
}

const header = page.getByRole('banner', { name: 'Application' });
const more = page.getByRole('button', { name: 'More actions' });
const menu = page.getByRole('dialog', { name: 'More actions' });
const avatar = page.getByRole('button', { name: 'Follow Claude' });
const settings = { name: 'Settings', exact: true };

let narrowestWidth: number | undefined;

async function narrowestWidthWithoutFolding(): Promise<number> {
  if (narrowestWidth !== undefined) return narrowestWidth;
  await document.fonts.ready;
  let folds = 150;
  let fits = 1_280;
  while (fits - folds > 1) {
    const width = Math.floor((folds + fits) / 2);
    const close = openHeader(width);
    if (more.query() === null) fits = width;
    else folds = width;
    close();
  }
  narrowestWidth = fits;
  return fits;
}

async function headerFoldedByAnAvatar(): Promise<void> {
  openHeader(await narrowestWidthWithoutFolding());
  await expect.element(header.getByRole('button', settings)).toBeVisible();
  anAgentWrites();
  await expect.element(more).toBeVisible();
  await expect.element(header.getByRole('button', settings)).not.toBeInTheDocument();
}

test('when the avatar that folded the header expires, its actions return and take the focus "More actions" had', async () => {
  await headerFoldedByAnAvatar();
  more.element().focus();

  theAgentGoesQuiet();

  await expect.element(more).not.toBeInTheDocument();
  await expect.element(avatar).not.toBeInTheDocument();
  await expect.element(header.getByRole('button', settings)).toHaveFocus();
});

test('when the avatar expires with the menu open, the menu and its focus stay until you close it', async () => {
  await headerFoldedByAnAvatar();
  await more.click();
  await expect.element(menu.getByRole('button', { name: 'Follow Claude' })).toBeVisible();
  await more.click();
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(more).toBeVisible();
  more.element().focus();
  await userEvent.keyboard('{Enter}');
  const inMenu = menu.getByRole('button', settings);
  await expect.element(inMenu).toBeVisible();
  inMenu.element().focus();
  const tooltip = page.getByRole('tooltip', { name: 'Settings' });
  await expect.element(tooltip).toBeVisible();

  anAgentWrites();
  await expect.element(menu.getByRole('button', { name: 'Follow Claude' })).toBeVisible();
  theAgentGoesQuiet();

  await expect.element(avatar).not.toBeInTheDocument();
  await expect.element(inMenu).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(tooltip).not.toBeInTheDocument();
  await expect.element(menu).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(more).not.toBeInTheDocument();
  await expect.element(header.getByRole('button', settings)).toHaveFocus();
});

test('when the header stays too narrow after the avatar expires, "More actions" keeps focus and opens without the avatar', async () => {
  openHeader((await narrowestWidthWithoutFolding()) - 1);
  anAgentWrites();
  await more.click();
  await expect.element(avatar).toBeVisible();
  await more.click();
  await expect.element(menu).not.toBeInTheDocument();
  more.element().focus();

  theAgentGoesQuiet();
  await expect.element(more).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  await expect.element(menu.getByRole('button', settings)).toBeVisible();
  await expect.element(avatar).not.toBeInTheDocument();
});

test('when the avatar expires while you write outside the header, your focus stays where it is', async () => {
  renderWithI18n(<textarea aria-label="Page" />);
  await headerFoldedByAnAvatar();
  const writing = page.getByRole('textbox', { name: 'Page' });
  await writing.click();

  theAgentGoesQuiet();

  await expect.element(header.getByRole('button', settings)).toBeVisible();
  await expect.element(writing).toHaveFocus();
});

test('an agent that writes can be followed from the header while you have no page open', async () => {
  context.activePath = null;
  openHeader(1_280);

  anAgentWrites();

  await expect.element(avatar).toBeVisible();
});
