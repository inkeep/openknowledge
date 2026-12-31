import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { registerLandingScrollOwner } from '@/editor/scroll-restore-coordination';
import { clearHashWithoutNavigation, replaceHashWithoutNavigation } from '@/lib/doc-hash';

const RETRY_MS = 80;
const REVEAL_WAIT_MS = 10_000;
const SETTLE_MS = 1_500;
const LATE_PROPERTIES_WAIT_MS = 1_500;
const SKILL_PAGE = '.openknowledge/skills/cook/SKILL.md';
const SERVINGS =
  '<div data-property-place=\'["servings"]\'><div data-slot="property-value"><input /></div></div>';

interface FakeEditor {
  state: { doc: { text: string; content: { size: number } } };
  isDestroyed: boolean;
}

function makeEditor(text: string): FakeEditor {
  const doc = {
    text,
    content: {
      get size() {
        return doc.text.length;
      },
    },
  };
  return { state: { doc }, isDestroyed: false };
}

let editor: FakeEditor | null = null;
let editorVisible = true;
let registryListeners: Set<() => void>;
const captured = {
  scrolled: 0,
  opened: [] as string[],
};

vi.doMock('@/components/doc-panel-events', () => ({ requestDocPanelTab: () => {} }));

let scrollAllowed = true;
let displaced = true;
vi.doMock('./scroll-to-anchor', () => ({
  scrollAnchorIntoView: () => {
    if (!scrollAllowed) return false;
    if (displaced) {
      captured.scrolled += 1;
      displaced = false;
    }
    return true;
  },
}));

vi.doMock('@inkeep/openknowledge-core/comments/anchor-search', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findQuoteRange: (doc: { text: string }, quote: string) => {
    if (quote.length === 0) return null;
    const at = doc.text.indexOf(quote);
    return at === -1 ? null : { from: at, to: at + quote.length };
  },
}));

vi.doMock('@/editor/active-editor', () => ({
  getVisibleEditorForDoc: () => (editorVisible ? editor : null),
  subscribeEditorRegistry: (listener: () => void) => {
    registryListeners.add(listener);
    return () => registryListeners.delete(listener);
  },
}));

vi.doMock('./thread-bus', () => ({
  emitOpenThread: (id: string) => captured.opened.push(id),
}));

const toasted: string[] = [];
vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string') toasted.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

const { revealComment } = await import('./reveal-comment');

function reveal(onDestinationComplete?: (target: HTMLElement) => void) {
  revealComment({
    onDestinationComplete,
    documentPath: 'recipes/stir-fry',
    path: storedDocumentPath('recipes/stir-fry.md'),
    quote: 'the tofu',
    threadId: 't1',
  });
}

function openAtServings(documentPath: string, threadId: string, content = '') {
  const host = document.createElement('div');
  host.innerHTML = content;
  host.dataset.okActivityHost = documentPath;
  document.body.append(host);
  onTestFinished(() => host.remove());
  editor = makeEditor('press the tofu first');
  const landedOn = vi.fn();
  revealComment({
    documentPath,
    path: storedDocumentPath(`${documentPath.replace(/\.md$/, '')}.md`),
    quote: '',
    property: { key: 'servings', path: [] },
    threadId,
    onDestinationComplete: landedOn,
  });
  return { host, landedOn };
}

function contentArrives() {
  if (editor) editor.state.doc.text = 'press the tofu first';
}

beforeEach(() => {
  vi.useFakeTimers();
  registryListeners = new Set();
  editor = null;
  editorVisible = true;
  scrollAllowed = true;
  displaced = true;
  captured.scrolled = 0;
  captured.opened = [];
  toasted.length = 0;
});

