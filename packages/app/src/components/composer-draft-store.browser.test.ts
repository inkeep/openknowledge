import type { JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { readComposerDoc } from '@/editor/composer-mention/composer-doc';
import { THREAD_DRAFT_MAX_AGE_MS } from '@/lib/acp/thread-draft-files';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  __resetComposerDraftForTests,
  clearComposerDraft,
  getComposerDraft,
  noteFilesChanged,
  promptIsOnItsWay,
  sentComposerDraft,
  setComposerContext,
  setComposerDismissed,
  setComposerDraftAgent,
  setComposerDraftDoc,
  subscribeComposerDraft,
  takeDraftFiles,
} from './composer-draft-store';

const DRAFT_KEY = 'ok-ask-ai-draft-v2';
const MAP = {
  kind: 'image',
  name: 'map.png',
  mimeType: 'image/png',
  data: 'iVBORw0KGgo=',
} as const;

const pointedTo = (name: string) =>
  ({
    kind: 'path',
    path: `/Downloads/${name}`,
    name,
    attachmentKind: 'file',
    sizeBytes: 2,
  }) as const;

function showGarden(): void {
  setBrowserBrainId('garden');
  onTestFinished(() => setBrowserBrainId(null));
}

const isMapStored = () => Object.values(localStorage).some((value) => value.includes(MAP.data));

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
function passage(markdown: string) {
  return {
    surface: 'wysiwyg',
    documentPath: 'notes.md',
    markdown,
    charLen: markdown.length,
    lineCount: 1,
  } as const;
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

function sentWithItsFiles(): void {
  const { doc, attachments } = getComposerDraft();
  sentComposerDraft(doc).delivered(undefined, attachments);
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
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toMatchObject(d);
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

  test.each([
    {
      about: 'another page',
      older: { touchedFiles: ['atlas.md'] },
      newer: { touchedFiles: ['budget.md'] },
    },
    {
      about: 'another passage of the same page',
      older: { touchedFiles: ['notes.md'], selection: passage('The gate opens at dawn.') },
      newer: { touchedFiles: ['notes.md'], selection: passage('The gate closes at dusk.') },
    },
    {
      about: 'a passage of the page that the older one is about',
      older: { touchedFiles: ['notes.md'] },
      newer: { touchedFiles: ['notes.md'], selection: passage('The gate closes at dusk.') },
    },
    {
      about: 'the same pages without one of them',
      older: { touchedFiles: ['notes.md', 'map.md'] },
      newer: { touchedFiles: ['notes.md', 'map.md'], dismissedFiles: ['map.md'] },
    },
  ])(
    'sending the older of two questions with the same words leaves the newer one, about $about, to a new window',
    ({ older, newer }) => {
      const [one, other] = [openWindow(), openWindow()];
      for (const empty of [one, other]) empty.load(getComposerDraft);
      const words = doc(text('summarize'));
      one.load(() => setComposerDraftDoc(words));
      one.load(() => setComposerContext(older));
      other.load(() => setComposerDraftDoc(words));
      other.load(() => setComposerContext(newer));

      one.load(() => sentComposerDraft(words).delivered());

      expect(one.load(() => getComposerDraft().doc)).toBeNull();
      expect(openWindow().load(getComposerDraft)).toMatchObject({ doc: words, ...newer });
    },
  );

  test('a question that a second tab picked up on another page is gone for a new window once the first tab has sent it', () => {
    const [one, other] = [openWindow(), openWindow()];
    const words = doc(text('summarize'));
    one.load(() => setComposerDraftDoc(words));
    other.load(() => setComposerContext({ touchedFiles: ['budget.md'] }));

    one.load(() => sentComposerDraft(words).delivered());

    expect(openWindow().load(() => getComposerDraft().doc)).toBeNull();
    expect(other.load(getComposerDraft)).toMatchObject({ doc: words, touchedFiles: ['budget.md'] });
  });

  test.each([
    ['a second paste', [MAP, { ...MAP }]],
    ['an extra picture', [MAP, { ...MAP, name: 'plan.png' }]],
    ['a replacement with the same name', [{ ...MAP, data: 'R0lGODlh' }]],
    ['nothing in its place', []],
  ])(
    'a question whose picture went out keeps its words beside %s, also after a reload',
    (_change, attachments) => {
      showGarden();
      const words = doc(text('Check the figures'));
      setComposerDraftDoc(words);
      setComposerContext({ attachments: [MAP] });
      const prompt = sentComposerDraft(words);
      noteFilesChanged();
      setComposerContext({ attachments });

      prompt.delivered(undefined, [MAP]);

      const left = { doc: words, attachments: attachments.slice(-1) };
      expect(getComposerDraft()).toMatchObject(left);
      __resetComposerDraftForTests();
      expect(getComposerDraft()).toMatchObject(left);
    },
  );

  test('a picture added to a question that was only passed on keeps its words when the word comes that it arrived', () => {
    showGarden();
    const words = doc(text('Check the figures'));
    setComposerDraftDoc(words);
    const prompt = sentComposerDraft(words);
    prompt.release();
    noteFilesChanged();
    setComposerContext({ attachments: [MAP] });

    prompt.delivered();

    expect(getComposerDraft()).toMatchObject({ doc: words, attachments: [MAP] });
  });

  test.each(['away', 'back'])(
    'delivery takes only the picture sent when switching brains (%s)',
    (when) => {
      showGarden();
      const words = doc(text('Check the figures'));
      setComposerDraftDoc(words);
      setComposerContext({ attachments: [MAP] });
      const prompt = sentComposerDraft(words);
      setBrowserBrainId('studio');
      setComposerDraftDoc(words);
      setComposerContext({ attachments: [{ ...MAP }] });
      setBrowserBrainId('garden');
      const later = { ...MAP, name: 'plan.png' };
      noteFilesChanged();
      setComposerContext({ attachments: [...takeDraftFiles(), later] });
      if (when === 'away') setBrowserBrainId('studio');

      prompt.delivered(undefined, [MAP]);

      setBrowserBrainId('studio');
      expect(getComposerDraft()).toMatchObject({ doc: words, attachments: [MAP] });
      setBrowserBrainId('garden');
      expect(getComposerDraft()).toMatchObject({ doc: words, attachments: [later] });
    },
  );

  test('a question that goes out without its missing files leaves the next one none to ask for', () => {
    const window = openWindow();
    showGarden();
    const words = doc(text('Check the figures'));
    window.load(() => {
      setComposerDraftDoc(words);
      setComposerContext({ attachments: [MAP, pointedTo('plan.pdf'), pointedTo('list.pdf')] });
    });
    window.load(() => {
      expect(getComposerDraft()).toMatchObject({ attachments: [MAP], files: { count: 3 } });
      sentWithItsFiles();
      setComposerContext({ attachments: [MAP] });
      expect(getComposerDraft().files?.count).toBe(1);
    });
  });

  test('sending a question leaves the picture another tab added to the same words', () => {
    const [one, other] = [openWindow(), openWindow()];
    showGarden();
    const words = doc(text('Check the figures'));
    one.load(() => setComposerDraftDoc(words));
    other.load(() => setComposerContext({ attachments: [MAP] }));
    one.load(() => sentComposerDraft(words).delivered());
    expect(openWindow().load(getComposerDraft)).toMatchObject({ doc: words, attachments: [MAP] });
  });

  test.each([
    ['sent', sentWithItsFiles],
    ['taken out', () => setComposerContext({ attachments: [] })],
  ])(
    'a picture that is %s leaves the browser, also when another tab has kept a question of its own since',
    (_, letGo) => {
      const [one, other] = [openWindow(), openWindow()];
      showGarden();
      const question = doc(text('Which seats?'));
      for (const tab of [one, other]) tab.load(getComposerDraft);
      one.load(() => {
        setComposerDraftDoc(doc(text('Check the figures')));
        setComposerContext({ attachments: [MAP] });
      });
      other.load(() => setComposerDraftDoc(question));
      expect(isMapStored()).toBe(true);

      one.load(letGo);
      expect(isMapStored()).toBe(false);
      expect(openWindow().load(getComposerDraft).doc).toEqual(question);
    },
  );

  test('sending a question leaves its picture to a tab opened beside it that asks something else about it', () => {
    const [one, other] = [openWindow(), openWindow()];
    showGarden();
    const question = doc(text('Who drew this?'));
    one.load(() => {
      setComposerDraftDoc(doc(text('Check the figures')));
      setComposerContext({ attachments: [MAP] });
    });
    other.load(() => setComposerDraftDoc(question));
    one.load(sentWithItsFiles);
    expect(other.load(getComposerDraft)).toMatchObject({ doc: question, attachments: [MAP] });
  });

  test('after thirty days a picture goes that no question holds any more, and one that a question holds stays', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    showGarden();
    const closed = openWindow();
    closed.load(() => {
      setComposerDraftDoc(doc(text('Check the figures')));
      setComposerContext({ attachments: [MAP] });
    });
    const month = THREAD_DRAFT_MAX_AGE_MS;
    vi.advanceTimersByTime(month);
    expect(openWindow().load(getComposerDraft).attachments).toEqual([MAP]);
    openWindow().load(() => {
      setComposerContext({ attachments: [] });
      setComposerDraftDoc(doc(text('Which seats?')));
    });
    closed.load(() => setComposerContext({ attachments: [MAP] }));
    openWindow().load(() => setComposerDraftDoc(doc(text('Which train?'))));
    vi.advanceTimersByTime(month - 1);
    openWindow().load(getComposerDraft);
    expect(isMapStored()).toBe(true);
    vi.advanceTimersByTime(1);
    openWindow().load(getComposerDraft);
    expect(isMapStored()).toBe(false);
  });

  test('two tabs that share the words each mark a passage: a new window gets the one marked last, also once the first tab has sent its own', () => {
    const [one, other] = [openWindow(), openWindow()];
    const words = doc(text('summarize'));
    const selection = passage('The gate closes at dusk.');
    const last = { doc: words, selection };
    one.load(() => setComposerDraftDoc(words));
    other.load(getComposerDraft);
    one.load(() => setComposerContext({ selection: passage('The gate opens at dawn.') }));
    other.load(() => setComposerContext({ selection }));
    expect(openWindow().load(getComposerDraft)).toMatchObject(last);

    one.load(() => sentComposerDraft(words).delivered());

    expect(openWindow().load(getComposerDraft)).toMatchObject(last);
  });

  test('a passage marked for an older question leaves the newer words of another window to a new one', () => {
    const [one, other] = [openWindow(), openWindow()];
    const newer = doc(text('compare the two budgets'));
    one.load(() => setComposerDraftDoc(doc(text('summarize'))));
    other.load(() => setComposerDraftDoc(newer));

    one.load(() => setComposerContext({ selection: passage('The gate closes at dusk.') }));

    expect(openWindow().load(getComposerDraft)).toMatchObject({ doc: newer, selection: null });
  });

  test.each<[string, Parameters<typeof setComposerContext>[0]]>([
    ['a passage', { selection: passage('The gate closes at dusk.') }],
    ['a picture', { attachments: [MAP] }],
  ])('words without room for %s beside them are saved, and are gone once sent', (_what, beside) => {
    const { setItem } = Storage.prototype;
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      name,
      value,
    ) {
      if (value.includes('"selection"') || value.includes('"id"'))
        throw new DOMException('no room', 'QuotaExceededError');
      setItem.call(this, name, value);
    });
    onTestFinished(() => full.mockRestore());
    const words = doc(text('summarize'));
    const ask = () => {
      setComposerContext(beside);
      setComposerDraftDoc(words);
      expect(getComposerDraft()).toMatchObject(beside);
    };
    const window = openWindow();
    window.load(ask);

    expect(window.load(getComposerDraft)).toMatchObject({ doc: words, selection: null });
    expect(openWindow().load(() => getComposerDraft().doc)).toEqual(words);

    window.load(() => {
      ask();
      sentWithItsFiles();
    });
    expect(openWindow().load(() => getComposerDraft().doc)).toBeNull();
  });

  test.each([
    {
      how: 'to an empty box as it was, whatever has been marked since',
      newer: null,
      selection: passage('The gate closes at dusk.'),
      touchedFiles: ['notes.md', 'map.md'],
      dismissedFiles: ['map.md', 'plans'],
    },
    {
      how: 'beside newer words, whose own passage and choice of pages count',
      newer: {
        words: 'compare the two budgets',
        selection: passage('The gate opens at dawn.'),
        touchedFiles: ['map.md', 'calendar.md'],
        dismissedFiles: ['calendar.md'],
      },
      selection: passage('The gate opens at dawn.'),
      touchedFiles: ['notes.md', 'map.md', 'calendar.md'],
      dismissedFiles: ['calendar.md'],
    },
    {
      how: 'beside newer words, without the pages and the folder that had been taken out of it',
      newer: {
        words: 'compare the two budgets',
        selection: null,
        touchedFiles: [],
        dismissedFiles: [],
      },
      selection: passage('The gate closes at dusk.'),
      touchedFiles: ['notes.md'],
      dismissedFiles: [],
    },
  ])('a refused question comes back $how', ({ newer, ...context }) => {
    const words = 'summarize the plan';
    setComposerDraftDoc(paragraphs(words));
    setComposerContext({
      selection: passage('The gate closes at dusk.'),
      touchedFiles: ['notes.md', 'map.md'],
      dismissedFiles: ['map.md', 'plans'],
    });
    const prompt = sentComposerDraft(paragraphs(words), { words });
    clearComposerDraft();
    if (newer === null) setComposerContext({ selection: passage('The gate opens at dawn.') });
    else {
      const { words: newerWords, ...own } = newer;
      setComposerDraftDoc(paragraphs(newerWords));
      setComposerContext(own);
    }

    prompt.failed();

    const { how: _how, ...expected } = context;
    expect(getComposerDraft()).toMatchObject({
      ...expected,
      doc: paragraphs(words, ...(newer === null ? [] : [newer.words])),
    });
  });

  test.each([
    { left: 'goes with it at the second try', kept: null },
    {
      left: 'stays when the newer words are about it too',
      kept: passage('The gate closes at dusk.'),
    },
  ])('the passage of a refused question that came back above newer words $left', ({ kept }) => {
    const [words, newer] = ['summarize', 'translate'];
    const quoted = passage('The gate closes at dusk.');
    setComposerContext({ selection: quoted });
    setComposerDraftDoc(paragraphs(words));
    const prompt = sentComposerDraft(paragraphs(words), { words });
    setComposerDraftDoc(paragraphs(newer));
    if (kept === null) setComposerContext({ selection: null });
    prompt.failed();
    expect(getComposerDraft()).toMatchObject({ doc: paragraphs(words, newer), selection: quoted });

    prompt.retry();
    prompt.delivered(() => 'holds-newer-draft');

    const remaining = { doc: paragraphs(newer), selection: kept };
    expect(getComposerDraft()).toMatchObject(remaining);
    __resetComposerDraftForTests();
    expect(getComposerDraft()).toMatchObject(remaining);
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
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toMatchObject({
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
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toMatchObject(d);
  });
});
