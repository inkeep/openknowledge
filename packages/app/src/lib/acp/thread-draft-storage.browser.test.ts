import { THREAD_DOCUMENT_PATH } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, renderHook } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerContext,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { endAccountSession } from '@/lib/data/end-account-session';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { type PinnedPlace, PinnedPlaceContext } from '@/lib/pinned-place';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { cloudAccountRef } from '@/lib/storage-scope';
import { removedOpenFile, saveRemovedOpenFile } from './removed-open-files';
import { getAgentThreadClient } from './thread-client';
import { THREAD_DRAFT_MAX_AGE_MS } from './thread-draft-files';
import {
  adoptDraftLeftInUnsentChat,
  forgetStoredThreadDraft,
  KEPT_THREAD_DRAFTS,
  keepHandedOverThreadDraft,
  loadStoredDraftFiles,
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  type ThreadDraftPlace,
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

const EMPTY: JSONContent = { type: 'doc', content: [] };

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

function pictureOf(characters: number) {
  return {
    kind: 'image',
    mimeType: 'image/png',
    data: 'A'.repeat(characters),
    name: 'map.png',
  } as const;
}

function placeOf(chat: string): ThreadDraftPlace {
  return threadDraftPlace(chat, getShownBrain()) ?? expect.unreachable('a brain is shown');
}

function keep(chat: string, words: string, characters: number, movedFromThreadId?: string): void {
  keepHandedOverThreadDraft(placeOf(chat), {
    doc: words === '' ? EMPTY : draft(words),
    attachments: [pictureOf(characters)],
    movedFromThreadId,
  });
  vi.advanceTimersByTime(60_000);
}

function useFakeDate(): void {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const pictures = (chat: string) => loadStoredDraftFiles(placeOf(chat)).length;

test('the drafts changed last keep their pictures and older ones, of any brain, give theirs up and keep their words', () => {
  useFakeDate();
  showBrain();
  const atlas = getShownBrain();
  keep('only-a-picture', '', 400_000);
  keep('oldest', 'Which platform?', 400_000);
  showBrain();
  keep('older', 'Which gate?', 400_000);
  keep('newer', 'Which seat?', 400_000);
  keep('newest', 'Which train?', 400_000);

  expect(['newest', 'newer', 'older'].map(pictures)).toEqual([1, 1, 1]);
  const oldest = threadDraftPlace('oldest', atlas);
  expect(loadStoredThreadDraft(oldest)?.doc).toEqual(draft('Which platform?'));
  expect(loadStoredDraftFiles(oldest)).toEqual([]);
  expect(loadStoredDraftFiles(threadDraftPlace('only-a-picture', atlas))).toEqual([]);
});

test('a draft that moves to a new chat counts once, so another draft within the limit keeps its picture', () => {
  useFakeDate();
  showBrain();
  keep('unrelated', 'Which platform?', 500_000);
  keep('interrupted', 'Which train?', 600_000);

  keep('replacement', 'Which train?', 600_000, 'interrupted');

  expect(['replacement', 'unrelated', 'interrupted'].map(pictures)).toEqual([1, 1, 0]);
});

test('of pictures that are too many for one draft those that fit are kept, and other drafts keep theirs', () => {
  useFakeDate();
  showBrain();
  keep('older', 'Which gate?', 400_000);

  keepHandedOverThreadDraft(placeOf('newest'), {
    doc: draft('Which train?'),
    attachments: [pictureOf(800_000), pictureOf(800_000)],
  });

  expect(['newest', 'older'].map(pictures)).toEqual([1, 1]);
});

function fillTheBrowsersStore(): void {
  const names: string[] = [];
  onTestFinished(() => {
    for (const name of names) localStorage.removeItem(name);
  });
  for (let size = 1_000_000; size >= 1_000; ) {
    const name = `filler-${names.length}`;
    try {
      localStorage.setItem(name, 'x'.repeat(size));
      names.push(name);
    } catch {
      size = Math.floor(size / 2);
    }
  }
}

test('in a full store, words take the room of the picture unchanged for longest', () => {
  useFakeDate();
  showBrain();
  keep('older', 'Read the error', 50_000);
  keep('newer', 'Which train?', 50_000);
  fillTheBrowsersStore();
  const log = 'line of a log '.repeat(550);

  expect(saveStoredThreadDraft(placeOf('question'), draft(log))).toBe(true);

  expect(loadStoredThreadDraft(placeOf('question'))?.doc).toEqual(draft(log));
  expect(loadStoredThreadDraft(placeOf('older'))?.doc).toEqual(draft('Read the error'));
  expect(['older', 'newer'].map(pictures)).toEqual([0, 1]);
});

test('chat words can reclaim space from a page picture without losing either question', () => {
  useFakeDate();
  showBrain();
  setComposerDraftDoc(draft('Check the map'));
  setComposerContext({ attachments: [pictureOf(50_000)] });
  vi.advanceTimersByTime(60_000);
  keep('newer', 'Which train?', 50_000);
  fillTheBrowsersStore();
  const log = draft('line of a log '.repeat(550));

  expect(saveStoredThreadDraft(placeOf('question'), log)).toBe(true);

  __resetComposerDraftForTests();
  expect(getComposerDraft()).toMatchObject({ doc: draft('Check the map'), attachments: [] });
  expect(loadStoredThreadDraft(placeOf('question'))?.doc).toEqual(log);
  expect(pictures('newer')).toBe(1);
});

test('words below a page take the room of a chat picture, and a new window finds them', () => {
  useFakeDate();
  showBrain();
  keep('chat', 'Which train?', 50_000);
  fillTheBrowsersStore();
  const log = draft('line of a log '.repeat(550));

  setComposerDraftDoc(log);

  __resetComposerDraftForTests();
  sessionStorage.clear();
  expect(getComposerDraft().doc).toEqual(log);
  expect(pictures('chat')).toBe(0);
});

test('saving a page picture leaves a chat picture within its own limit alone', () => {
  useFakeDate();
  showBrain();
  keep('chat', 'Which train?', 800_000);
  setComposerDraftDoc(draft('Check the map'));
  setComposerContext({ attachments: [pictureOf(800_000)] });

  __resetComposerDraftForTests();
  expect(getComposerDraft().attachments).toHaveLength(1);
  expect(pictures('chat')).toBe(1);
});

test('words that fit in no case cost no draft its picture', () => {
  showBrain();
  keepHandedOverThreadDraft(placeOf('chat'), {
    doc: draft('Which train?'),
    attachments: [pictureOf(50_000)],
  });
  fillTheBrowsersStore();

  expect(saveStoredThreadDraft(placeOf('question'), draft('x'.repeat(200_000)))).toBe(false);

  expect(pictures('chat')).toBe(1);
});

test('a picture lives as long as the words beside it, and alone as long as a draft', () => {
  useFakeDate();
  showBrain();
  keep('alone', '', 4);
  keep('with-words', 'Which train?', 4);
  vi.advanceTimersByTime(THREAD_DRAFT_MAX_AGE_MS - 200_000);
  expect(['alone', 'with-words'].map(pictures)).toEqual([1, 1]);
  save('with-words', 'Which train, and when?', Date.now());

  vi.advanceTimersByTime(200_000);

  expect(['alone', 'with-words'].map(pictures)).toEqual([0, 1]);
});

test('a draft with a picture comes back whole after signing out, for its own account alone', async () => {
  const brainId = parseCloudBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  const placeFor = (principal: string): ThreadDraftPlace => ({
    scope: {
      per: 'brain',
      brain: { host: 'cloud', account: cloudAccountRef(principal), brainId },
    },
    threadId: 'chat',
  });
  onTestFinished(() => {
    resetPageAccountForTests();
    forgetStoredThreadDraft(placeFor('reader'));
  });
  bindPageAccount('reader');
  keepHandedOverThreadDraft(placeFor('reader'), {
    doc: draft('See the schedule'),
    attachments: [pictureOf(4)],
  });

  await endAccountSession();

  expect(loadStoredThreadDraft(placeFor('reader'))).toEqual({
    doc: draft('See the schedule'),
    passages: [],
  });
  expect(loadStoredDraftFiles(placeFor('reader'))).toEqual([{ index: 0, part: pictureOf(4) }]);
  expect(loadStoredThreadDraft(placeFor('someone-else'))).toBeNull();
  expect(loadStoredDraftFiles(placeFor('someone-else'))).toEqual([]);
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

test('a stored passage whose selection is malformed is not restored', () => {
  showBrain();
  storeRaw('chat-malformed', {
    savedAt: 1_000,
    doc: draft('Look at this'),
    passages: [{ ...passage, source: { ...passage.source, selection: { kind: 'lines' } } }],
  });

  expect(
    loadStoredThreadDraft(threadDraftPlace('chat-malformed', getShownBrain()), 2_000),
  ).toBeNull();
});
