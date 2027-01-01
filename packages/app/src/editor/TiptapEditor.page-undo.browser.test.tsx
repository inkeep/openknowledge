import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act } from '@testing-library/react';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { Suspense, useRef, useState } from 'react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { useViewUsedLast } from '@/components/editor-destination-focus';
import { PageListProvider } from '@/components/PageListContext';
import { PropertyProvider } from '@/components/PropertyContext';
import { PropertyPanel } from '@/components/PropertyPanel';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import {
  __resetContentTrashForTests,
  recordFileOp,
  setContentTrashRetentionDays,
} from '@/lib/content-trash';
import { performEditHistory } from '@/lib/file-op-shortcut';
import { installTextHistoryGuard } from '@/lib/text-history-guard';
import { composeAndWriteRawBody, replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { mdManager, schema } from '../../../server/src/md-manager.ts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { getVisibleEditorForDoc } from './active-editor';
import { __resetCacheForTests } from './editor-cache';
import { textPosition } from './editor-rig.test-helper';
import { __resetMountPromiseCache } from './mount-promise';
import {
  applyRemoteChange,
  buildSeededPatternDProvider,
  type SeededPatternDProvider,
} from './pattern-d-provider.test-helper';
import type { HeldWriteHandlers } from './provider-pool';
import { TiptapEditor } from './TiptapEditor';

withAppStylesheet();

const UNDO = '{ControlOrMeta>}z{/ControlOrMeta}';
const REDO = '{ControlOrMeta>}{Shift>}Z{/Shift}{/ControlOrMeta}';

const server = vi.hoisted(() => {
  const held = new Map<object, (current?: HocuspocusProvider) => void>();
  const state = { awaiting: false };
  return {
    state,
    held,
    pool: {
      localEditsAwaitServer: () => state.awaiting,
      holdWriteUntilServerHoldsLocalEdits(
        provider: HocuspocusProvider,
        owner: object,
        handlers: HeldWriteHandlers,
      ) {
        held.set(owner, (current = provider) => {
          if (handlers.write(current) === 'taken') held.delete(owner);
        });
      },
      releaseHeldWrite: (_provider: HocuspocusProvider, owner: object) => held.delete(owner),
    },
    hasTheEdits(current?: HocuspocusProvider) {
      state.awaiting = false;
      for (const attempt of held.values()) attempt(current);
    },
  };
});

vi.mock('./DocumentContext', async (importOriginal) => {
  const context = () => ({
    principal: null,
    activeProvider: null,
    activePath: null,
    providerPool: server.pool,
    recycleDocument: () => {},
    openTarget: () => {},
    systemProvider: null,
  });
  return {
    ...(await importOriginal<typeof import('./DocumentContext')>()),
    useDocumentContext: context,
    useOptionalDocumentContext: context,
  };
});

beforeEach(() => {
  server.state.awaiting = false;
  server.held.clear();
  setBrainOpenState(BRAIN_OPEN);
});

afterEach(() => {
  __resetMountPromiseCache();
  __resetCacheForTests();
});

function PageOnScreen({ name, provider }: { name: string; provider: HocuspocusProvider }) {
  const [portalTarget] = useState(() => document.createElement('div'));
  const pane = useRef<HTMLElement>(null);
  useViewUsedLast(pane, provider.configuration.name);
  return (
    <section
      ref={pane}
      aria-label={name}
      data-testid="editor-scroll-container"
      tabIndex={-1}
      className="editor-doc-scroll max-h-96 overflow-y-auto"
    >
      <button type="button">Change cover</button>
      <PropertyPanel provider={provider} />
      <Suspense fallback={null}>
        <TiptapEditor provider={provider} isSourceMode={false} portalTarget={portalTarget} />
      </Suspense>
    </section>
  );
}

interface OpenPage extends SeededPatternDProvider {
  readonly on: Locator;
  readonly text: Locator;
  source(): string;
  control(name: string): Locator;
}

async function openPages<const Name extends string>(
  markdownByName: Record<Name, string>,
): Promise<Record<Name, OpenPage>> {
  const seeded = Object.entries<string>(markdownByName).map(([name, markdown]) => {
    const opened = buildSeededPatternDProvider(name, (doc) => replaceRawBody(doc, markdown));
    onTestFinished(opened.cleanup);
    return { name, opened };
  });
  await act(async () => {
    renderWithI18n(
      <PageListProvider enabled={false}>
        <PropertyProvider>
          {seeded.map(({ name, opened }) => (
            <PageOnScreen key={name} name={name} provider={opened.provider} />
          ))}
        </PropertyProvider>
      </PageListProvider>,
    );
  });
  const pages = seeded.map(({ name, opened }): [string, OpenPage] => {
    const on = page.getByRole('region', { name, exact: true });
    return [
      name,
      {
        ...opened,
        on,
        text: on.getByRole('textbox', { name: 'Page content' }),
        source: () => opened.ydoc.getText('source').toString(),
        control: (control) => on.getByRole('button', { name: control, exact: true }),
      },
    ];
  });
  for (const [, { text }] of pages) await expect.element(text).toBeVisible();
  return Object.fromEntries(pages) as Record<Name, OpenPage>;
}

const TWO_PROPERTIES = '---\nstatus: draft\nowner: Ana\n---\nMeeting notes\n';
const WITHOUT_STATUS = '---\nowner: Ana\n---\nMeeting notes\n';
const ONE_PROPERTY = '---\nstatus: draft\n---\nMeeting notes\n';

function browseWith(userAgent: string) {
  const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  onTestFinished(() => agent.mockRestore());
  onTestFinished(installTextHistoryGuard());
}

const TYPING = ['insertText', 'deleteContentBackward', 'insertReplacementText'];
const DRAGGING = ['insertFromDrop', 'deleteByDrag'];

test.each([
  {
    browser: 'Safari',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Safari/605.1.15',
    reachesThePage: DRAGGING,
  },
  {
    browser: 'Chrome',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36',
    reachesThePage: [...TYPING, ...DRAGGING],
  },
])(
  'in $browser, of what the browser sends to a page while a button has the keyboard, $reachesThePage arrive',
  async ({ userAgent, reachesThePage }) => {
    browseWith(userAgent);
    const { only } = await openPages({ only: 'Notes\n' });
    const control = only.control('Change cover');
    const [field, otherText] = [document.createElement('input'), document.createElement('div')];
    otherText.contentEditable = 'true';
    control.element().after(field, otherText);
    onTestFinished(() => {
      field.remove();
      otherText.remove();
    });
    const arriveAt = (text: Element) =>
      [...TYPING, ...DRAGGING].filter((inputType) =>
        text.dispatchEvent(
          new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType }),
        ),
      );
    const all = [...TYPING, ...DRAGGING];

    await only.text.click();
    expect(arriveAt(only.text.element())).toEqual(all);
    otherText.focus();
    expect(arriveAt(only.text.element())).toEqual(all);

    await control.click();
    await userEvent.keyboard('{Escape}');
    await expect.element(control).toHaveFocus();
    expect(arriveAt(only.text.element())).toEqual(reachesThePage);
    expect(arriveAt(field)).toEqual(all);

    act(() => (control.element() as HTMLElement).blur());
    await expect.element(control).not.toHaveFocus();
    expect(arriveAt(only.text.element())).toEqual(all);
  },
);

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';

