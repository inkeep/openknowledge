import { Editor, getSchema } from '@tiptap/core';
import { EditorState, Plugin, type PluginKey, Selection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { switchBrainScope } from '@/lib/brain-scope';
import { bindingStalenessGuardPlugin } from './binding-staleness-guard';
import { sharedExtensions } from './extensions/shared';
import {
  appendToParagraph,
  applyRemoteChange,
  buildSeededPatternDProvider,
  fakeClipboard,
} from './pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const schema = getSchema(sharedExtensions);

const REMOTE_PROVIDER_ORIGIN = Object.freeze({ kind: 'remote-provider-stand-in' });

function setFragmentParagraph(fragment: Y.XmlFragment, text: string): void {
  fragment.delete(0, fragment.length);
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  fragment.insert(0, [paragraph]);
}

type YSyncStandInState = Record<string, unknown>;

function createYSyncStandIn(binding?: HarnessOptions['binding']): Plugin<YSyncStandInState> {
  return new Plugin<YSyncStandInState>({
    key: ySyncPluginKey as unknown as PluginKey<YSyncStandInState>,
    state: {
      init: () => ({
        snapshot: null,
        prevSnapshot: null,
        isChangeOrigin: false,
        ...(binding ? { binding } : {}),
      }),
      apply: (tr, pluginState) => {
        const change = tr.getMeta(ySyncPluginKey) as YSyncStandInState | undefined;
        const next: YSyncStandInState =
          change === undefined ? { ...pluginState } : { ...pluginState, ...change };
        next.isChangeOrigin = change !== undefined && !!change.isChangeOrigin;
        return next;
      },
    },
  });
}

function dispatchYSyncRerender(view: EditorView, fragment: Y.XmlFragment): void {
  const next = yXmlFragmentToProseMirrorRootNode(fragment, view.state.schema);
  const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, next.content);
  tr.setMeta(ySyncPluginKey, { isChangeOrigin: true, isUndoRedoOperation: false });
  view.dispatch(tr);
}

function dispatchSnapshotExitRerender(view: EditorView, fragment: Y.XmlFragment): void {
  const next = yXmlFragmentToProseMirrorRootNode(fragment, view.state.schema);
  const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, next.content);
  tr.setMeta(ySyncPluginKey, { snapshot: null, prevSnapshot: null });
  view.dispatch(tr);
}

