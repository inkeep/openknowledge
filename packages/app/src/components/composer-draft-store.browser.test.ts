import type { JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import {
  __resetComposerDraftForTests,
  clearComposerDraft,
  getComposerDraft,
  sentComposerDraft,
  setComposerDismissed,
  setComposerDraftDoc,
  subscribeComposerDraft,
} from './composer-draft-store';

const DRAFT_KEY = 'ok-ask-ai-draft-v2';

function doc(...inline: JSONContent[]): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: inline }] };
}
function text(value: string): JSONContent {
  return { type: 'text', text: value };
}
function mention(path: string, label = path): JSONContent {
  return { type: 'composerMention', attrs: { path, label } };
}

function openWindow() {
  let session: Record<string, string> = {};
  return {
    load<T>(work: () => T): T {
      sessionStorage.clear();
      for (const [name, value] of Object.entries(session)) sessionStorage.setItem(name, value);
      __resetComposerDraftForTests();
      const result = work();
      session = { ...sessionStorage };
      return result;
    },
  };
}

afterEach(() => {
  __resetComposerDraftForTests();
  localStorage.clear();
  sessionStorage.clear();
});

describe('the Ask AI draft while signed out', () => {
  test('starts empty', () => {
    expect(getComposerDraft().doc).toBeNull();
    expect(getComposerDraft().dismissed).toBe(false);
  });

  test('a write in one placement is readable by the other (shared draft)', () => {
    const d = doc(text('condense my AGENTS.md'));
    setComposerDraftDoc(d);
    expect(getComposerDraft().doc).toEqual(d);
  });

  test('a mention chip in the draft round-trips as a node (not literal @path text)', () => {
    const d = doc(text('summarize '), mention('notes.md', 'Notes'));
    setComposerDraftDoc(d);
    const read = getComposerDraft().doc;
    const inline = (read?.content?.[0]?.content ?? []) as JSONContent[];
    expect(inline.some((node) => node.type === 'composerMention')).toBe(true);
    expect(inline.find((node) => node.type === 'composerMention')?.attrs?.path).toBe('notes.md');
  });

  test('persists the draft doc to localStorage for reload survival', () => {
    const d = doc(text('research flightless birds'));
    setComposerDraftDoc(d);
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toEqual(d);
    __resetComposerDraftForTests();
    expect(getComposerDraft().doc).toEqual(d);
  });

  test('an empty/idle doc clears the draft rather than persisting a blank paragraph', () => {
    setComposerDraftDoc(doc(text('draft a spec')));
    setComposerDraftDoc({ type: 'doc', content: [{ type: 'paragraph' }] });
    expect(getComposerDraft().doc).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  test('a corrupt persisted value is ignored (falls back to empty)', () => {
    localStorage.setItem(DRAFT_KEY, '{ not valid json');
    __resetComposerDraftForTests();
    expect(getComposerDraft().doc).toBeNull();
  });

  test('clearing the draft empties it and removes the persisted value', () => {
    setComposerDraftDoc(doc(text('draft a spec')));
    clearComposerDraft();
    expect(getComposerDraft().doc).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  test.each([
    ['its sent prompt is cleared', () => clearComposerDraft()],
    ['its box is emptied', () => setComposerDraftDoc(doc())],
  ])('a newer draft saved by another window stays when %s', (_, empty) => {
    setComposerDraftDoc(doc(text('summarize the plan')));
    const newer = doc(text('compare the two budgets'));
    localStorage.setItem(DRAFT_KEY, JSON.stringify(newer));

    empty();
    clearComposerDraft();

    expect(getComposerDraft().doc).toBeNull();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toEqual(newer);
  });

  test('two windows each bring back their own unsent prompt after a reload, and a new window starts with the last one typed', () => {
    const [one, other] = [openWindow(), openWindow()];
    const first = doc(text('summarize the plan'));
    const second = doc(text('compare the two budgets'));
    one.load(() => setComposerDraftDoc(first));
    other.load(() => setComposerDraftDoc(second));

    expect(one.load(() => getComposerDraft().doc)).toEqual(first);
    expect(other.load(() => getComposerDraft().doc)).toEqual(second);
    expect(openWindow().load(() => getComposerDraft().doc)).toEqual(second);
  });

  test('a sent prompt does not come back after a reload, and the other window keeps its own', () => {
    const [one, other] = [openWindow(), openWindow()];
    const first = doc(text('summarize the plan'));
    const sent = doc(text('compare the two budgets'));
    one.load(() => setComposerDraftDoc(first));
    other.load(() => {
      setComposerDraftDoc(sent);
      sentComposerDraft(sent).clear();
    });

    expect(other.load(() => getComposerDraft().doc)).toBeNull();
    expect(one.load(() => getComposerDraft().doc)).toEqual(first);
  });

  const stored = doc(text('summarize the plan'));
  test.each([
    { did: 'showed a draft it did not type', stored, work: getComposerDraft, keeps: stored },
    { did: 'showed an empty box', stored: null, work: getComposerDraft, keeps: null },
    { did: 'emptied its box', stored, work: () => setComposerDraftDoc(doc()), keeps: null },
    {
      did: 'sent its prompt',
      stored,
      work: () => sentComposerDraft(getComposerDraft().doc).clear(),
      keeps: null,
    },
  ])(
    'a window that $did comes back the same after a reload, though another window typed since',
    ({ stored, work, keeps }) => {
      if (stored !== null) localStorage.setItem(DRAFT_KEY, JSON.stringify(stored));
      const [one, other] = [openWindow(), openWindow()];
      const newer = doc(text('compare the two budgets'));
      one.load<unknown>(work);
      other.load(() => setComposerDraftDoc(newer));

      expect(one.load(() => getComposerDraft().doc)).toEqual(keeps);
      expect(openWindow().load(() => getComposerDraft().doc)).toEqual(newer);
    },
  );

  test('notifies subscribers on every set, and not after unsubscribe', () => {
    let notifications = 0;
    const unsubscribe = subscribeComposerDraft(() => {
      notifications += 1;
    });
    setComposerDraftDoc(doc(text('a')));
    setComposerDraftDoc(doc(text('b')));
    unsubscribe();
    setComposerDraftDoc(doc(text('c')));
    expect(notifications).toBe(2);
  });

  test('dismissed is a separate latch from the draft doc', () => {
    const d = doc(text('keep me'));
    setComposerDraftDoc(d);
    setComposerDismissed(true);
    expect(getComposerDraft()).toMatchObject({ doc: d, dismissed: true });
    setComposerDismissed(false);
    expect(getComposerDraft().dismissed).toBe(false);
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toEqual(d);
  });
});
