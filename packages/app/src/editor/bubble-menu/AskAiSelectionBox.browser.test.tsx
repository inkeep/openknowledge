import { Toolbar } from '@base-ui/react/toolbar';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor, isMacOS } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as keyboardUser, page } from 'vitest/browser';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';

const directory = vi.hoisted(() => ({
  dana: { userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully', email: 'dana@example.com' },
  writes: [] as string[],
}));
vi.mock('@/comments/v1-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/comments/v1-client')>();
  const write = (name: string) =>
    vi.fn(async () => {
      directory.writes.push(name);
      return { ok: false as const, reason: 'unavailable' as const };
    });
  return {
    ...actual,
    applyCommentOperation: write('applyCommentOperation'),
    replyToCommentThread: write('replyToCommentThread'),
    updateCommentThread: write('updateCommentThread'),
  };
});
vi.mock('@/components/emoji-picker', async () => {
  const { Button } = await import('@/components/ui/base-button');
  return {
    FrimousseEmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
      <Button onClick={() => onSelect('😀')}>grinning face</Button>
    ),
  };
});
vi.mock('@/editor/extensions/wiki-link-suggestion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/extensions/wiki-link-suggestion')>()),
  fetchPages: async () => [{ documentPath: 'notes/plan.md', title: 'Plan', kind: 'page' }],
}));

import {
  type AskAiAboutSelectionRequest,
  requestAskAiBox,
  subscribeToAskAiAboutSelection,
} from '@/components/handoff/ask-ai-selection-events';
import { ReportBugMenuTrigger } from '@/components/ReportBugMenuTrigger';
import { Button } from '@/components/ui/base-button';
import { sharedExtensions } from '@/editor/extensions/shared';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { playAnimationsAtTheirOwnSpeed } from '../../../tests/foundation/animation-speed';
import { paintsOnTop } from '../../../tests/foundation/paints-on-top.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AskAiBubbleButton } from './AskAiBubbleButton';
import { AskAiSelectionBox } from './AskAiSelectionBox';
import { selectionShowsBubbleMenu } from './bubble-menu-state';
import { FootnoteBubbleButton } from './FootnoteBubbleButton';

const DOC = 'guides/setup';
const PASSAGE = 'Then run the build.';
const editors: Editor[] = [];

const SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const BRAIN_ID =
  parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

beforeEach(() => {
  enterBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the brain id parses'),
    },
    server: window.location.origin,
  });
});

function editorWithSelection(): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: `<p>Install the CLI first. ${PASSAGE}</p>`,
  });
  editors.push(editor);
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(PASSAGE)) {
      from = pos + node.text.indexOf(PASSAGE);
    }
  });
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  return editor;
}

function askAi(editor: Editor, active = true, documentPath = DOC) {
  return (
    <>
      <Toolbar.Root>
        <AskAiBubbleButton />
      </Toolbar.Root>
      <AskAiSelectionBox editor={editor} documentPath={documentPath} active={active} />
      <Button className="fixed end-0 bottom-0">Elsewhere</Button>
    </>
  );
}

function renderAskAi(editor: Editor, active = true) {
  return renderWithI18n(askAi(editor, active));
}

function pressAway(): Promise<void> {
  return keyboardUser.click(screen.getByRole('button', { name: 'Elsewhere' }));
}

async function openBox(): Promise<HTMLElement> {
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
  });
  const field = await screen.findByRole('textbox', { name: 'Ask about this passage' });
  await waitFor(() => expect(document.activeElement).toBe(field));
  await screen.findByRole('button', { name: 'Send' });
  return field;
}