test.each([
  { browser: 'Chromium', userAgent: navigator.userAgent, shows: 'the page itself' },
  { browser: 'Chromium', userAgent: navigator.userAgent, shows: 'the other view of the page' },
  { browser: 'Firefox', userAgent: FIREFOX, shows: 'the page itself' },
  { browser: 'Firefox', userAgent: FIREFOX, shows: 'the other view of the page' },
])(
  'in $browser, Undo with nothing focused leaves a hidden or covered page whole and takes back its typing with $shows shown',
  async ({ userAgent, shows }) => {
    const isOtherView = shows === 'the other view of the page';
    browseWith(userAgent);
    const { only } = await openPages({ only: 'Notes\n' });
    const text = only.text.element() as HTMLElement;
    await only.text.click();
    await userEvent.keyboard('{End} today');
    const words = () => only.fragment.toString();
    await expect.poll(words).toContain('Notes today');
    text.blur();
    document.getSelection()?.removeAllRanges();

    const view = text.parentElement as HTMLElement;
    const pane = view.parentElement as HTMLElement;
    text.hidden = true;
    await userEvent.keyboard(UNDO);
    expect(words()).toContain('Notes today');

    text.hidden = false;
    pane.inert = true;
    await userEvent.keyboard(UNDO);
    expect(words()).toContain('Notes today');

    pane.inert = false;
    view.inert = isOtherView;
    view.classList.toggle('ok-mode-hidden', isOtherView);
    await userEvent.keyboard(UNDO);
    await expect.poll(words).not.toContain('Notes today');
    expect(words()).toContain('Notes');
  },
);

