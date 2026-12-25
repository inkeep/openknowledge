import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { fireEvent } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { DESKTOP_WINDOW_PLATFORM } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { accessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { requestTerminalCommandLaunch } from './handoff/terminal-launch-events';
import { paneButton, paneUnit } from './pane-window.test-helper';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const signInChat: ThreadInfo = {
  threadId: 'sign-in-chat',
  agent: { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
  title: 'Weekly notes',
  status: 'auth_required',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: 0,
  archived: false,
};

const announcement = 'Opened a terminal to sign in to Claude';
const MOVED = /^Moved .+ to position \d of \d$/;
const ANNOUNCED_WITHIN_MS = 5_000;

const exposed = (element: HTMLElement): boolean =>
  element.closest('[inert]') === null && element.checkVisibility();

async function heardText(): Promise<string[]> {
  const nodes = await accessibilityNodes();
  return nodes
    .filter((node) => node.ignored !== true && node.role?.value === 'StaticText')
    .map((node) => String(node.name?.value ?? ''));
}

function signInInTerminal() {
  requestTerminalCommandLaunch({
    command: { executable: 'claude', args: ['/login'] },
    label: 'Log in',
    signInThreadId: signInChat.threadId,
  });
}

function dockAnnouncer(): HTMLElement {
  const announcer = paneUnit('terminal').querySelector<HTMLElement>(
    '[data-testid="terminal-reorder-announcer"]',
  );
  if (announcer === null) throw new Error('The terminal dock has no announcer');
  return announcer;
}

function terminalTabs(): HTMLElement[] {
  return [...paneUnit('terminal').querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]')];
}

function selectedTabPlace(): { tab: string; place: number } {
  const place = terminalTabs().findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
  const tab = terminalTabs()[place]?.dataset.tabId;
  if (tab === undefined) throw new Error('No terminal tab is selected');
  return { tab, place };
}

async function focusShownTerminal(): Promise<Element> {
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const shown = input.element();
  await expect
    .poll(() => {
      shown.focus();
      return document.activeElement;
    })
    .toBe(shown);
  return shown;
}

function moveSelectedTab(focused: Element, key: 'ArrowLeft' | 'ArrowRight', times: number) {
  const modifier = DESKTOP_WINDOW_PLATFORM === 'darwin' ? { metaKey: true } : { ctrlKey: true };
  for (let press = 0; press < times; press += 1)
    fireEvent.keyDown(focused, { key, shiftKey: true, ...modifier });
}

test('each terminal opened to sign in, and where the keyboard moved a tab, is announced once and in turn from outside the agent panel', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers();
  await openBrainWindow({
    terminal,
    viewport: { width: 1600, height: 900 },
    documents: ['note.md'],
    threads: [signInChat],
  });
  const agents = paneButton('Agents');
  if (agents.element().getAttribute('aria-pressed') !== 'true') await agents.click();
  await expect.element(page.getByRole('tab', { name: /^Weekly notes\b/ })).toBeVisible();
  const regions = recordLiveRegions();
  const announced: string[] = [];
  const announcements = () => {
    const announcer = dockAnnouncer();
    return regions()
      .filter((event) => event.kind === 'write' && event.element === announcer)
      .map((event) => event.state.text);
  };
  const spoken = () => announcements().filter((text) => text !== '');
  const expectAnnounced = async (...texts: readonly unknown[]) => {
    const before = announced.length;
    await expect
      .poll(() => spoken().length, { timeout: ANNOUNCED_WITHIN_MS })
      .toBe(before + texts.length);
    const heard = spoken();
    expect(heard.slice(0, before)).toEqual(announced);
    expect(heard.slice(before)).toEqual(texts);
    expect(announcements()).toEqual(heard.flatMap((text) => ['', text]));
    announced.push(...heard.slice(before));
  };
  const expectHeardOutsideAgents = async (since = 0) => {
    await expect.poll(heardText, { timeout: ANNOUNCED_WITHIN_MS }).toContain(announcement);
    const announcer = dockAnnouncer();
    expect(arrivalOf(regions().slice(since), announcer, announcement)).toBe(AFTER_EMPTY_FRAME);
    expect(announcer.getAttribute('aria-live')).toBe('polite');
    expect(paneUnit('agents').contains(announcer)).toBe(false);
  };

  signInInTerminal();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await expectAnnounced(announcement);
  await expectHeardOutsideAgents();
  expect(exposed(paneUnit('agents'))).toBe(true);

  await page.viewport(700, 900);
  await agents.click();
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  const tabs = page.elementLocator(paneUnit('terminal')).getByRole('tab', { includeHidden: true });
  const beforeNarrowSignIn = regions().length;
  signInInTerminal();
  await expect.element(tabs, { interval: 5 }).toHaveLength(2);
  signInInTerminal();
  await expect.element(tabs).toHaveLength(3);
  await expectAnnounced(announcement, announcement);
  await expectHeardOutsideAgents(beforeNarrowSignIn);
  expect(exposed(paneUnit('agents'))).toBe(false);

  const { tab: moving, place } = selectedTabPlace();
  expect(place).toBe(2);
  moveSelectedTab(await focusShownTerminal(), 'ArrowLeft', 2);
  await expect.poll(selectedTabPlace).toEqual({ tab: moving, place: 0 });
  await expectAnnounced(expect.stringMatching(/^Moved .+ to position 1 of 3$/));

  moveSelectedTab(await focusShownTerminal(), 'ArrowRight', 1);
  signInInTerminal();
  await expect.element(tabs).toHaveLength(4);
  expect(terminalTabs()[1]?.dataset.tabId).toBe(moving);
  await expect
    .poll(() => spoken().length, { timeout: ANNOUNCED_WITHIN_MS })
    .toBe(announced.length + 2);
  const moved = spoken().filter((text) => MOVED.test(text))[1] ?? '';
  const inEitherTurn = spoken().at(-1) === moved ? [announcement, moved] : [moved, announcement];
  await expectAnnounced(...inEitherTurn);
  expect(moved).toMatch(/to position 2 of \d$/);
  expect(arrivalOf(regions(), dockAnnouncer(), moved)).toBe(AFTER_EMPTY_FRAME);

  signInInTerminal();
  await expectAnnounced(announcement);
  await expect.poll(() => requests.create.length).toBe(5);
});