async function typeInBox(field: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    const paragraph = field.querySelector('p');
    if (paragraph === null) throw new Error('The Ask AI box has no paragraph');
    paragraph.textContent = text;
    const line = paragraph.firstChild;
    if (line !== null) document.getSelection()?.collapse(line, text.length);
    fireEvent.input(field);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function boxParagraph(field: HTMLElement): HTMLParagraphElement {
  const paragraph = field.querySelector('p');
  if (paragraph === null) throw new Error('The Ask AI box has no paragraph');
  return paragraph;
}

async function typeOnNewLine(field: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    const paragraph = boxParagraph(field);
    const line = document.createTextNode(text);
    paragraph.insertBefore(line, paragraph.querySelector('br.ProseMirror-trailingBreak'));
    document.getSelection()?.collapse(line, text.length);
    fireEvent.input(field);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function askForBox(): boolean {
  let taken = false;
  act(() => {
    taken = requestAskAiBox();
  });
  return taken;
}

function highlightedPassage(editor: Editor): string {
  return [...editor.view.dom.querySelectorAll('[data-ask-ai-passage]')]
    .map((element) => element.textContent)
    .join('');
}

function captureAskAiRequests(): {
  requests: Omit<AskAiAboutSelectionRequest, 'onSettled'>[];
  stop: () => void;
} {
  const requests: Omit<AskAiAboutSelectionRequest, 'onSettled'>[] = [];
  const stop = subscribeToAskAiAboutSelection(({ onSettled: _onSettled, ...request }) =>
    requests.push(request),
  );
  return { requests, stop };
}

const SELECTED_PASSAGE = expect.objectContaining({
  surface: 'wysiwyg',
  documentPath: DOC,
  markdown: PASSAGE,
});

function showCloudBrain(): LocalEndpointStandIn {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.members.list', () => brainMemberPage([directory.dana]));
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      windowKind: 'main',
      config: { mcpLauncher: 'cloud' },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'account-a' },
      workspaceId: 'workspace-a',
      brainId: BRAIN_ID,
    },
    name: 'Cloud notes',
  });
  return endpoint;
}

function memberListReads(endpoint: LocalEndpointStandIn): readonly string[] {
  return endpoint.requests
    .map((request) => request.url.pathname)
    .filter((pathname) => pathname.endsWith('/members'));
}

describe('@ mentions in the Ask AI box', () => {
  let endpoint: LocalEndpointStandIn;

  beforeEach(() => {
    directory.writes.length = 0;
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    setBrainRuntime(true);
    endpoint = showCloudBrain();
  });

  afterEach(() => {
    for (const editor of editors.splice(0)) {
      editor.view.dom.parentElement?.remove();
      editor.destroy();
    }
    __resetMentionDirectoryForTests();
    switchBrainScope({ brainPath: null });
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('typing @ offers the people and files a comment offers, but none of your agents', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const field = await openBox();

    await typeInBox(field, 'Ask @');

    await screen.findByRole('option', { name: /^Dana Scully/ });
    await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ });
    expect(
      screen.getAllByRole('option').filter((option) => option.textContent?.includes('Your agent')),
    ).toEqual([]);
  });

  test('choosing a person and a file puts their chips in the box, and Enter sends one card whose note carries them, writing nothing to comments', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Ask @Dan');
    await keyboardUser.click(await screen.findByRole('option', { name: /^Dana Scully/ }));
    expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Dana Scully');
    await typeInBox(field, 'Ask Dana Scully about @Pla');
    await keyboardUser.click(await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ }));
    expect(field.querySelector('[data-comment-file]')?.textContent).toBe('Plan');
    expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Dana Scully');
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: {
          text: 'Ask <@usr_7km2xp9qa4ls> about [Plan](/notes/plan.md)',
          mentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
        },
        submit: true,
      },
    ]);
    expect(memberListReads(endpoint)).toContain(`/v1/brains/${BRAIN_ID}/members`);
    expect(directory.writes).toEqual([]);
  });

  test('Enter while the picker is open picks the highlighted person, and only the next Enter sends', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Ask @Dan');
    await screen.findByRole('option', { name: /^Dana Scully/ });
    await userEvent.keyboard('{Enter}');

    expect(asked.requests).toEqual([]);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Dana Scully');
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: {
          text: 'Ask <@usr_7km2xp9qa4ls>',
          mentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
        },
        submit: true,
      },
    ]);
  });

  test('Escape with the picker open closes only the picker; the next Escape closes the box', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Ask @Dan');
    await screen.findByRole('option', { name: /^Dana Scully/ });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
  });

  test('Escape while composing text with an input method keeps the box and the question', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await typeInBox(field, 'Why does');

    fireEvent.compositionStart(field);
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    asked.stop();

    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    expect(field.textContent).toBe('Why does');
    expect(asked.requests).toEqual([]);
  });

  test('Escape with a mention highlighted closes only the suggestions and returns to the question', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await typeInBox(field, 'Ask @Dan');
    await screen.findByRole('option', { name: /^Dana Scully/ });

    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(asked.requests).toEqual([]);
  });

  test('Report a bug opened from the desktop menu paints above the box, which is on top again once it closes', async () => {
    const editor = editorWithSelection();
    renderWithI18n(
      <>
        <Toolbar.Root>
          <AskAiBubbleButton />
        </Toolbar.Root>
        <AskAiSelectionBox editor={editor} documentPath={DOC} active />
        <ReportBugMenuTrigger />
      </>,
    );
    const field = await openBox();
    await typeInBox(field, 'Why does the build need this step?');
    const box = screen.getByTestId('ask-ai-box');
    expect(paintsOnTop(box)).toBe(true);

    act(() => emitLocalMenuAction('report-bug', { launcherBorne: false }));
    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(paintsOnTop(box)).toBe(false);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Report a bug' })).toBeNull());
    await waitFor(() => expect(paintsOnTop(box)).toBe(true));
  });
});

