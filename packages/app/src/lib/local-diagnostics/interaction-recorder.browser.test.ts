import { storageNameBase } from '@inkeep/openknowledge-core/names';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { recordWysiwygEditOperations } from '@/editor/diagnostic-edit-operations';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { sharedExtensions } from '@/editor/extensions/shared';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import { chooseRecording } from '@/settings/root/browser-device-settings.test-helper';
import type { LocalDiagnosticEntry } from './diagnostic-entry';
import { installLocalDiagnosticRecorder } from './install-recorder';
import { describeKey } from './interaction-recorder';
import {
  clearLocalDiagnosticRecordings,
  documentNames,
  LOCAL_DIAGNOSTIC_RECORDING_BASE,
  localDiagnosticRecording,
  pruneLocalDiagnosticRecordings,
} from './recorder';
import { holdScrollClaim } from './scroll-claims';
import { leaveSignedInCloudPage, showSignedInCloudPage } from './signed-in-cloud-page.test-helper';

const SENTENCE = 'Quarterly Plan: ship it, then ask Zoë!';
const DOC_NAME = 'notes/zebra-plan';
const INPUT_QUIET_MS = 500;
const GESTURE_IDLE_MS = 150;
const QUIET_SPELL_MS = INPUT_QUIET_MS + GESTURE_IDLE_MS;

type EntryOf<K extends LocalDiagnosticEntry['kind']> = Extract<LocalDiagnosticEntry, { kind: K }>;

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installLocalDiagnosticRecorder(browserDeviceSettings.follow);
});

afterEach(async () => {
  vi.useRealTimers();
  uninstall();
  await localDiagnosticRecording.clear();
  document.body.replaceChildren();
  leaveSignedInCloudPage();
});

async function recorded(): Promise<{ text: string; entries: readonly LocalDiagnosticEntry[] }> {
  const text = await (await localDiagnosticRecording.export()).text();
  const parsed: { entries: LocalDiagnosticEntry[] } = JSON.parse(text);
  return { text, entries: parsed.entries };
}

function entriesOf<K extends LocalDiagnosticEntry['kind']>(
  entries: readonly LocalDiagnosticEntry[],
  kind: K,
): EntryOf<K>[] {
  return entries.filter((entry): entry is EntryOf<K> => entry.kind === kind);
}

function storedEntries(name: string): Promise<LocalDiagnosticEntry[]> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(name);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      const reading = database.transaction('entries').objectStore('entries').getAll();
      reading.onerror = () => reject(reading.error);
      reading.onsuccess = () => {
        database.close();
        resolve(reading.result.map(({ entry }: { entry: LocalDiagnosticEntry }) => entry));
      };
    };
  });
}

async function storedKinds(): Promise<LocalDiagnosticEntry['kind'][]> {
  await pruneLocalDiagnosticRecordings();
  const names = (await indexedDB.databases()).flatMap(({ name }) =>
    name !== undefined && storageNameBase(name) === LOCAL_DIAGNOSTIC_RECORDING_BASE ? [name] : [],
  );
  const stored = await Promise.all(names.map(storedEntries));
  return stored.flat().map((entry) => entry.kind);
}

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init);
}

function tallEditorScroller(): HTMLElement {
  const host = document.createElement('div');
  host.setAttribute('data-ok-activity-host', DOC_NAME);
  const scroller = document.createElement('div');
  scroller.className = DOCUMENT_SCROLL_HOST_CLASS;
  scroller.style.height = '300px';
  scroller.style.overflowY = 'auto';
  const content = document.createElement('div');
  content.style.height = '20000px';
  scroller.append(content);
  host.append(scroller);
  document.body.append(host);
  return scroller;
}

async function afterScroll(scroller: Element, act: () => unknown): Promise<void> {
  const scrolled = new Promise<void>((resolve) =>
    scroller.addEventListener('scroll', () => requestAnimationFrame(() => resolve()), {
      once: true,
    }),
  );
  await act();
  await scrolled;
}

function scrollTo(scroller: HTMLElement, top: number): Promise<void> {
  return afterScroll(scroller, () => {
    scroller.scrollTop = top;
  });
}

async function restingAt(scroller: HTMLElement, top: number): Promise<void> {
  await scrollTo(scroller, top);
  vi.advanceTimersByTime(QUIET_SPELL_MS);
}

