import { CC1_CONTRACT_VERSION, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import {
  type BrainOpenAnswer,
  type BrainOpenFailure,
  MOVE_TO_CLOUD_ENDED,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getPageListCache } from '@/editor/page-list-cache';
import { pushRoute } from '@/lib/app-route';
import { queryClient } from '@/lib/data/query-client';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window.test-helper';

const BRAIN_ID = DeviceBrainIdSchema.parse('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
const MISSING_FOLDER = '/Volumes/Archive/Atlas';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

async function openNoteOf(reason: string, failure: BrainOpenFailure) {
  const window = await openDesktopWindow({
    windowKind: 'note',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: BRAIN_ID },
      destination: { kind: 'doc', path: storedDocumentPath('notes/plan.md') },
    },
    answers: { open: () => ({ kind: 'failed', failure }) },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain(BRAIN_ID, 'Atlas', {
            folder: MISSING_FOLDER,
            availability: { kind: 'unavailable', reason },
          }),
        ],
        nextCursor: null,
      }));
    },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  return window;
}

function offeredActions() {
  return [...document.querySelectorAll('main button, main a')].map((action) => action.textContent);
}

test.each<{
  reason: string;
  failure: BrainOpenFailure;
  heading: string;
  actions: readonly string[];
}>([
  {
    reason: 'folder-missing',
    failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
    heading: "Couldn't find the folder for Atlas",
    actions: ['Try again', 'Go to Home', 'Report a bug'],
  },
  {
    reason: 'damaged',
    failure: { kind: 'cannot-open', unopenableCause: 'damaged', message: 'Damaged' },
    heading: "Couldn't open Atlas",
    actions: ['Go to Home', 'Report a bug'],
  },
  {
    reason: 'newer-version',
    failure: { kind: 'cannot-open', unopenableCause: 'newer-version', message: 'Newer' },
    heading: "Couldn't open Atlas",
    actions: ['Go to Home', 'Report a bug'],
  },
])(
  "a note's window whose brain cannot open because of $reason offers no Delete brain, which only a main window can carry out",
  async ({ reason, failure, heading, actions }) => {
    await openNoteOf(reason, failure);

    await expect.element(page.getByRole('heading', { name: heading })).toBeVisible();
    expect(offeredActions()).toEqual(actions);
  },
);

test("Home in a note's window offers no Delete brain on the brain that cannot open", async () => {
  const window = await openNoteOf('folder-missing', {
    kind: 'folder-not-found',
    folder: MISSING_FOLDER,
  });
  await page.getByRole('link', { name: 'Go to Home' }).click();
  await window.shownAt('/this-device/');

  await page.getByRole('button', { name: 'More actions for Atlas' }).click();

  await expect.element(page.getByRole('menuitem', { name: 'Copy path' })).toBeVisible();
  expect(page.getByRole('menuitem').elements()).toHaveLength(1);
});

test.each([
  ['says that the brain is moving', 'waits'],
  ['still asks for its brain', 'asks'],
])("a note's window that %s shows its page once a failed move has ended", async (_, when) => {
  const path = storedDocumentPath('garden.md');
  const brain = { documents: [path], WebSocket: brainDocumentSocket(() => 'Two roses.') };
  serveBrainToThePage(brain);
  const moving = Promise.withResolvers<BrainOpenAnswer>();
  const stillMoving = () =>
    moving.resolve({
      kind: 'failed',
      failure: {
        kind: 'moved-to-cloud',
        conversion: { state: 'converting', projectUrl: 'https://cloud.example/brains/1' },
      },
    });
  const open = vi
    .fn<() => Promise<BrainOpenAnswer>>()
    .mockReturnValueOnce(moving.promise)
    .mockResolvedValue({ kind: 'ready', origin: BRAIN_SERVER });
  await openDesktopWindow({
    windowKind: 'note',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: BRAIN_ID },
      destination: { kind: 'doc', path },
    },
    answers: { open },
    prepare: (endpoint) => signedOutThisComputer(endpoint, brain),
  });
  const notice = page.getByText('This brain is moving to the cloud', { exact: true });
  if (when === 'waits') {
    stillMoving();
    await expect.element(notice).toBeVisible();
  } else await expect.poll(() => open).toHaveBeenCalled();

  window.dispatchEvent(new CustomEvent(MOVE_TO_CLOUD_ENDED, { detail: { brainId: BRAIN_ID } }));
  stillMoving();

  await expect.element(page.getByText('Two roses.', { exact: true })).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
});

test('Back and Forward visit the same pages while a note is deleted and after it returns', async () => {
  const path = storedDocumentPath('orchard.md');
  const first = storedDocumentPath('garden.md');
  const brain = {
    documents: [first, path],
    WebSocket: brainDocumentSocket((name) => (name === first ? 'Two roses.' : 'Three trees.')),
  };
  serveBrainToThePage(brain);
  const desktop = await openDesktopWindow({
    windowKind: 'note',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: BRAIN_ID },
      destination: { kind: 'doc', path: first },
    },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: (endpoint) => signedOutThisComputer(endpoint, brain),
  });
  const garden = page.getByText('Two roses.', { exact: true });
  await expect.element(garden).toBeVisible();
  const breadcrumb = page.getByText('garden', { exact: true });
  await expect.element(breadcrumb).toBeVisible();
  pushRoute('#/orchard.md');
  const text = page.getByText('Three trees.', { exact: true });
  await expect.element(text).toBeVisible();
  const provider = window.__activeProvider ?? expect.unreachable('no open note');
  const { providerMap } = provider.configuration.websocketProvider.configuration;
  brain.documents = [first];
  provider.permissionDeniedHandler('doc-deleted');

  const heading = page.getByRole('heading', { name: 'This document was deleted' });
  await expect.element(heading).toHaveFocus();
  const notice = heading.element();
  await expect.poll(() => getPageListCache()?.pages.has(path)).toBe(false);
  expect(document.activeElement).toBe(notice);
  expect(window.__activeProvider).toBeNull();

  const editor = page.getByRole('textbox', { name: 'Page content' });
  desktop.router.history.back();
  await expect.element(garden).toBeVisible();
  await expect.element(editor).toHaveFocus();
  expect(editor.element().textContent).toContain('Two roses.');
  desktop.router.history.forward();
  await expect.element(heading).toHaveFocus();
  await expect.element(breadcrumb).not.toBeInTheDocument();

  brain.documents = [first, path];
  const system = [...providerMap.values()].find((p) => p.configuration.name === SYSTEM_DOC_NAME);
  if (!system) throw new Error('No connection for file changes');
  system.receiveStateless(JSON.stringify({ v: CC1_CONTRACT_VERSION, ch: 'files', seq: 1 }));
  await expect.element(text).toBeVisible();
  await expect.element(editor).toHaveFocus();

  desktop.router.history.back();
  await expect.element(garden).toBeVisible();
  desktop.router.history.forward();
  await expect.element(text).toBeVisible();
});