function cleanUpEditors(): void {
  switchBrainScope({ brainPath: null });
  for (const editor of editors.splice(0)) {
    editor.view.dom.parentElement?.remove();
    editor.destroy();
  }
}

describe('the Ask AI box under a selection', () => {
  afterEach(() => {
    cleanUpEditors();
    localStorage.clear();
  });

  test('pressing Ask AI opens a box under the selection, focused, with the passage still highlighted', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
    });

    const field = await screen.findByRole('textbox', { name: 'Ask about this passage' });
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')).toBe(
      'Ask about this passage',
    );
    expect(highlightedPassage(editor)).toBe(PASSAGE);
  });

  test.for([
    ['the page', ({ view }: Editor) => view.dom],
    [
      "a block's own editor",
      ({ view }: Editor) => {
        const field = document.createElement('textarea');
        view.dom.after(field);
        return field;
      },
    ],
  ] as const)(
    '%s hands the keyboard straight to the question so the first letter reaches it',
    async ([, keyboardHolder]) => {
      const editor = editorWithSelection();
      renderAskAi(editor);
      const holder = keyboardHolder(editor);
      holder.focus();
      expect(document.activeElement).toBe(holder);

      act(() => {
        requestAskAiBox();
        expect(screen.getByRole('textbox', { name: 'Ask about this passage' })).toHaveFocus();
      });

      const field = await screen.findByRole('textbox', { name: 'Ask about this passage' });
      await waitFor(() => expect(document.activeElement).toBe(field));
    },
  );

  test('the caret of a kept question stays where a key moved it as soon as the box had the keyboard', async () => {
    playAnimationsAtTheirOwnSpeed();
    const editor = editorWithSelection();
    renderAskAi(editor);
    const kept = await openBox();
    await keyboardUser.keyboard('Kept{Escape}');
    await waitFor(() => expect(kept.isConnected).toBe(false));
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));

    const held: FrameRequestCallback[] = [];
    const frames = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((frame) => held.push(frame));
    onTestFinished(() => frames.mockRestore());
    askForBox();
    const field = screen.getByRole('textbox', { name: 'Ask about this passage' });
    expect(field).toHaveFocus();
    window.getSelection()?.collapse(boxParagraph(field).firstChild, 2);
    frames.mockRestore();
    expect(held).not.toHaveLength(0);
    for (const frame of held) frame(performance.now());

    await keyboardUser.keyboard('-');
    await waitFor(() => expect(field.textContent).toBe('Ke-pt'));
  });

  test('asking again while the box is open puts the keyboard back into it, and never takes it out of it', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const field = await openBox();
    editor.view.focus();
    expect(editor.view.hasFocus()).toBe(true);

    askForBox();

    await waitFor(() => expect(document.activeElement).toBe(field));
    act(() => {
      expect(requestAskAiBox()).toBe(true);
      expect(document.activeElement).toBe(field);
    });
  });

  test('Shift+Enter starts a new line, and Enter sends what you typed with the passage and closes the box', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Make it shorter');
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
    await typeOnNewLine(field, 'Keep the link');
    expect(field.textContent).toBe('Make it shorterKeep the link');
    expect(field.querySelectorAll('br:not(.ProseMirror-trailingBreak)')).toHaveLength(1);
    expect(asked.requests).toEqual([]);
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: { text: expect.any(String), mentions: [] },
        submit: true,
      },
    ]);
    const note = new Editor({
      extensions: sharedExtensions,
      content: getSharedMarkdownManager().parse(asked.requests[0]?.note?.text ?? ''),
    });
    editors.push(note);
    expect(note.getText()).toBe('Make it shorter\nKeep the link');
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    expect(highlightedPassage(editor)).toBe('');
  });

  test('a question pasted longer than a passage card can carry leaves the box whole', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();

    await userEvent.paste(`${'a'.repeat(3990)}${'b'.repeat(20)}`);
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: { text: `${'a'.repeat(3990)}${'b'.repeat(20)}`, mentions: [] },
        submit: true,
      },
    ]);
  });

  test('an empty box sends just the passage, from Enter or from the Send button', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();

    const field = await openBox();
    await typeInBox(field, '   ');
    await userEvent.keyboard('{Enter}');
    await openBox();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE, submit: true },
      { snapshot: SELECTED_PASSAGE, submit: true },
    ]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
  });

  test('Escape closes the box and sends nothing, leaving the passage selected in the editor', async () => {
    const editor = editorWithSelection();
    const { from, to } = editor.state.selection;
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'never mind');
    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    expect(highlightedPassage(editor)).toBe('');
    expect(editor.state.selection.from).toBe(from);
    expect(editor.state.selection.to).toBe(to);
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  });

  test('clicking away closes the box and sends nothing, and the question is there when it opens again over the same passage, even after asking about another', async () => {
    const editor = editorWithSelection();
    const { from, to } = editor.state.selection;
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await keyboardUser.keyboard('half a thought');

    await keyboardUser.click(field);
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await pressAway();
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    expect(asked.requests).toEqual([]);
    expect(editor.state.selection.empty).toBe(false);

    editor.commands.setTextSelection({ from: 1, to: 8 });
    expect((await openBox()).textContent).toBe('');
    await keyboardUser.keyboard('about this one{Enter}');
    expect(asked.requests).toHaveLength(1);
    editor.commands.setTextSelection({ from, to });
    expect((await openBox()).textContent).toBe('half a thought');

    await keyboardUser.keyboard('{Enter}');
    asked.stop();
    expect(asked.requests).toHaveLength(2);
    expect((await openBox()).textContent).toBe('');
  });

  test('showing another document closes the box, and the question is there on the way back, even in a new editor', async () => {
    const editor = editorWithSelection();
    const { rerender, unmount } = renderAskAi(editor);
    await openBox();
    await keyboardUser.keyboard('half a thought');

    rerender(askAi(editor, false));
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    rerender(askAi(editor));
    expect((await openBox()).textContent).toBe('half a thought');

    unmount();
    const otherPage = renderWithI18n(askAi(editorWithSelection(), true, 'guides/other'));
    expect((await openBox()).textContent).toBe('');
    otherPage.unmount();
    renderAskAi(editorWithSelection());
    expect((await openBox()).textContent).toBe('half a thought');
  });

  test('questions a missing agent kept from being sent are all there after agent setup, for that account in that brain only', async () => {
    const asker = { server: SERVER, accountId: 'account-setting-up' };
    const ownBrainId =
      parseCloudBrainId(crypto.randomUUID()) ?? expect.unreachable('the brain id parses');
    const cloudBrain = (account: typeof asker, brainId = ownBrainId) => ({
      brain: { host: 'cloud' as const, account, workspaceId: 'workspace-a', brainId },
      name: 'Cloud notes',
    });
    const otherBrainId =
      parseCloudBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77') ??
      expect.unreachable('the brain id parses');
    const show = (entry: Parameters<typeof enterBrain>[0]) => {
      switchBrainScope({ brainPath: null });
      enterBrain(entry);
      return renderAskAi(editorWithSelection());
    };
    const selectFirstWord = () => editors.at(-1)?.commands.setTextSelection({ from: 1, to: 8 });
    const stopAgentSetup = subscribeToAskAiAboutSelection((request) =>
      request.onSettled?.('failed'),
    );
    onTestFinished(stopAgentSetup);

    const before = show(cloudBrain(asker));
    await openBox();
    await keyboardUser.keyboard('half a thought');
    await pressAway();
    selectFirstWord();
    await openBox();
    await keyboardUser.keyboard('about this one{Enter}');
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    before.unmount();

    const strangers = [
      cloudBrain(asker, otherBrainId),
      cloudBrain({ server: SERVER, accountId: 'account-other' }),
    ];
    for (const stranger of strangers) {
      const elsewhere = show(stranger);
      expect((await openBox()).textContent).toBe('');
      elsewhere.unmount();
    }

    show(cloudBrain(asker));
    expect((await openBox()).textContent).toBe('half a thought');
    await pressAway();
    selectFirstWord();
    expect((await openBox()).textContent).toBe('about this one');

    stopAgentSetup();
    await keyboardUser.keyboard('{Enter}');
    expect((await openBox()).textContent).toBe('');
  });

  test('Enter right after the last keystroke sends and keeps the whole question', async () => {
    renderAskAi(editorWithSelection());
    const asked = captureAskAiRequests();
    onTestFinished(asked.stop);
    onTestFinished(subscribeToAskAiAboutSelection((request) => request.onSettled?.('failed')));
    const field = await openBox();
    await keyboardUser.keyboard('why this ste');

    act(() => {
      const line = field.querySelector('p')?.firstChild;
      if (!(line instanceof Text)) throw new Error('The Ask AI box holds no text');
      line.appendData('p');
      document.getSelection()?.collapse(line, line.length);
      fireEvent.keyDown(field, { key: 'Enter' });
    });

    expect(asked.requests.map(({ note }) => note?.text)).toEqual(['why this step']);
    expect((await openBox()).textContent).toBe('why this step');
  });

  async function sendQuestion(text: string) {
    const sent: AskAiAboutSelectionRequest[] = [];
    onTestFinished(subscribeToAskAiAboutSelection((request) => sent.push(request)));
    await openBox();
    await keyboardUser.keyboard(`${text}{Enter}`);
    const settle = sent[0]?.onSettled ?? expect.unreachable('the box hears how its question went');
    return { settle, notes: () => sent.map(({ note }) => note?.text) };
  }

  test.each(['failed', 'deduped'] as const)(
    'a question that comes back late as %s waits behind a newer one on the same passage',
    async (outcome) => {
      renderAskAi(editorWithSelection());
      const { settle, notes } = await sendQuestion('first question');
      await openBox();
      await keyboardUser.keyboard('second thoughts');
      await pressAway();

      settle(outcome);

      expect((await openBox()).textContent).toBe('second thoughts');
      await keyboardUser.keyboard('{Enter}');
      expect(notes()).toEqual(['first question', 'second thoughts']);
      expect((await openBox()).textContent).toBe('first question');
    },
  );

  test.each([
    ['nothing', '', undefined],
    ['a newer question', 'second thoughts', 'second thoughts'],
  ])(
    'a box open with %s sends just that when an older question comes back, which is there the next time',
    async (_, typed, note) => {
      renderAskAi(editorWithSelection());
      const { settle, notes } = await sendQuestion('first question');
      const field = await openBox();

      settle('failed');
      expect(field.textContent).toBe('');
      await keyboardUser.keyboard(`${typed}{Enter}`);

      expect(notes()).toEqual(['first question', note]);
      expect((await openBox()).textContent).toBe('first question');
    },
  );

  test('a question that a later try sent leaves the box, and an edited one stays', async () => {
    renderAskAi(editorWithSelection());
    const { settle } = await sendQuestion('first question');
    settle('failed');
    expect((await openBox()).textContent).toBe('first question');
    await pressAway();
    settle('started');
    expect((await openBox()).textContent).toBe('');

    settle('failed');
    await pressAway();
    await openBox();
    await keyboardUser.keyboard(', reworded');
    settle('started');
    await pressAway();
    expect((await openBox()).textContent).toBe('first question, reworded');
  });

  test('a question sent after the passage was restyled under it does not come back', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();
    await keyboardUser.keyboard('why this step');

    act(() => void editor.commands.setBold());
    await openBox();
    await keyboardUser.keyboard('{Enter}');
    asked.stop();
    expect(asked.requests).toHaveLength(1);

    act(() => void editor.commands.unsetBold());
    expect((await openBox()).textContent).toBe('');
  });

  test('an emoji picked for the question goes into it with the box still open, and a click in the page then closes both and puts the caret there', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const field = await openBox();
    await keyboardUser.keyboard('Why ');

    const emoji = screen.getByRole('button', { name: 'Emoji' });
    await keyboardUser.click(emoji);
    await keyboardUser.click(await screen.findByRole('button', { name: 'grinning face' }));

    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    expect(field.textContent).toBe('Why 😀');
    await waitFor(() => expect(document.activeElement).toBe(field));

    await keyboardUser.click(emoji);
    await screen.findByRole('dialog', { name: 'Emoji picker' });
    await keyboardUser.click(screen.getByText(PASSAGE, { exact: false }), {
      position: { x: 4, y: 4 },
    });
    await waitFor(() => expect(screen.queryByTestId('ask-ai-box')).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull();
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  });

  test("a passage selected in a line just typed stays selected when another person's cursor moves at that moment, and Ask AI opens on it", async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    editor.commands.focus('end');
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    await keyboardUser.keyboard(' Done.');
    const line = editor.view.dom.querySelector('p');
    const words = line?.firstChild;
    if (line == null || words == null) throw new Error('The page has no line of text');
    expect(line.textContent).toMatch(/ Done\.$/);
    expect(line.style.getPropertyValue('--ok-cv-h')).toBe('');

    document.getSelection()?.setBaseAndExtent(words, 0, words, 'Install the CLI'.length);
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dispatch(editor.state.tr.setMeta('anotherCursorMoved', true));

    expect(line.style.getPropertyValue('--ok-cv-h')).not.toBe('');
    await expect.poll(() => editor.state.selection.empty).toBe(false);
    expect(document.getSelection()?.toString()).toBe('Install the CLI');
    await openBox();
    expect(highlightedPassage(editor)).toBe('Install the CLI');
  });

  test('Enter that picks a character in an input method stays in the box', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
  });

  test('no box opens without a selection or for a document that is not in front', async () => {
    const editor = editorWithSelection();
    const inactive = renderAskAi(editor, false);
    expect(askForBox()).toBe(false);
    inactive.unmount();

    renderAskAi(editor);
    editor.commands.setTextSelection(1);
    expect(askForBox()).toBe(false);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();

    editor.commands.setTextSelection({ from: 1, to: 8 });
    expect(askForBox()).toBe(true);
    expect(await screen.findByTestId('ask-ai-box')).toBeTruthy();
  });
});