afterEach(() => {
  toast.clearAll();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('revealing a comment', () => {
  test('keeps looking until the passage lands, not just until the editor mounts', () => {
    editor = makeEditor('');

    reveal();
    expect(captured.scrolled).toBe(0);

    contentArrives();
    vi.advanceTimersByTime(RETRY_MS);

    expect(captured.scrolled).toBe(1);
    expect(captured.opened).toEqual(['t1']);
  });

  test('scrolls once and then stops, saying nothing, for a document that stops changing', () => {
    editor = makeEditor('press the tofu first');

    reveal();
    expect(captured.scrolled).toBe(1);

    vi.advanceTimersByTime(REVEAL_WAIT_MS * 2);
    expect(captured.scrolled).toBe(1);
    expect(captured.opened).toEqual(['t1']);
    expect(toasted).toEqual([]);
  });

  test('re-scrolls when the passage slides after landing', () => {
    editor = makeEditor('press the tofu first');
    reveal();
    expect(captured.scrolled).toBe(1);

    displaced = true;
    vi.advanceTimersByTime(RETRY_MS);
    expect(captured.scrolled).toBe(2);
    expect(captured.opened).toEqual(['t1']);

    vi.advanceTimersByTime(SETTLE_MS);
    displaced = true;
    vi.advanceTimersByTime(RETRY_MS * 4);
    expect(captured.scrolled).toBe(2);
  });

  test("the reader's own scroll ends the settle window immediately", () => {
    editor = makeEditor('press the tofu first');
    reveal();
    expect(captured.scrolled).toBe(1);

    window.dispatchEvent(new Event('wheel'));

    displaced = true;
    vi.advanceTimersByTime(RETRY_MS * 4);
    expect(captured.scrolled).toBe(1);
  });

  test('going to another address ends the settle window immediately', async () => {
    const address = window.location.href;
    onTestFinished(() => window.history.replaceState(null, '', address));
    editor = makeEditor('press the tofu first');
    reveal();
    expect(captured.scrolled).toBe(1);

    window.history.replaceState(null, '', '#/recipes/stir-fry.md#shopping-list');
    await Promise.resolve();

    displaced = true;
    vi.advanceTimersByTime(RETRY_MS * 4);
    expect(captured.scrolled).toBe(1);
  });

  test('says nothing when the document opens under a new name', async () => {
    reveal();
    onTestFinished(clearHashWithoutNavigation);
    await Promise.resolve();

    replaceHashWithoutNavigation('#/recipes/quick-stir-fry.md', 'permanent');

    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);
    expect(toasted).toEqual([]);
  });

  test('waits for a scroller a non-yielding landing still owns', () => {
    editor = makeEditor('press the tofu first');
    scrollAllowed = false;

    reveal();
    expect(captured.scrolled).toBe(0);
    expect(captured.opened).toEqual([]);

    scrollAllowed = true;
    vi.advanceTimersByTime(RETRY_MS);
    expect(captured.scrolled).toBe(1);
    expect(captured.opened).toEqual(['t1']);
  });

  test('gives up at the deadline and says so, rather than waiting forever or failing silently', () => {
    editor = makeEditor('');

    reveal();
    expect(toasted).toEqual([]);
    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);
    expect(toasted).toEqual([expect.stringMatching(/passage/i)]);

    contentArrives();
    vi.advanceTimersByTime(RETRY_MS * 4);
    expect(captured.scrolled).toBe(0);
    expect(captured.opened).toEqual([]);
  });

  test('a found passage whose scroll stays refused says it could not be reached, not that it changed', () => {
    editor = makeEditor('press the tofu first');
    scrollAllowed = false;

    reveal();

    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);
    expect(captured.opened).toEqual([]);
    expect(toasted).toHaveLength(1);
    expect(toasted[0]).toMatch(/scroll to that passage/i);
    expect(toasted[0]).not.toMatch(/changed/i);
  });

  test('a passage that disappears after it was found is still reported missing', () => {
    editor = makeEditor('press the tofu first');
    scrollAllowed = false;

    reveal();
    if (editor) editor.state.doc.text = 'press it first';
    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);
    expect(toasted).toHaveLength(1);
    expect(toasted[0]).toMatch(/may have changed/i);
  });

  test('names the document, not the passage, when the document never came up, and reports no place to go to', () => {
    editor = makeEditor('press the tofu first');
    editorVisible = false;
    const wentThere = vi.fn();

    reveal(wentThere);
    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);

    expect(toasted).toHaveLength(1);
    expect(toasted[0]).toMatch(/didn't open in time/i);
    expect(wentThere).not.toHaveBeenCalled();
  });

  test('a thread with no body passage lands on the document itself, at once or when the document arrives', () => {
    const revealDocumentThread = (threadId: string) =>
      revealComment({
        documentPath: 'recipes/stir-fry',
        path: storedDocumentPath('recipes/stir-fry.md'),
        quote: '',
        threadId,
      });
    editor = makeEditor('press the tofu first');
    revealDocumentThread('t1');
    expect(captured.opened).toEqual(['t1']);
    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);

    editorVisible = false;
    revealDocumentThread('t2');
    expect(captured.opened).toEqual(['t1']);
    editorVisible = true;
    vi.advanceTimersByTime(RETRY_MS);
    expect(captured.opened).toEqual(['t1', 't2']);

    vi.advanceTimersByTime(REVEAL_WAIT_MS + RETRY_MS);
    expect(toasted).toEqual([]);
  });

  test('waits for the properties a skill draws after its text, and opens at once a skill in Markdown and any other page without them', () => {
    openAtServings('recipes/stir-fry', 'recipe');
    expect(captured.opened).toEqual(['recipe']);
    editorVisible = false;
    openAtServings(SKILL_PAGE, 'markdown', '<div class="source-editor">Stir</div>').host.remove();
    expect(captured.opened).toEqual(['recipe', 'markdown']);
    editorVisible = true;

    const late = openAtServings(SKILL_PAGE, 'late');
    vi.advanceTimersByTime(LATE_PROPERTIES_WAIT_MS - RETRY_MS);
    expect(captured.opened).toEqual(['recipe', 'markdown']);
    late.host.innerHTML = `<div data-testid="property-panel">${SERVINGS}</div>`;
    vi.advanceTimersByTime(RETRY_MS);
    expect(late.landedOn).toHaveBeenCalledExactlyOnceWith(late.host.querySelector('input'));
    late.host.remove();

    openAtServings(SKILL_PAGE, 'never');
    vi.advanceTimersByTime(LATE_PROPERTIES_WAIT_MS + RETRY_MS);
    expect(captured.opened).toEqual(['recipe', 'markdown', 'late', 'never']);
  });

  test('a property waits for a landing that does not yield, then stays in view while its page still moves', () => {
    const landing = registerLandingScrollOwner('recipes/stir-fry', {
      yieldsToNavigation: false,
      supersede: () => {},
    });
    const { host } = openAtServings('recipes/stir-fry', 'recipe', SERVINGS);
    host.style.cssText = 'height: 100px; overflow: auto; padding-top: 1000px';
    expect(captured.opened).toEqual([]);

    landing.release();
    vi.advanceTimersByTime(RETRY_MS);
    expect(captured.opened).toEqual(['recipe']);
    expect(host.scrollTop).toBeGreaterThan(0);

    host.scrollTop = 0;
    vi.advanceTimersByTime(RETRY_MS);
    expect(host.scrollTop).toBeGreaterThan(0);
  });

  test('stays quiet when the reader scrolled away instead', () => {
    editor = makeEditor('');

    reveal();
    window.dispatchEvent(new Event('wheel'));
    vi.advanceTimersByTime(REVEAL_WAIT_MS * 2);

    expect(toasted).toEqual([]);
  });

  test('waits for a pooled document to be shown, not merely mounted', () => {
    editor = makeEditor('press the tofu first');
    editorVisible = false;

    reveal();
    expect(captured.scrolled).toBe(0);

    editorVisible = true;
    vi.advanceTimersByTime(RETRY_MS);

    expect(captured.scrolled).toBe(1);
    expect(captured.opened).toEqual(['t1']);
  });

  test('picks the document up the moment it registers, without waiting out a tick', () => {
    reveal();

    editor = makeEditor('press the tofu first');
    for (const listener of registryListeners) listener();

    expect(captured.scrolled).toBe(1);
  });
});
