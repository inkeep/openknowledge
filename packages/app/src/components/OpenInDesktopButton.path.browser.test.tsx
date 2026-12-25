import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { showSoleDocument } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OpenInDesktopButton } from './OpenInDesktopButton';
import { OUTLINE_NAV_EVENT } from './OutlinePanel';

const BRAIN_ID = '11111111-2222-3333-4444-555555555555';

vi.mock('@/lib/cloud-desktop-handoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cloud-desktop-handoff')>();
  return {
    ...actual,
    cloudDesktopHandoffUrl: (
      _origin: string,
      ...rest: Parameters<typeof actual.cloudDesktopHandoffUrl> extends [string, ...infer R]
        ? R
        : never
    ) => actual.cloudDesktopHandoffUrl('https://app.openknowledge.com', ...rest),
  };
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

function renderFor(documentPath: string, brainId: string | null = BRAIN_ID): void {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  const hashBefore = window.location.hash;
  onTestFinished(() => {
    meta.remove();
    window.history.replaceState(null, '', `${window.location.pathname}${hashBefore}`);
  });
  setBrowserBrainId(brainId);
  renderWithI18n(<OpenInDesktopButton doc={documentPath} />);
}

function linkedHeading(): string | null {
  const href = screen.getByRole('link', { name: 'Open in Desktop' }).getAttribute('href') ?? '';
  return new URL(href).searchParams.get('anchor');
}

test('links a same-stem owner by its listed file path, not its name plus an extension', () => {
  onTestFinished(showSoleDocument(storedDocumentPath('foo.mdx')));
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${hashFromDocPath(storedDocumentPath('foo.mdx'), 'intro')}`,
  );
  renderFor('foo.mdx');
  const href = new URL(
    screen.getByRole('link', { name: 'Open in Desktop' }).getAttribute('href') ?? '',
  );
  expect(href.searchParams.get('path')).toBe('foo.mdx');
  expect(href.searchParams.get('anchor')).toBe('intro');
});

test('offers no link for a page the brain does not list at a file path', () => {
  onTestFinished(showSoleDocument(storedDocumentPath('notes.md')));
  renderFor('drafts/unlisted');
  expect(screen.queryByRole('link', { name: 'Open in Desktop' })).toBeNull();
});

test('the link follows the heading the person is at, however they reach the link', async () => {
  const path = storedDocumentPath('foo.mdx');
  onTestFinished(showSoleDocument(path));
  const goTo = (heading: string) =>
    pushHashWithoutNavigation(hashFromDocPath(path, heading), 'permanent');
  goTo('intro');
  renderFor('foo.mdx');
  const link = screen.getByRole('link', { name: 'Open in Desktop' });
  let headingInMenu: string | null = null;
  const onMenu = (event: Event) => {
    event.preventDefault();
    headingInMenu = linkedHeading();
  };
  window.addEventListener('contextmenu', onMenu);
  onTestFinished(() => window.removeEventListener('contextmenu', onMenu));
  expect(linkedHeading()).toBe('intro');

  act(() => {
    goTo('picked-in-outline');
    window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT));
  });
  expect(linkedHeading()).toBe('picked-in-outline');

  goTo('scrolled-to');
  expect(linkedHeading()).toBe('picked-in-outline');
  await userEvent.click(link, { button: 'right' });
  expect(headingInMenu).toBe('scrolled-to');

  const before = document.createElement('button');
  document.body.prepend(before);
  onTestFinished(() => before.remove());
  before.focus();
  goTo('scrolled-further');
  await userEvent.tab();
  expect(document.activeElement).toBe(link);
  expect(linkedHeading()).toBe('scrolled-further');
});

test('the link appears once the brain id arrives, under a name shown on focus', async () => {
  onTestFinished(showSoleDocument(storedDocumentPath('notes.md')));
  renderFor('notes.md', null);
  expect(screen.queryByRole('link', { name: 'Open in Desktop' })).toBeNull();

  act(() => setBrowserBrainId(BRAIN_ID));

  const link = screen.getByRole('link', { name: 'Open in Desktop' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  await userEvent.tab();
  expect(link).toHaveFocus();
  expect((await screen.findByRole('tooltip')).textContent).toBe('Open in Desktop');
});

test('a phone, where the desktop app cannot open, is offered no link', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile',
  );
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('iPhone');
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  onTestFinished(showSoleDocument(storedDocumentPath('notes.md')));

  renderFor('notes.md');

  expect(screen.queryByRole('link', { name: 'Open in Desktop' })).toBeNull();
});