describe('Ask AI on table cells', () => {
  const SETUP_TABLE = `| Step | Command | Notes |
| --- | --- | --- |
| Install | \`pnpm install\` | Needs Node 24 |
| Build | \`pnpm build\` | |
| Start | \`pnpm start\` | Opens port 5173 |
`;

  afterEach(() => {
    cleanUpEditors();
    localStorage.clear();
  });

  function editorWithTable(): Editor {
    const element = document.createElement('div');
    document.body.append(element);
    const editor = new Editor({
      element,
      extensions: sharedExtensions,
      content: getSharedMarkdownManager().parse(SETUP_TABLE),
    });
    editors.push(editor);
    renderWithI18n(
      <>
        <Toolbar.Root>
          <FootnoteBubbleButton editor={editor} />
        </Toolbar.Root>
        {askAi(editor)}
      </>,
    );
    return editor;
  }

  const cell = (row: number, column: number) =>
    page.getByRole('row').nth(row).getByRole('cell').nth(column);
  const footnote = page.getByRole('button', { name: 'Convert selection to footnote' });
  const selectedCells = (editor: Editor) =>
    [...editor.view.dom.querySelectorAll('.selectedCell')].map((element) => element.textContent);

  test('cells dragged across open the box on those cells, which go to the draft as a table, with Footnote off', async () => {
    const editor = editorWithTable();
    const asked = captureAskAiRequests();
    const dragged = ['Install', 'pnpm install', 'Build', 'pnpm build'];

    await keyboardUser.dragAndDrop(cell(1, 0), cell(2, 1), { steps: 8 });
    expect(selectedCells(editor)).toEqual(dragged);
    await expect.element(footnote).toBeDisabled();
    await openBox();
    expect(
      [...editor.view.dom.querySelectorAll('[data-ask-ai-passage]')].map(
        (element) => element.textContent,
      ),
    ).toEqual(dragged);
    await keyboardUser.keyboard('What does each step do?{Alt>}{Enter}{/Alt}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: expect.objectContaining({
          markdown: '| Install | `pnpm install` |\n| - | - |\n| Build | `pnpm build` |',
        }),
        note: { text: 'What does each step do?', mentions: [] },
        submit: false,
      },
    ]);
  });

  test('a drag that ends on an empty cell still opens the box, and Footnote is off for one cell and for the whole page', async () => {
    const editor = editorWithTable();

    await keyboardUser.dragAndDrop(cell(1, 0), cell(2, 2), { steps: 8 });
    expect(selectedCells(editor)).toHaveLength(6);
    expect(selectionShowsBubbleMenu({ editor })).toBe(true);
    await expect.element(footnote).toBeDisabled();
    await openBox();
    await keyboardUser.keyboard('{Escape}');

    act(() => void editor.commands.setTextSelection({ from: 5, to: 7 }));
    await expect.element(footnote).toBeEnabled();
    const start = editor.view.posAtDOM(cell(3, 0).element(), 0) - 1;
    act(() => void editor.commands.setCellSelection({ anchorCell: start }));
    expect(selectedCells(editor)).toEqual(['Start']);
    await expect.element(footnote).toBeDisabled();
    act(() => void editor.commands.selectAll());
    expect(selectionShowsBubbleMenu({ editor })).toBe(true);
    await expect.element(footnote).toBeDisabled();
  });
});