test('with two pages side by side, Undo from a control goes to the page around it and to no other', async () => {
  const { left, right } = await openPages({ left: TWO_PROPERTIES, right: TWO_PROPERTIES });
  await left.control('Remove status').click();
  await right.control('Remove status').click();

  await left.control('Drag owner to reorder').click();
  await userEvent.keyboard('{Escape}');
  await expect.element(left.control('Drag owner to reorder')).toHaveFocus();
  await userEvent.keyboard(UNDO);
  expect([left.source(), right.source()]).toEqual([TWO_PROPERTIES, WITHOUT_STATUS]);

  await right.control('Drag owner to reorder').click();
  await userEvent.keyboard('{Escape}');
  await expect.element(right.control('Drag owner to reorder')).toHaveFocus();
  await userEvent.keyboard(UNDO);
  expect([left.source(), right.source()]).toEqual([TWO_PROPERTIES, TWO_PROPERTIES]);
});

test('Undo in the Edit menu goes from the focused control or text to the page around it, also after a rename, and leaves a text field its own', async () => {
  onTestFinished(__resetContentTrashForTests);
  setContentTrashRetentionDays(30);
  const { left, right } = await openPages({ left: TWO_PROPERTIES, right: TWO_PROPERTIES });
  await left.control('Remove status').click();
  await right.control('Remove status').click();
  recordFileOp({ kind: 'rename', label: 'b.md', moves: [{ from: 'a.md', to: 'b.md' }] });
  const leftToTheField: string[] = [];
  const undoFromTheMenu = (focused: Locator) =>
    performEditHistory('undo', focused.element(), (direction) => leftToTheField.push(direction));

  undoFromTheMenu(left.on.getByRole('textbox', { name: 'owner value' }));
  expect(leftToTheField).toEqual(['undo']);
  expect([left.source(), right.source()]).toEqual([WITHOUT_STATUS, WITHOUT_STATUS]);

  undoFromTheMenu(left.control('Change cover'));
  expect([left.source(), right.source()]).toEqual([TWO_PROPERTIES, WITHOUT_STATUS]);

  undoFromTheMenu(right.text);
  expect([left.source(), right.source()]).toEqual([TWO_PROPERTIES, TWO_PROPERTIES]);
  expect(leftToTheField).toEqual(['undo']);
});