function assignTopForTest(scroller: HTMLElement): void {
  scroller.scrollTop = 0;
}

const recordedJumps = async () => entriesOf((await recorded()).entries, 'jump');
const recordedScrolls = async () => entriesOf((await recorded()).entries, 'scroll');

test.for<[string, KeyboardEventInit, 'mac' | 'windowsLinux', ReturnType<typeof describeKey>]>([
  [
    'a shortcut is recorded by its id',
    { key: 'k', metaKey: true },
    'mac',
    { shortcut: 'command-palette' },
  ],
  [
    'a shortcut held with Alt is recorded by its id',
    { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true },
    'windowsLinux',
    { shortcut: 'new-item' },
  ],
  [
    'the same keys as AltGr type a character and are not recorded',
    { key: 'ñ', code: 'KeyN', ctrlKey: true, altKey: true, modifierAltGraph: true },
    'windowsLinux',
    null,
  ],
  [
    'a shortcut pressed while text is being composed is not recorded',
    { key: 'k', ctrlKey: true, isComposing: true },
    'windowsLinux',
    null,
  ],
  [
    'a page key is recorded with its modifiers',
    { key: 'PageDown', shiftKey: true },
    'windowsLinux',
    { combination: 'Shift+PageDown' },
  ],
  [
    'an arrow is recorded with a modifier',
    { key: 'ArrowUp', metaKey: true },
    'mac',
    { combination: 'Meta+ArrowUp' },
  ],
  ['an arrow alone is not recorded', { key: 'ArrowUp' }, 'mac', null],
  ['Enter is not recorded', { key: 'Enter' }, 'mac', null],
  [
    'Control+F on macOS, no app shortcut there, is recorded as its combination',
    { key: 'f', ctrlKey: true },
    'mac',
    { combination: 'Control+f' },
  ],
  [
    'Control+G on macOS is recorded as its combination',
    { key: 'g', ctrlKey: true },
    'mac',
    { combination: 'Control+g' },
  ],
  [
    'Control+F on macOS is recorded on a Russian keyboard',
    { key: 'а', code: 'KeyF', ctrlKey: true },
    'mac',
    { combination: 'Control+а' },
  ],
])('%s', ([, init, platform, facts]) => {
  expect(describeKey(keydown(init), platform === 'mac')).toEqual(facts);
});

test('typing a sentence and pasting it records no key and none of its text', async () => {
  const field = document.createElement('div');
  field.contentEditable = 'true';
  document.body.append(field);
  field.focus();

  await userEvent.keyboard(SENTENCE);
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard(SENTENCE);
  field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true }));

  const { text, entries } = await recorded();
  expect(field.textContent).toContain('Quarterly Plan');
  expect(entriesOf(entries, 'key')).toEqual([]);
  expect(entriesOf(entries, 'shortcut')).toEqual([]);
  expect(entriesOf(entries, 'command')).toEqual([expect.objectContaining({ command: 'paste' })]);
  expect(text).not.toContain('Quarterly');
  expect(text).not.toContain('Zoë');
});

test('a keydown without a key, as Chromium sends when an autofill suggestion is picked, records nothing and throws nothing', async () => {
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener('error', onError);
  onTestFinished(() => window.removeEventListener('error', onError));
  for (const key of [undefined, '']) {
    const event = keydown({ bubbles: true, ctrlKey: true });
    Object.defineProperty(event, 'key', { value: key });
    expect(event.key).toBe(key);
    document.body.dispatchEvent(event);
  }

  document.body.dispatchEvent(keydown({ bubbles: true, key: 'End' }));

  const { entries } = await recorded();
  expect(errors).toEqual([]);
  expect(entriesOf(entries, 'key')).toEqual([expect.objectContaining({ combination: 'End' })]);
  expect(entriesOf(entries, 'shortcut')).toEqual([]);
});

test('a shortcut and a page key are recorded, by id and by combination', async () => {
  await userEvent.keyboard('{Control>}k{/Control}');
  await userEvent.keyboard('{End}');

  const { entries } = await recorded();
  expect(entriesOf(entries, 'shortcut')).toEqual([
    expect.objectContaining({ shortcut: 'command-palette' }),
  ]);
  expect(entriesOf(entries, 'key')).toEqual([expect.objectContaining({ combination: 'End' })]);
});

