import type { JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { readComposerDoc } from '@/editor/composer-mention/composer-doc';
import {
  __resetComposerDraftForTests,
  clearComposerDraft,
  getComposerDraft,
  promptIsOnItsWay,
  sentComposerDraft,
  setComposerDismissed,
  setComposerDraftAgent,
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
function paragraphs(...lines: string[]): JSONContent {
  return { type: 'doc', content: lines.flatMap((line) => doc(text(line)).content ?? []) };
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
      sentComposerDraft(sent).delivered();
    });

    expect(other.load(() => getComposerDraft().doc)).toBeNull();
    expect(one.load(() => getComposerDraft().doc)).toEqual(first);
  });

  test('a prompt on its way stays stored as the draft it was, with no sign of the send, so a reload brings it back unsent', () => {
    const words = 'summarize the plan';
    const window = openWindow();
    window.load(() => {
      setComposerDraftDoc(doc(text(words)));
      const stores = () => [{ ...localStorage }, { ...sessionStorage }];
      const before = stores();
      sentComposerDraft(getComposerDraft().doc, { words });
      expect(promptIsOnItsWay(words)).toBe(true);
      expect(stores()).toEqual(before);
    });

    expect(window.load(() => getComposerDraft().doc)).toEqual(doc(text(words)));
  });

  test.each([
    {
      lines: ['test'],
      typed: ['update the latest notes'],
      left: ['test', 'update the latest notes'],
    },
    { lines: ['test'], typed: ['test the notes'], left: ['test', 'test the notes'] },
    { lines: ['test'], typed: ['update the notes', 'test'], left: ['update the notes', 'test'] },
    {
      lines: ['if ready:', '    run()'],
      typed: ['if ready:', 'run()'],
      left: ['if ready:', '    run()', 'if ready:', 'run()'],
    },
  ])(
    'a prompt that could not be sent comes back unless it still stands there as whole paragraphs: $left',
    ({ lines, typed, left }) => {
      const sent = paragraphs(...lines);
      setComposerDraftDoc(sent);
      const prompt = sentComposerDraft(sent, { words: lines.join('\n') });
      setComposerDraftDoc(paragraphs(...typed));

      prompt.failed();

      expect(getComposerDraft().doc).toEqual(paragraphs(...left));
    },
  );

  test('a prompt given back to a closed box is gone again once a second try has sent it', () => {
    const [words, newer] = ['summarize the plan', 'compare the two budgets'];
    setComposerDraftDoc(paragraphs(words));
    const prompt = sentComposerDraft(paragraphs(words), { words });
    setComposerDraftDoc(paragraphs(newer));
    prompt.failed();
    expect(getComposerDraft().doc).toEqual(paragraphs(words, newer));

    prompt.delivered();

    expect(getComposerDraft().doc).toEqual(paragraphs(newer));
  });

  test('the second of two returned prompts is gone too when it is the first to go out', () => {
    const [first, second] = ['summarize the plan', 'compare the two budgets'];
    const one = sentComposerDraft(paragraphs(first), { words: first });
    const two = sentComposerDraft(paragraphs(second), { words: second });
    one.failed();
    two.failed();
    expect(getComposerDraft().doc).toEqual(paragraphs(first, second));
    two.retry();
    two.delivered();
    expect(getComposerDraft().doc).toEqual(paragraphs(first));
  });

  test('words added on a new line of a returned prompt are all that stays once a second try has sent it', () => {
    const [words, newer] = ['summarize the plan', 'compare the two budgets'];
    const prompt = sentComposerDraft(paragraphs(words), { words });
    prompt.failed();
    setComposerDraftDoc(doc(text(words), { type: 'hardBreak' }, text(newer)));
    prompt.retry();
    prompt.delivered();
    expect(getComposerDraft().doc).toEqual(paragraphs(newer));
  });

  test('a prompt that its other place refuses comes back as a draft', () => {
    const sent = doc(text('Summarize this week'));
    const refused = { read: () => ({ doc: null, isOpen: true }), write: () => false };
    sentComposerDraft(sent, { words: 'Summarize this week', elsewhere: refused }).failed();
    expect(getComposerDraft().doc).toEqual(sent);
  });

  test('newer words below a prompt can be sent during its first try, and wait during a second one', () => {
    const sent = sentComposerDraft(doc(text('Review '), mention('plan.md'), text(' ')), {
      words: 'Review @plan.md',
    });
    const both = 'Review @plan.md \nPrepare the agenda';
    expect(promptIsOnItsWay(both)).toBe(false);
    sent.failed();
    sent.retry();
    expect(promptIsOnItsWay(both)).toBe(true);
  });

  test('a prompt that waits for an agent does not go out alone once words were added below it', () => {
    setComposerDraftDoc(doc(text('Summarize this week')));
    const waiting = sentComposerDraft(getComposerDraft().doc, {
      words: 'Summarize this week',
    }).parking(
      () => {},
      () => {},
    );
    waiting.parked();
    setComposerDraftDoc(paragraphs('Summarize this week', 'Prepare the agenda'));
    expect(waiting.resume()).toBe(false);
  });

  test('a prompt and a newer one that holds its words are never on their way together', () => {
    const [first, both] = ['Summarize this week', 'Summarize this week\nPrepare the agenda'];
    const one = sentComposerDraft(paragraphs(first), { words: first });
    one.failed();
    const two = sentComposerDraft(paragraphs(first, 'Prepare the agenda'), { words: both });
    expect(one.retry()).toBe(false);
    two.failed();
    expect(one.retry()).toBe(true);
    expect(two.retry()).toBe(false);
  });

  test('a returned prompt does not go out again once other words replaced it', () => {
    const sent = sentComposerDraft(paragraphs('Summarize this week'), {
      words: 'Summarize this week',
    });
    sent.failed();
    expect(getComposerDraft().doc).toEqual(paragraphs('Summarize this week'));
    setComposerDraftDoc(paragraphs('Prepare the agenda'));
    expect(sent.resume()).toBe(false);
  });

  test.each([
    {
      how: 'stays in a new text that has the same line, and does not start again with the terminal',
      sent: paragraphs('npm test'),
      draft: paragraphs('Explain these commands', 'npm test', 'npm run build'),
      startsAgain: false,
      left: paragraphs('Explain these commands', 'npm test', 'npm run build'),
    },
    {
      how: 'leaves what was added below it',
      sent: paragraphs('npm test'),
      draft: paragraphs('npm test', 'npm run build'),
      startsAgain: true,
      left: paragraphs('npm run build'),
    },
    {
      how: 'leaves what was typed on its empty last line',
      sent: doc(text('npm test'), { type: 'hardBreak' }),
      draft: doc(text('npm test'), { type: 'hardBreak' }, text('npm run build')),
      startsAgain: true,
      left: paragraphs('npm run build'),
    },
    {
      how: 'is gone with the empty line below it',
      sent: paragraphs('npm test'),
      draft: {
        type: 'doc',
        content: [...(doc(text('npm test')).content ?? []), { type: 'paragraph' }],
      },
      startsAgain: true,
      left: null,
    },
  ])(
    'a prompt that failed in its box and goes out at the second try $how',
    ({ sent, draft, startsAgain, left }) => {
      setComposerDraftDoc(sent);
      const prompt = sentComposerDraft(getComposerDraft().doc, { words: 'npm test' });
      prompt.failed();
      setComposerDraftDoc(draft);
      expect(prompt.resume()).toBe(startsAgain);
      expect(prompt.retry()).toBe(!startsAgain);
      expect(promptIsOnItsWay(readComposerDoc(draft).instruction)).toBe(true);
      prompt.delivered();
      expect(getComposerDraft().doc).toEqual(left);
    },
  );

  test('a request without words is on its way during a second try too', () => {
    const request = sentComposerDraft(null);
    request.failed();
    expect(promptIsOnItsWay('')).toBe(false);
    const again = sentComposerDraft(null);
    expect(request.retry()).toBe(false);
    again.failed();
    expect(request.retry()).toBe(true);
    expect(promptIsOnItsWay('')).toBe(true);
    expect(request.retry()).toBe(false);
  });

  test('a prompt still to be given back stays away once a second try has sent it', () => {
    const [words, newer] = ['summarize the plan', 'compare the two budgets'];
    setComposerDraftDoc(paragraphs(words));
    const prompt = sentComposerDraft(paragraphs(words), { words });
    setComposerDraftDoc(paragraphs(newer));
    const later = sentComposerDraft(paragraphs(newer), { words: newer });
    prompt.failed();

    prompt.delivered(() => 'newer-send-pending');
    later.failed();

    expect(getComposerDraft().doc).toEqual(paragraphs(newer));
  });

  test('a prompt that waited for an agent stays back while the same words are on their way from its place', () => {
    const words = 'summarize the plan';
    const draft = doc(text(words));
    setComposerDraftDoc(draft);
    const { parked, resume } = sentComposerDraft(draft, { words }).parking(
      () => {},
      () => {},
    );
    parked();
    const again = sentComposerDraft(draft, { words });

    expect(resume()).toBe(false);
    again.failed();
    expect(resume()).toBe(true);
  });

  test('a prompt that comes back after it was deleted brings its agent, also to the next window, but not over what another window typed since', () => {
    const sent = doc(text('summarize the plan'));
    const newer = doc(text('compare the two budgets'));
    const failAfterDeleting = (meanwhile = () => {}) => {
      setComposerDraftDoc(sent);
      setComposerDraftAgent('cursor');
      const prompt = sentComposerDraft(sent, { words: 'summarize the plan' });
      clearComposerDraft();
      meanwhile();
      prompt.failed();
    };

    const window = openWindow();
    window.load(() => failAfterDeleting());
    expect(window.load(getComposerDraft)).toMatchObject({ doc: sent, agent: 'cursor' });
    expect(openWindow().load(getComposerDraft)).toMatchObject({ doc: sent, agent: 'cursor' });

    window.load(() =>
      failAfterDeleting(() => localStorage.setItem(DRAFT_KEY, JSON.stringify(newer))),
    );
    expect(window.load(() => getComposerDraft().doc)).toEqual(sent);
    expect(openWindow().load(() => getComposerDraft().doc)).toEqual(newer);
  });

  const stored = doc(text('summarize the plan'));
  test.each([
    { did: 'showed a draft it did not type', stored, work: getComposerDraft, keeps: stored },
    { did: 'showed an empty box', stored: null, work: getComposerDraft, keeps: null },
    { did: 'emptied its box', stored, work: () => setComposerDraftDoc(doc()), keeps: null },
    {
      did: 'sent its prompt',
      stored,
      work: () => sentComposerDraft(getComposerDraft().doc).delivered(),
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

  test('two windows each bring back the agent picked for their own prompt after a reload, and a new window starts with the last prompt typed and its agent', () => {
    const [one, other] = [openWindow(), openWindow()];
    const first = doc(text('summarize the plan'));
    const second = doc(text('compare the two budgets'));
    one.load(() => {
      setComposerDraftDoc(first);
      setComposerDraftAgent('cursor');
    });
    other.load(() => {
      setComposerDraftAgent('codex');
      setComposerDraftDoc(second);
    });

    one.load(() => setComposerDraftAgent('claude-code'));

    expect(one.load(getComposerDraft)).toMatchObject({ doc: first, agent: 'claude-code' });
    expect(other.load(getComposerDraft)).toMatchObject({ doc: second, agent: 'codex' });
    expect(openWindow().load(getComposerDraft)).toMatchObject({ doc: second, agent: 'codex' });
  });

  test('a window that only showed a prompt keeps its agent, though another window picked one for the same words since', () => {
    const shown = doc(text('summarize the plan'));
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...shown, agent: 'cursor' }));
    const [one, other] = [openWindow(), openWindow()];
    one.load(getComposerDraft);
    other.load(() => setComposerDraftAgent('codex'));

    expect(one.load(getComposerDraft)).toMatchObject({ doc: shown, agent: 'cursor' });
    expect(openWindow().load(getComposerDraft)).toMatchObject({ doc: shown, agent: 'codex' });
  });

  test('a draft stored without an agent opens with none', () => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(doc(text('condense my AGENTS.md'))));
    expect(getComposerDraft()).toMatchObject({
      doc: doc(text('condense my AGENTS.md')),
      agent: null,
    });
  });

  test('a draft stored with an agent keeps its words at the root, where every released version reads them', () => {
    setComposerDraftDoc(doc(text('condense my AGENTS.md')));
    setComposerDraftAgent('cursor');
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toEqual({
      ...doc(text('condense my AGENTS.md')),
      agent: 'cursor',
    });
  });

  test('a sent prompt takes its agent with it, from this window and from the copy a new window starts with', () => {
    const sent = doc(text('condense my AGENTS.md'));
    setComposerDraftDoc(sent);
    setComposerDraftAgent('cursor');
    sentComposerDraft(sent).delivered();
    __resetComposerDraftForTests();
    expect(getComposerDraft()).toMatchObject({ doc: null, agent: null });
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  test('a prompt sent without words takes its agent with it, unless words were typed since', () => {
    setComposerDraftAgent('cursor');
    sentComposerDraft(doc()).delivered();
    expect(getComposerDraft()).toMatchObject({ doc: null, agent: null });

    setComposerDraftAgent('cursor');
    const sent = sentComposerDraft(doc());
    const typed = doc(text('compare the two budgets'));
    setComposerDraftDoc(typed);
    sent.delivered();
    expect(getComposerDraft()).toMatchObject({ doc: typed, agent: 'cursor' });
  });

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