test('Undo from the empty field of a list takes back the entry just added or removed there, and what is typed in the field stays its own', async () => {
  const labels = '---\nlabels: [a, b]\nowner: Ana\n---\nMeeting notes\n';
  const { only } = await openPages({ only: labels });
  const field = only.on.getByRole('textbox', { name: 'labels value' });
  await field.click();

  await userEvent.keyboard('{Backspace}');
  await expect.poll(only.source).not.toBe(labels);
  await userEvent.keyboard(UNDO);
  expect(only.source()).toBe(labels);

  await userEvent.keyboard('c{Enter}');
  await expect.poll(only.source).not.toBe(labels);
  await userEvent.keyboard(UNDO);
  expect(only.source()).toBe(labels);

  await userEvent.keyboard('d');
  await userEvent.keyboard(UNDO);
  await expect.element(field).toHaveValue('');
  await userEvent.keyboard(REDO);
  await expect.element(field).toHaveValue('d');
  expect(only.source()).toBe(labels);

  await userEvent.keyboard('{Backspace}{Backspace}');
  await expect.poll(only.source).not.toBe(labels);
  await userEvent.keyboard(UNDO);
  expect(only.source()).toBe(labels);
});

test('Undo and Redo go past a tag step by step, with the keyboard in its field while it has no name and in the text otherwise', async () => {
  const { only } = await openPages({ only: 'Meeting\n' });
  const field = only.on.getByRole('textbox', { name: 'Tag value' });
  await only.text.click();
  await userEvent.keyboard('{End} /tag');
  await expect.element(page.getByRole('option', { name: 'Tag', selected: true })).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('release{Enter}');
  await expect.element(only.text).toHaveFocus();

  await userEvent.keyboard(UNDO);
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard(UNDO);
  await expect.element(only.text).toHaveFocus();
  expect(pageMarkdown(only)).not.toContain('#');

  await userEvent.keyboard(REDO);
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard(REDO);
  await expect.element(only.text).toHaveFocus();
  await userEvent.keyboard('today');
  expect(pageMarkdown(only)).toBe('Meeting #release today\n');
});

test('Undo from the empty field of a tag picked right before another tag takes away the new one alone', async () => {
  const { only } = await openPages({ only: 'Topics: #planning\n' });
  await only.text.click();
  const editor = getVisibleEditorForDoc(only.documentPath);
  assert(editor);
  editor.commands.setTextSelection(textPosition(editor, 'Topics: ') + 'Topics: '.length);
  await userEvent.keyboard('/tag');
  await expect.element(page.getByRole('option', { name: 'Tag', selected: true })).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.element(only.on.getByRole('textbox', { name: 'Tag value' })).toHaveFocus();

  await userEvent.keyboard(UNDO);
  await expect.element(only.text).toHaveFocus();
  await userEvent.keyboard(' next ');

  expect(pageMarkdown(only)).toBe('Topics: /tag next #planning\n');
});

test('what is typed in the field of a tag stays its own for Undo and Redo', async () => {
  const { only } = await openPages({ only: 'Meeting\n' });
  const field = only.on.getByRole('textbox', { name: 'Tag value' });
  await only.text.click();
  await userEvent.keyboard('{End} /tag');
  await expect.element(page.getByRole('option', { name: 'Tag', selected: true })).toBeVisible();
  await userEvent.keyboard('{Enter}d');

  await userEvent.keyboard(UNDO);
  await expect.element(field).toHaveValue('');
  await userEvent.keyboard(REDO);
  await expect.element(field).toHaveValue('d');
});

test('a character that no tag can start with leaves Undo to the page', async () => {
  const { only } = await openPages({ only: 'Meeting\n' });
  const field = only.on.getByRole('textbox', { name: 'Tag value' });
  await only.text.click();
  await userEvent.keyboard('{End} /tag');
  await expect.element(page.getByRole('option', { name: 'Tag', selected: true })).toBeVisible();
  await userEvent.keyboard('{Enter}2');
  await expect.element(field).toHaveValue('');

  await userEvent.keyboard(UNDO);

  await expect.element(field).not.toBeInTheDocument();
});