test('a click records the control by kind, never its label', async () => {
  const button = document.createElement('button');
  button.dataset.slot = 'button';
  button.textContent = 'Archive the Zebra plan';
  document.body.append(button);

  await userEvent.click(button);

  const { text, entries } = await recorded();
  expect(entriesOf(entries, 'click')).toEqual([
    expect.objectContaining({ tag: 'button', component: 'button' }),
  ]);
  expect(text).not.toContain('Zebra');
});

test('a click and a change of window focus are stored at once, so a reload right after them keeps them', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const button = document.createElement('button');
  document.body.append(button);

  button.click();
  expect(await storedKinds()).toContain('click');

  window.dispatchEvent(new FocusEvent('blur'));
  window.dispatchEvent(new FocusEvent('focus'));
  expect((await storedKinds()).filter((kind) => kind === 'window')).toHaveLength(2);
  expect(entriesOf((await recorded()).entries, 'window').map(({ event }) => event)).toEqual([
    'blur',
    'focus',
  ]);
});

describe('scrolling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });

  test('a scroll gesture is recorded once, with where it started and ended', async () => {
    const scroller = tallEditorScroller();
    for (const top of [200, 300]) {
      await scrollTo(scroller, top);
      vi.advanceTimersByTime(GESTURE_IDLE_MS - 1);
    }
    await restingAt(scroller, 400);
    await restingAt(scroller, 900);

    expect(await recordedScrolls()).toEqual([
      expect.objectContaining({ from: 0, to: 400 }),
      expect.objectContaining({
        target: { kind: 'editor', doc: documentNames.id(DOC_NAME) },
        from: 400,
        to: 900,
        height: 20000,
      }),
    ]);
  });

  test('Clear drops the unfinished scroll, and scrolling on after it is a new gesture', async () => {
    const scroller = tallEditorScroller();
    await scrollTo(scroller, 200);
    await clearLocalDiagnosticRecordings();
    vi.advanceTimersByTime(GESTURE_IDLE_MS);
    expect(await recordedScrolls()).toEqual([]);

    await scrollTo(scroller, 400);
    await clearLocalDiagnosticRecordings();
    await restingAt(scroller, 900);

    expect(await recordedScrolls()).toEqual([expect.objectContaining({ from: 400, to: 900 })]);
  });

  const writers: readonly [string, (scroller: HTMLElement) => void][] = [
    ['scrollTop', assignTopForTest],
    [
      'scrollTo',
      function scrollToTopForTest(scroller) {
        scroller.scrollTo({ top: 0 });
      },
    ],
    [
      'scroll',
      function scrollToOriginForTest(scroller) {
        scroller.scroll(0, 0);
      },
    ],
    [
      'scrollBy',
      function scrollBackForTest(scroller) {
        scroller.scrollBy(0, -5000);
      },
    ],
    [
      'scrollIntoView',
      function revealFirstChildForTest(scroller) {
        scroller.firstElementChild?.scrollIntoView();
      },
    ],
  ];

  test.each(writers)(
    'a drop to the top through %s that nothing claimed is a jump, naming that method and its caller',
    async (method, write) => {
      const scroller = tallEditorScroller();
      await restingAt(scroller, 5000);

      await afterScroll(scroller, () => write(scroller));

      const [jump] = await recordedJumps();
      expect(jump).toEqual(
        expect.objectContaining({
          target: { kind: 'editor', doc: documentNames.id(DOC_NAME) },
          before: { top: 5000, height: 20000, client: 300 },
          after: { top: 0, height: 20000, client: 300 },
          lastInput: null,
          find: { open: false },
          writer: { method, ago: 0 },
        }),
      );
      expect(jump?.stack).toContain(write.name);
    },
  );

  test.for<[string, (scroller: HTMLElement) => void]>([
    [
      'the person turned the wheel',
      () => window.dispatchEvent(new WheelEvent('wheel', { deltaY: -5000 })),
    ],
    [
      'the person pressed a key that moves the page',
      () => window.dispatchEvent(keydown({ key: 'Home' })),
    ],
    ['a restore took the scroller', (scroller) => onTestFinished(holdScrollClaim(scroller))],
  ])('a drop to the top right after %s is not a jump', async ([, claim]) => {
    const scroller = tallEditorScroller();
    await restingAt(scroller, 5000);

    claim(scroller);
    await scrollTo(scroller, 0);

    expect(await recordedJumps()).toEqual([]);
  });

  test.for<[string, Event, object]>([
    ['Escape', keydown({ key: 'Escape' }), { type: 'key', key: 'Escape' }],
    ['a typed letter, which it does not name', keydown({ key: 'q' }), { type: 'key' }],
    ['a click', new PointerEvent('pointerdown'), { type: 'pointer' }],
  ])('a jump a program makes right after %s is still a jump', async ([, input, lastInput]) => {
    const scroller = tallEditorScroller();
    await restingAt(scroller, 5000);

    window.dispatchEvent(input);
    vi.advanceTimersByTime(INPUT_QUIET_MS - 1);
    await scrollTo(scroller, 0);

    expect(await recordedJumps()).toEqual([
      expect.objectContaining({
        lastInput: { ...lastInput, ago: INPUT_QUIET_MS - 1 },
        writer: { method: 'scrollTop', ago: 0 },
      }),
    ]);
  });

  test('a drop no code wrote, right after a click, is not a jump, but is one after a quiet spell', async () => {
    const scroller = tallEditorScroller();
    const shrinkPage = () =>
      afterScroll(scroller, () =>
        scroller.firstElementChild?.setAttribute('style', 'height:400px'),
      );
    await restingAt(scroller, 5000);

    window.dispatchEvent(new PointerEvent('pointerdown'));
    vi.advanceTimersByTime(INPUT_QUIET_MS - 1);
    await shrinkPage();

    scroller.firstElementChild?.setAttribute('style', 'height:20000px');
    await restingAt(scroller, 5000);
    await shrinkPage();

    expect(await recordedJumps()).toEqual([
      expect.objectContaining({
        lastInput: { type: 'pointer', ago: INPUT_QUIET_MS - 1 + QUIET_SPELL_MS },
        writer: null,
      }),
    ]);
  });

  test('the visual editor scrolling its caret into view is named as the writer', async () => {
    const scroller = tallEditorScroller();
    scroller.replaceChildren();
    const editor = new Editor({
      element: scroller,
      extensions: sharedExtensions,
      content: Array.from({ length: 300 }, (_, index) => `<p>Synthetic line ${index}</p>`).join(''),
    });
    const stopEditRecording = recordWysiwygEditOperations(editor, DOC_NAME);
    onTestFinished(() => {
      stopEditRecording();
      editor.destroy();
    });
    editor.commands.setTextSelection(1);
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();
    await expect.poll(() => scroller.scrollHeight).toBeGreaterThan(3000);
    await restingAt(scroller, 3000);
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') editor.commands.focus();
    };
    window.addEventListener('keydown', closeOnEscape);
    onTestFinished(() => window.removeEventListener('keydown', closeOnEscape));

    await afterScroll(scroller, () => userEvent.keyboard('{Escape}'));

    expect(scroller.scrollTop).toBeLessThan(300);
    const [jump] = await recordedJumps();
    expect(jump).toEqual(
      expect.objectContaining({
        target: { kind: 'editor', doc: documentNames.id(DOC_NAME) },
        lastInput: expect.objectContaining({ type: 'key', key: 'Escape' }),
        writer: expect.objectContaining({ method: 'editor-selection' }),
      }),
    );
  });

  test('a jump reports the open find bar and the input before it', async () => {
    const bar = document.createElement('search');
    bar.dataset.testid = 'find-replace-bar';
    bar.dataset.findCurrent = '1';
    bar.dataset.findTotal = '4';
    document.body.append(bar);
    const scroller = tallEditorScroller();
    window.dispatchEvent(keydown({ key: 'End' }));
    await restingAt(scroller, 5000);

    await scrollTo(scroller, 0);

    expect(await recordedJumps()).toEqual([
      expect.objectContaining({
        find: { open: true, current: 1, total: 4 },
        lastInput: { type: 'key', combination: 'End', ago: QUIET_SPELL_MS },
      }),
    ]);
  });
});
