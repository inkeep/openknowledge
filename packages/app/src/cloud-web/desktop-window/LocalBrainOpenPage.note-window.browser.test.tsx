import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { localBrain } from '../this-mac-home.test-helper';
import { signedOutThisComputer } from './brain-server-stand-in.test-helper';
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