test('Undo right after clearing a text property brings its text back and leaves the page alone', async () => {
  const { only } = await openPages({ only: TWO_PROPERTIES });
  await only.control('Remove status').click();
  const owner = only.on.getByRole('textbox', { name: 'owner value' });
  await owner.click();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
  await expect.element(owner).toHaveValue('');

  await userEvent.keyboard(UNDO);

  await expect.element(owner).toHaveValue('Ana');
  expect(only.source()).toBe(WITHOUT_STATUS);
});

test('Undo pressed in an open menu leaves the page alone, also when a list field was the last one typed in', async () => {
  onTestFinished(installTextHistoryGuard());
  const labels = '---\nlabels: [a, b]\nowner: Ana\n---\nMeeting notes\n';
  const { only } = await openPages({ only: labels });
  await only.control('Remove owner').click();
  const withoutOwner = only.source();
  expect(withoutOwner).not.toBe(labels);
  await only.on.getByRole('textbox', { name: 'labels value' }).click();
  await userEvent.keyboard('d{Backspace}');
  await only.on.getByRole('button', { name: /^labels type/ }).click();
  await expect.element(page.getByRole('menu')).toHaveFocus();

  await userEvent.keyboard(UNDO);

  expect(only.source()).toBe(withoutOwner);
});

test("removing the page's only property lets one type on where one was, even at the very start, and Undo brings it back", async () => {
  const { only } = await openPages({ only: ONE_PROPERTY });
  await only.text.click();
  await userEvent.keyboard('{ControlOrMeta>}{Home}{/ControlOrMeta}');
  await only.control('Remove status').click();
  expect(only.source()).toBe('Meeting notes\n');
  await userEvent.keyboard('x');
  expect(only.text.element().textContent).toBe('xMeeting notes');

  await userEvent.keyboard(`${UNDO}${UNDO}`);

  expect(only.source()).toBe(ONE_PROPERTY);
});

test("removing the only property of a page whose text one hasn't touched leaves Space and letters out of it, and Undo brings it back", async () => {
  const { only } = await openPages({ only: ONE_PROPERTY });
  await only.control('Remove status').click();
  await expect.element(only.on).toHaveFocus();

  await userEvent.keyboard(' x');
  expect(only.text.element().textContent).toBe('Meeting notes');

  await userEvent.keyboard(UNDO);
  expect(only.source()).toBe(ONE_PROPERTY);
});

const removeStatus = ({ control }: OpenPage) => control('Remove status').click();
const takeTagOutAndBack = async ({ control }: OpenPage) => {
  await control('Remove team').click();
  await userEvent.keyboard(UNDO);
};

const ONLY_STATUS = {
  edit: 'the only property goes',
  properties: 'status: draft',
  make: removeStatus,
};
const TAG_AND_BACK = {
  edit: 'a tag comes back',
  properties: 'tags: [team, notes]',
  make: takeTagOutAndBack,
};

test.each([
  { ...ONLY_STATUS, line: 'marked line', marked: 'Bring the contract.' },
  { ...ONLY_STATUS, line: 'line with the cursor', marked: '' },
  { ...TAG_AND_BACK, line: 'marked line', marked: 'Bring the contract.' },
])(
  'a $line further down the page stays as it is when $edit and one goes on with the keyboard',
  async ({ properties, make, marked }) => {
    const lines = Array.from({ length: 30 }, (_, index) => `Line ${index + 1}.`).join('\n\n');
    const { only } = await openPages({
      only: `---\n${properties}\n---\n\n${lines}\n\nBring the contract.\n`,
    });
    const line = only.text.getByText('Bring the contract.', { exact: true });
    await (marked ? line.tripleClick() : line.click());
    expect(getSelection()?.toString().trim()).toBe(marked);

    const written = only.text.element().textContent;

    await make(only);
    await userEvent.keyboard(' x');

    expect(only.text.element().textContent).toBe(written);
    await expect.element(only.on).toHaveFocus();
  },
);