function flushDetection(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface HarnessOptions {
  documentPath?: string;
  seedText?: string;
  simulatedBinding?: 'none' | 'registered-before-guard' | 'registered-after-guard';
  onWedged?: (detail: { externalSeq: number; appliedSeq: number }) => void;
  binding?: { _prosemirrorChanged?: (doc: unknown) => void };
}

interface GuardHarness {
  documentPath: string;
  ydoc: Y.Doc;
  fragment: Y.XmlFragment;
  view: EditorView;
  wedgedCalls: Array<{ externalSeq: number; appliedSeq: number }>;
  remoteReplace(text: string): void;
  localType(char?: string): boolean;
  destroy(): void;
}

const activeHarnesses: GuardHarness[] = [];

afterEach(() => {
  for (const harness of activeHarnesses.splice(0)) {
    harness.destroy();
  }
});

function createHarness(options: HarnessOptions = {}): GuardHarness {
  const documentPath = options.documentPath ?? `staleness-guard-${crypto.randomUUID()}`;
  const simulatedBinding = options.simulatedBinding ?? 'none';
  const ydoc = new Y.Doc();
  const fragment = ydoc.getXmlFragment('default');
  ydoc.transact(() => setFragmentParagraph(fragment, options.seedText ?? 'seed'));

  let viewRef: EditorView | null = null;
  const bindingHandler = (_events: unknown, transaction: Y.Transaction): void => {
    if (transaction.origin === ySyncPluginKey) return;
    if (viewRef) dispatchYSyncRerender(viewRef, fragment);
  };
  if (simulatedBinding === 'registered-before-guard') {
    fragment.observeDeep(bindingHandler);
  }

  const wedgedCalls: Array<{ externalSeq: number; appliedSeq: number }> = [];
  const state = EditorState.create({
    schema,
    doc: yXmlFragmentToProseMirrorRootNode(fragment, schema),
    plugins: [
      createYSyncStandIn(options.binding),
      bindingStalenessGuardPlugin({
        fragment,
        documentPath,
        onWedged: (detail: { externalSeq: number; appliedSeq: number }) => {
          wedgedCalls.push(detail);
          options.onWedged?.(detail);
        },
      }),
    ],
  });
  const view = new EditorView(document.createElement('div'), { state });
  viewRef = view;

  if (simulatedBinding === 'registered-after-guard') {
    fragment.observeDeep(bindingHandler);
  }

  const harness: GuardHarness = {
    documentPath,
    ydoc,
    fragment,
    view,
    wedgedCalls,
    remoteReplace(text: string): void {
      ydoc.transact(() => setFragmentParagraph(fragment, text), REMOTE_PROVIDER_ORIGIN);
    },
    localType(char = 'x'): boolean {
      const before = view.state.doc.textContent;
      view.dispatch(view.state.tr.insertText(char));
      return view.state.doc.textContent !== before;
    },
    destroy(): void {
      if (simulatedBinding !== 'none') {
        fragment.unobserveDeep(bindingHandler);
      }
      view.destroy();
      ydoc.destroy();
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

describe('counter semantics', () => {
  test('a wedged external burst is reported once, deferred, with the full backlog', async () => {
    const harness = createHarness();
    harness.remoteReplace('remote one');
    harness.remoteReplace('remote two');
    harness.remoteReplace('remote three');
    expect(harness.wedgedCalls).toHaveLength(0);
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(1);
    const detail = harness.wedgedCalls[0];
    if (!detail) throw new Error('unreachable: length asserted above');
    expect(detail.externalSeq - detail.appliedSeq).toBe(3);
  });

  test('ONE y-sync re-render apply heals a multi-update backlog (catch-up, not increment)', async () => {
    const harness = createHarness();
    harness.remoteReplace('remote one');
    harness.remoteReplace('remote two');
    harness.remoteReplace('remote three');
    await flushDetection();
    expect(harness.localType()).toBe(false);
    dispatchYSyncRerender(harness.view, harness.fragment);
    expect(harness.view.state.doc.textContent).toContain('remote three');
    expect(harness.localType()).toBe(true);
  });

  test("the binding's own PM→Y write-back origin does not count as external", async () => {
    const harness = createHarness();
    harness.ydoc.transact(
      () => setFragmentParagraph(harness.fragment, 'self write-back'),
      ySyncPluginKey,
    );
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(0);
    expect(harness.localType()).toBe(true);
  });

  test('Y transactions that do not touch the fragment do not open a backlog', async () => {
    const harness = createHarness();
    const ytext = harness.ydoc.getText('source');
    harness.ydoc.transact(() => {
      ytext.insert(0, 'frontmatter edit\n');
    }, REMOTE_PROVIDER_ORIGIN);
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(0);
    expect(harness.localType()).toBe(true);
  });
});

describe('publication gate', () => {
  test('while diverged, every transaction without y-sync meta is blocked — including selection-only', async () => {
    const harness = createHarness({ seedText: 'long enough to move a cursor' });
    harness.remoteReplace('remote fix');
    expect(harness.localType()).toBe(false);

    const selectionBefore = harness.view.state.selection;
    const target = Selection.atEnd(harness.view.state.doc);
    expect(target.eq(selectionBefore)).toBe(false);
    harness.view.dispatch(harness.view.state.tr.setSelection(target));
    expect(harness.view.state.selection.eq(selectionBefore)).toBe(true);

    await flushDetection();
    expect(harness.localType()).toBe(false);
  });

  test('only the y-sync apply that brings the missed change in reopens the gate', async () => {
    const harness = createHarness();
    harness.remoteReplace('remote fix');
    await flushDetection();
    expect(harness.localType()).toBe(false);

    harness.view.dispatch(harness.view.state.tr.setMeta(ySyncPluginKey, { isChangeOrigin: false }));
    expect(harness.localType()).toBe(false);

    dispatchYSyncRerender(harness.view, harness.fragment);
    expect(harness.view.state.doc.textContent).toContain('remote fix');

    expect(harness.localType()).toBe(true);
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(1);
  });

  test('snapshot mode suppresses both the gate and the wedge trigger; the exit re-render realigns', async () => {
    const harness = createHarness();
    harness.view.dispatch(
      harness.view.state.tr.setMeta(ySyncPluginKey, {
        snapshot: Y.snapshot(harness.ydoc),
        prevSnapshot: Y.snapshot(harness.ydoc),
      }),
    );

    harness.remoteReplace('remote while snapshotted');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(0);
    expect(harness.localType()).toBe(true);

    dispatchSnapshotExitRerender(harness.view, harness.fragment);
    expect(harness.view.state.doc.textContent).toContain('remote while snapshotted');
    expect(harness.localType()).toBe(true);
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(0);
  });
});

describe('wedge trigger', () => {
  test('fires once per divergence episode across repeated wedged bumps; the gate keeps blocking', async () => {
    const harness = createHarness();
    harness.remoteReplace('remote one');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(1);

    harness.remoteReplace('remote two');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(1);
    expect(harness.localType()).toBe(false);
  });

  test('destroying the view unregisters the fragment observer', async () => {
    const harness = createHarness();
    harness.view.destroy();
    harness.ydoc.transact(
      () => setFragmentParagraph(harness.fragment, 'after destroy'),
      REMOTE_PROVIDER_ORIGIN,
    );
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(0);
  });

  test('a throwing onWedged is contained and recovery re-attempts on the next external bump', async () => {
    let shouldThrow = true;
    const harness = createHarness({
      onWedged: () => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('simulated recycle failure');
        }
      },
    });
    harness.remoteReplace('remote one');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(1);
    expect(harness.localType()).toBe(false);
    harness.remoteReplace('remote two');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(2);
  });

  test('a healed divergence ends the episode: a later re-wedge reports again', async () => {
    const harness = createHarness();
    harness.remoteReplace('remote one');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(1);

    dispatchYSyncRerender(harness.view, harness.fragment);
    expect(harness.localType()).toBe(true);

    harness.remoteReplace('remote two');
    await flushDetection();
    expect(harness.wedgedCalls).toHaveLength(2);
    expect(harness.localType()).toBe(false);
  });

  test('a page asks to be reopened at most three times a minute per brain, blocking writes throughout', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    switchBrainScope({ brainPath: '/team/a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const documentPath = `rate-cap-${crypto.randomUUID()}`;
    async function wedgeReports(): Promise<boolean> {
      const harness = createHarness({ documentPath });
      harness.remoteReplace('remote');
      await flushDetection();
      expect(harness.localType()).toBe(false);
      return harness.wedgedCalls.length === 1;
    }

    const withinAMinute: boolean[] = [];
    for (let wedge = 0; wedge < 4; wedge += 1) {
      withinAMinute.push(await wedgeReports());
      vi.setSystemTime(Date.now() + 19_000);
    }
    vi.setSystemTime(Date.now() + 60_000);

    expect(withinAMinute).toEqual([true, true, true, false]);
    expect(await wedgeReports()).toBe(true);
    expect(await wedgeReports()).toBe(true);
    expect(await wedgeReports()).toBe(true);

    switchBrainScope({ brainPath: '/team/b' });
    const page = createHarness({
      documentPath,
      onWedged: () => dispatchYSyncRerender(page.view, page.fragment),
    });
    document.body.append(page.view.dom);
    onTestFinished(() => page.view.dom.remove());
    page.remoteReplace('new page');
    expect(page.view.dom.textContent).toBe('seed');
    await flushDetection();
    expect(page.view.dom.textContent).toBe('new page');
  });
});

describe('binding write-back seam', () => {
  function invokeWriteBack(harness: GuardHarness): void {
    const syncState = ySyncPluginKey.getState(harness.view.state) as {
      binding?: { _prosemirrorChanged?: (doc: unknown) => void };
    };
    syncState.binding?._prosemirrorChanged?.(harness.view.state.doc);
  }

  test('while diverged the seam refuses to publish; after catch-up it publishes again', async () => {
    const published: unknown[] = [];
    const harness = createHarness({
      binding: {
        _prosemirrorChanged: (doc: unknown) => {
          published.push(doc);
        },
      },
    });

    invokeWriteBack(harness);
    expect(published).toHaveLength(1);

    harness.remoteReplace('remote fix');
    invokeWriteBack(harness);
    expect(published).toHaveLength(1);
    await flushDetection();
    invokeWriteBack(harness);
    expect(published).toHaveLength(1);

    dispatchYSyncRerender(harness.view, harness.fragment);
    invokeWriteBack(harness);
    expect(published).toHaveLength(2);
  });
});

describe('no false positives on healthy bindings', () => {
  for (const order of ['registered-before-guard', 'registered-after-guard'] as const) {
    test(`rapid external stream interleaved with local typing stays open (binding ${order})`, async () => {
      const harness = createHarness({ simulatedBinding: order });
      for (let i = 0; i < 15; i++) {
        harness.remoteReplace(`remote ${i}`);
        expect(harness.localType()).toBe(true);
      }
      await flushDetection();
      expect(harness.wedgedCalls).toHaveLength(0);
      expect(harness.view.state.doc.textContent).toContain('remote 14');
    });
  }
});

test('words typed on a page that missed a change never overwrite it, and the page asks to be reopened', async () => {
  const { ydoc, fragment, provider, cleanup } = buildSeededPatternDProvider('missed-change');
  onTestFinished(cleanup);
  const onWedged = vi.fn();
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
      onWedged,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  const { view } = editor;
  const dispatch = view.dispatch.bind(view);
  vi.spyOn(view, 'dispatch').mockImplementation((transaction) => {
    if (transaction.getMeta(ySyncPluginKey) === undefined) dispatch(transaction);
  });

  applyRemoteChange(ydoc, (remote) =>
    appendToParagraph(remote.getXmlFragment('default'), 0, ', fixed by someone else'),
  );
  await userEvent.click(view.dom);
  await userEvent.keyboard('typed over the old words');

  expect(view.dom.textContent).not.toContain('fixed by someone else');
  expect(fragment.toString()).toBe('<paragraph>hello world, fixed by someone else</paragraph>');
  expect(onWedged).toHaveBeenCalledTimes(1);
});
