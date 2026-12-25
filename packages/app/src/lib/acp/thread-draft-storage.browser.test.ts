import { THREAD_DOCUMENT_PATH } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, renderHook } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { type PinnedPlace, PinnedPlaceContext } from '@/lib/pinned-place';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { removedOpenFile, saveRemovedOpenFile } from './removed-open-files';
import { getAgentThreadClient } from './thread-client';
import {
  adoptDraftLeftInUnsentChat,
  forgetStoredThreadDraft,
  KEPT_THREAD_DRAFTS,
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  THREAD_DRAFT_MAX_AGE_MS,
  threadDraftPlace,
  useThreadDraftAutosave,
} from './thread-draft-storage';

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

function showBrain(): void {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name: 'Atlas',
    folder: null,
  });
  onTestFinished(() => {
    for (const key of Object.keys(localStorage))
      if (key.includes(brainId)) localStorage.removeItem(key);
  });
}

function draft(text: string): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function save(threadId: string, text: string, now: number): void {
  const place =
    threadDraftPlace(threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, draft(text), { now });
}

test('a brain keeps only its most recently saved chat drafts', () => {
  showBrain();
  for (let index = 0; index <= KEPT_THREAD_DRAFTS; index += 1)
    save(`chat-${index}`, `draft ${index}`, 1_000 + index);

  expect(loadStoredThreadDraft(threadDraftPlace('chat-0', getShownBrain()), 2_000)).toBeNull();
  expect(loadStoredThreadDraft(threadDraftPlace('chat-1', getShownBrain()), 2_000)?.doc).toEqual(
    draft('draft 1'),
  );
  expect(
    loadStoredThreadDraft(threadDraftPlace(`chat-${KEPT_THREAD_DRAFTS}`, getShownBrain()), 2_000)
      ?.doc,
  ).toEqual(draft(`draft ${KEPT_THREAD_DRAFTS}`));
});

test('deleting a chat forgets the page taken out of it and keeps the ones taken out of other chats', () => {
  showBrain();
  const deleted =
    threadDraftPlace('chat-deleted', getShownBrain()) ?? expect.unreachable('a brain is shown');
  const kept =
    threadDraftPlace('chat-kept', getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveRemovedOpenFile(kept, 'notes/kept.md');
  saveRemovedOpenFile(deleted, 'notes/deleted.md');
  expect(removedOpenFile(deleted)).toBe('notes/deleted.md');

  forgetStoredThreadDraft(deleted);

  expect(removedOpenFile(deleted)).toBeNull();
  expect(removedOpenFile(kept)).toBe('notes/kept.md');
});

test('a chat draft is restored within the keep period and not after it', () => {
  showBrain();
  save('chat-recent', 'still wanted', 0);

  expect(
    loadStoredThreadDraft(
      threadDraftPlace('chat-recent', getShownBrain()),
      THREAD_DRAFT_MAX_AGE_MS - 1,
    )?.doc,
  ).toEqual(draft('still wanted'));
  expect(
    loadStoredThreadDraft(
      threadDraftPlace('chat-recent', getShownBrain()),
      THREAD_DRAFT_MAX_AGE_MS,
    ),
  ).toBeNull();
});

test('saving a new draft removes drafts abandoned past the keep period', () => {
  showBrain();
  save('chat-abandoned', 'never sent', 0);

  save('chat-new', 'fresh', THREAD_DRAFT_MAX_AGE_MS);

  expect(loadStoredThreadDraft(threadDraftPlace('chat-abandoned', getShownBrain()), 1)).toBeNull();
  expect(
    loadStoredThreadDraft(threadDraftPlace('chat-new', getShownBrain()), THREAD_DRAFT_MAX_AGE_MS)
      ?.doc,
  ).toEqual(draft('fresh'));
});

test("a chat kept for a brain the window left saves its draft under that brain, so the shown brain's next chat cannot take it", () => {
  showBrain();
  const atlas = getShownBrain();
  showBrain();
  const borealis = getShownBrain();
  expect(borealis).not.toBe(atlas);
  const held: PinnedPlace = { live: false, shown: atlas, view: null, brain: null };
  const view = renderHook(
    () => useThreadDraftAutosave('atlas-chat', getAgentThreadClient(atlas, null)),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(PinnedPlaceContext, { value: held }, children),
    },
  );

  act(() => view.result.current({ doc: draft('written in Atlas'), passages: [] }));
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  view.unmount();

  expect(
    adoptDraftLeftInUnsentChat(threadDraftPlace('borealis-next-chat', borealis), {
      getThread: () => null,
    }),
  ).toBeNull();
  expect(loadStoredThreadDraft(threadDraftPlace('atlas-chat', borealis))).toBeNull();
  expect(loadStoredThreadDraft(threadDraftPlace('atlas-chat', atlas))).toEqual({
    doc: draft('written in Atlas'),
    passages: [],
  });
  expect(
    adoptDraftLeftInUnsentChat(
      threadDraftPlace('atlas-next-chat', atlas),
      getAgentThreadClient(atlas, null),
    ),
  ).toEqual({ doc: draft('written in Atlas'), passages: [] });
});

const passage = {
  kind: 'blob',
  data: 'Ship the beta in March.',
  textPayload: true,
  mimeType: 'text/markdown',
  name: 'plan.md (line 4)',
  source: {
    [THREAD_DOCUMENT_PATH]: 'notes/plan.md',
    selection: { kind: 'lines', startLine: 4, endLine: 4 },
  },
  note: 'Check this date',
} as const;

function storeRaw(threadId: string, record: unknown): void {
  const place =
    threadDraftPlace(threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, draft('placeholder'), { now: 1_000 });
  const key = Object.keys(localStorage).find((name) => name.includes(threadId));
  localStorage.setItem(key ?? expect.unreachable('the draft was saved'), JSON.stringify(record));
}

test('a stored passage with a complete selection is restored with its note', () => {
  showBrain();
  storeRaw('chat-passage', { savedAt: 1_000, doc: draft('Look at this'), passages: [passage] });

  expect(loadStoredThreadDraft(threadDraftPlace('chat-passage', getShownBrain()), 2_000)).toEqual({
    doc: draft('Look at this'),
    passages: [passage],
  });
});

test.for([
  ['lines without bounds', { kind: 'lines' }],
  ['lines ending before they start', { kind: 'lines', startLine: 5, endLine: 4 }],
  ['inline without its Markdown', { kind: 'inline' }],
  ['anchor without its Markdown', { kind: 'anchor' }],
  ['an unknown kind', { kind: 'block', markdown: 'Ship the beta in March.' }],
] as const)('a stored passage whose selection is %s is not restored', ([, selection]) => {
  showBrain();
  storeRaw('chat-malformed', {
    savedAt: 1_000,
    doc: draft('Look at this'),
    passages: [{ ...passage, source: { ...passage.source, selection } }],
  });

  expect(
    loadStoredThreadDraft(threadDraftPlace('chat-malformed', getShownBrain()), 2_000),
  ).toBeNull();
});