test("when Undo takes away the property the keyboard is on, the keyboard goes to the page's text", async () => {
  const { only } = await openPages({ only: 'Meeting notes\n' });
  await only.text.click();
  applyRemoteChange(only.ydoc, (remote) => composeAndWriteRawBody(remote, ONE_PROPERTY, 'agent'));
  await only.control('Remove status').click();
  await userEvent.keyboard(UNDO);
  await only.control('Drag status to reorder').click();
  await userEvent.keyboard('{Escape}');
  await expect.element(only.control('Drag status to reorder')).toHaveFocus();

  await userEvent.keyboard(REDO);

  await expect.element(only.control('Drag status to reorder')).not.toBeInTheDocument();
  await expect.element(only.text).toHaveFocus();
});

test('an Undo that waits for the server keeps its step until it is applied, so a second press does it', async () => {
  const { only } = await openPages({ only: ONE_PROPERTY });
  await only.control('Remove status').click();
  server.state.awaiting = true;
  await userEvent.keyboard(UNDO);
  expect(server.held.size).toBe(1);
  expect(only.source()).toBe('Meeting notes\n');

  server.held.clear();
  server.state.awaiting = false;
  await userEvent.keyboard(UNDO);

  expect(only.source()).toBe(ONE_PROPERTY);
});

test('an Undo that waits for the server is given up with its connection, and the next one does that step alone', async () => {
  const { only, other } = await openPages({ only: ONE_PROPERTY, other: 'Another page\n' });
  await only.text.click();
  await userEvent.keyboard('Typed ');
  await only.control('Remove status').click();
  server.state.awaiting = true;
  await userEvent.keyboard(UNDO);

  server.hasTheEdits(other.provider);
  expect(server.held.size).toBe(0);
  await userEvent.keyboard(UNDO);

  expect(only.source()).toBe(ONE_PROPERTY);
  await expect.element(only.text).toMatchTextContent('Typed');
});

test('an Undo that waits for the server goes on waiting while the page cannot be edited for a moment', async () => {
  const { only } = await openPages({ only: ONE_PROPERTY });
  await only.control('Remove status').click();
  server.state.awaiting = true;
  await userEvent.keyboard(UNDO);

  act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 1 }));
  server.hasTheEdits();
  expect(only.source()).toBe('Meeting notes\n');

  act(() => setBrainOpenState(BRAIN_OPEN));
  server.hasTheEdits();
  expect(only.source()).toBe(ONE_PROPERTY);
  expect(server.held.size).toBe(0);
});

test('Undo and Redo leave a page that has stopped taking edits alone, from the keyboard and from the Edit menu, and work once it takes edits again', async () => {
  const { only } = await openPages({ only: TWO_PROPERTIES });
  await only.text.click();
  await userEvent.keyboard('Typed ');
  await only.control('Remove status').click();
  const saved = only.source();
  expect(saved).toBe(WITHOUT_STATUS);
  const text = only.text.element();
  const reachedThePage: string[] = [];
  text.addEventListener('beforeinput', (input) => {
    if (input instanceof InputEvent) reachedThePage.push(input.inputType);
  });
  act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 1 }));
  await expect.element(text).toHaveAttribute('contenteditable', 'false');
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  expect(document.activeElement).toBe(document.body);

  await userEvent.keyboard(UNDO);
  expect(reachedThePage).toEqual(['historyUndo']);
  expect(only.source()).toBe(saved);
  for (const direction of ['undo', 'undo', 'redo'] as const)
    performEditHistory(direction, text, () => {});
  expect(only.source()).toBe(saved);
  expect(text.textContent).toContain('Typed');

  act(() => setBrainOpenState(BRAIN_OPEN));
  await expect.element(text).toHaveAttribute('contenteditable', 'true');
  performEditHistory('undo', text, () => {});
  expect(only.source()).toBe(TWO_PROPERTIES);
  expect(text.textContent).toContain('Typed');
});