describe('sending now or adding to the draft from the Ask AI box', () => {
  const modifier = isMacOS() ? 'Meta' : 'Control';

  afterEach(() => {
    cleanUpEditors();
  });

  async function reopenAfterReload(editor: Editor, rendered: { unmount: () => void }) {
    rendered.unmount();
    const again = renderAskAi(editor);
    await openBox();
    return again;
  }

  test('the button always sends, and its menu offers only Add to draft, which stages the passage unsent without becoming the button', async () => {
    const editor = editorWithSelection();
    const rendered = renderAskAi(editor);
    const asked = captureAskAiRequests();

    await openBox();
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send.textContent).toBe('Send');
    expect(send.getAttribute('aria-keyshortcuts')).toBe('Enter');
    await userEvent.click(screen.getByRole('button', { name: 'More send options' }));
    const menu = await screen.findByRole('menu', { name: 'Send options' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Add to draftSend later from chat(⌥ Enter|Alt Enter)$/),
    ]);
    expect(items[0]?.getAttribute('aria-keyshortcuts')).toBe('Alt+Enter');

    await userEvent.click(items[0] as HTMLElement);
    expect(asked.requests).toEqual([{ snapshot: SELECTED_PASSAGE, submit: false }]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();

    await reopenAfterReload(editor, rendered);
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE, submit: false },
      { snapshot: SELECTED_PASSAGE, submit: true },
    ]);
  });

  test('Option or Alt+Enter adds to the draft and Cmd or Ctrl+Enter sends, and neither changes the button', async () => {
    const editor = editorWithSelection();
    const rendered = renderAskAi(editor);
    const asked = captureAskAiRequests();

    await openBox();
    await keyboardUser.keyboard('{Alt>}{Enter}{/Alt}');
    expect(asked.requests).toEqual([{ snapshot: SELECTED_PASSAGE, submit: false }]);

    await reopenAfterReload(editor, rendered);
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    await keyboardUser.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE, submit: false },
      { snapshot: SELECTED_PASSAGE, submit: true },
    ]);
  });

  test('in a list item, Enter adds an item while Cmd or Ctrl+Enter sends and Option or Alt+Enter adds to the draft', async () => {
    const editor = editorWithSelection();
    const rendered = renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await keyboardUser.keyboard('- first');
    await waitFor(() => expect(field.querySelector('li')?.textContent).toBe('first'));
    await keyboardUser.keyboard('{Enter}');
    expect(field.querySelectorAll('li')).toHaveLength(2);
    expect(asked.requests).toEqual([]);
    await keyboardUser.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
    expect(asked.requests).toEqual([
      expect.objectContaining({ snapshot: SELECTED_PASSAGE, submit: true }),
    ]);

    rendered.unmount();
    renderAskAi(editor);
    const again = await openBox();
    await keyboardUser.keyboard('- second');
    await waitFor(() => expect(again.querySelector('li')?.textContent).toBe('second'));
    await keyboardUser.keyboard('{Alt>}{Enter}{/Alt}');
    asked.stop();

    expect(asked.requests).toEqual([
      expect.objectContaining({ submit: true }),
      expect.objectContaining({ snapshot: SELECTED_PASSAGE, submit: false }),
    ]);
  });

  test('Escape in the send menu closes only the menu; the next Escape closes the box and sends nothing', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();
    const trigger = screen.getByRole('button', { name: 'More send options' });

    await userEvent.click(trigger);
    const menu = await screen.findByRole('menu', { name: 'Send options' });
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    await keyboardUser.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await keyboardUser.keyboard('{Escape}');
    asked.stop();

    await waitFor(() => expect(screen.queryByTestId('ask-ai-box')).toBeNull());
    expect(asked.requests).toEqual([]);
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  });

  test('clicking in the open menu keeps the box open until an action is picked, and clicking away still closes it', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();

    await userEvent.click(screen.getByRole('button', { name: 'More send options' }));
    const menu = await screen.findByRole('menu', { name: 'Send options' });
    await keyboardUser.click(menu, { position: { x: 24, y: 2 } });
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    expect(paintsOnTop(menu)).toBe(true);

    await pressAway();
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
  });
});

describe('Ask AI in a file opened on its own', () => {
  afterEach(() => {
    for (const editor of editors.splice(0)) {
      editor.view.dom.parentElement?.remove();
      editor.destroy();
    }
    switchBrainScope({ brainPath: null });
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
  });

  test('a selection offers no Ask AI action, even before the file’s server answers', async () => {
    setBrainRuntime(true);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        windowKind: 'lone-file',
        config: { mcpLauncher: 'cloud' },
        agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
      },
    });
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:4311',
        documentName: DOC,
        fileName: 'setup.md',
        path: '/Users/me/guides/setup.md',
      },
      await loneFileDigest('/Users/me/guides/setup.md'),
    );

    renderAskAi(editorWithSelection());

    expect(screen.queryByRole('button', { name: 'Ask AI' })).toBeNull();
    expect(requestAskAiBox()).toBe(false);
  });
});