test('Undo in a new list that is not saved yet leaves the saved page alone, also after an entry is added or removed there', async () => {
  onTestFinished(installTextHistoryGuard());
  const { only } = await openPages({ only: TWO_PROPERTIES });
  await only.text.click();
  await userEvent.keyboard('Typed ');
  await only.control('Remove status').click();
  const saved = only.source();
  await only.control('Add property').click();
  await only.on.getByRole('button', { name: /^New property type/ }).click();
  await page.getByRole('menuitemradio', { name: 'List' }).click();
  const field = only.on.getByRole('textbox', { name: 'New property value' });
  await field.click();

  await userEvent.keyboard('a{Enter}b{Enter}');
  await expect.element(only.control('Remove b')).toBeVisible();
  await userEvent.keyboard(UNDO);
  await userEvent.keyboard(UNDO);
  await userEvent.keyboard(UNDO);
  expect(only.source()).toBe(saved);

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}{Backspace}');
  await expect.element(only.control('Remove b')).not.toBeInTheDocument();
  await userEvent.keyboard(UNDO);
  await userEvent.keyboard(REDO);
  expect(only.source()).toBe(saved);
  await expect.element(field).toHaveFocus();
});

test('Undo shows the property as its old type again', async () => {
  const { only } = await openPages({ only: '---\ncount: 5\n---\nMeeting notes\n' });
  await page.getByRole('button', { name: /^count type: Number/ }).click();
  await page.getByRole('menuitemradio', { name: 'List' }).click();
  await expect.element(page.getByRole('button', { name: /^count type: List/ })).toBeVisible();

  await only.text.click();
  await userEvent.keyboard(UNDO);

  await expect.element(page.getByRole('button', { name: /^count type: Number/ })).toBeVisible();
  await expect.element(page.getByRole('spinbutton', { name: 'count value' })).toHaveValue('5');
});

test('leaving a property keeps a link changed while typing and Undo takes back only the typing', async () => {
  const note = (task: string) => `---\ntask: "${task}"\n---\nMeeting notes\n`;
  const { only } = await openPages({ only: note('Review [[Outline]]') });
  await only.control('Edit task').click();
  const field = only.on.getByRole('textbox', { name: 'task value' });
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard(' by noon');

  const theirs = note('Review [[Proposal]]');
  applyRemoteChange(only.ydoc, (remote) => composeAndWriteRawBody(remote, theirs, 'agent'));
  expect(only.source()).toBe(theirs);
  await expect.element(field).toHaveValue('Review [[Outline]] by noon');

  await only.text.click();
  expect(only.source()).toBe(note('Review [[Proposal]] by noon'));
  await userEvent.keyboard(UNDO);
  expect(only.source()).toBe(theirs);
});

function pageMarkdown(opened: OpenPage): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(opened.fragment, schema).toJSON());
}

test('Undo moves a centered picture back to the left after a tool changes another paragraph', async () => {
  const left = '<img src="/trail.png" alt="Trail" align="left" />';
  const center = '<img src="/trail.png" alt="Trail" />';
  const { only } = await openPages({ only: `Walk\n\n${left}\n\nFinish\n` });
  const picture = only.on.getByRole('img', { name: /Trail/ });
  await vi.waitFor(
    () => expect(picture.element().closest('[data-image-error]')).not.toBeNull(),
    15_000,
  );
  await picture.click();
  await page.getByRole('button', { name: 'Align center' }).click();
  expect(pageMarkdown(only)).toBe(`Walk\n\n${center}\n\nFinish\n`);

  applyRemoteChange(only.ydoc, (remote) =>
    composeAndWriteRawBody(remote, `Hike\n\n${center}\n\nFinish\n`, 'agent'),
  );
  await only.on.getByText('Finish').click();
  await expect.element(only.text).toHaveFocus();
  await userEvent.keyboard(UNDO);
  expect(pageMarkdown(only)).toBe(`Hike\n\n${left}\n\nFinish\n`);
  await userEvent.keyboard(REDO);
  expect(pageMarkdown(only)).toBe(`Hike\n\n${center}\n\nFinish\n`);
});
