import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { MentionRecencyContext } from '@/components/acp/mention-recency-context';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import {
  attachmentChipEvidence,
  collectImageParts,
  DROP_TEST_FILE_NAME,
  DROP_TEST_PNG_BASE64,
  dropRefusalText,
  makeImageFile,
  stagedPathOf,
  stagingBridge,
} from '@/editor/composer-drop.test-helper';
import { EMPTY_MENTION_RECENCY } from '@/editor/composer-mention/composer-mention';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { saveStickyAgent } from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const toastMessages: string[] = [];
vi.doMock('@/lib/toast', async (load) => {
  const actual = await load<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice: import('@/lib/toast').Notice) {
        if (typeof notice.title === 'string') toastMessages.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

vi.doMock('@/components/handoff/TargetIcon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/TargetIcon')>();
  return {
    ...actual,
    TargetIcon: ({ id }: { id: string }) => <span data-testid={`target-icon-${id}`} />,
  };
});

let installStates: Record<string, { installed: boolean | null }> = {};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: installStates, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});

const dispatchCalls: Array<{ target: string; input: unknown }> = [];
vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({
      dispatch: (target: string, input: unknown) => {
        dispatchCalls.push({ target, input });
        return Promise.resolve({ ok: true });
      },
    }),
  };
});

vi.doMock('@/editor/active-editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/active-editor')>();
  return { ...actual, getVisibleEditorForDoc: () => null };
});

vi.doMock('@/components/doc-panel-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/doc-panel-events')>();
  return { ...actual, requestDocPanelTab: () => {} };
});

const { UserMessageEditor } = await import('@/components/acp/UserMessageActions');
const { CreatePromptComposer } = await import('@/components/empty-state/CreatePromptComposer');

type DesktopDouble = {
  readonly [Member in keyof OkDesktopBridge]?: OkDesktopBridge[Member] extends (
    ...args: never[]
  ) => unknown
    ? OkDesktopBridge[Member]
    : Partial<OkDesktopBridge[Member]>;
};

function installDesktop(double: DesktopDouble): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: double });
}

function transferOf(files: readonly File[]): DataTransfer {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

function dispatchDrag(target: Element, type: string, dataTransfer: DataTransfer): DragEvent {
  const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function dropImageOn(target: Element, file = makeImageFile()): void {
  const dataTransfer = transferOf([file]);
  for (const type of ['dragenter', 'dragover', 'drop']) dispatchDrag(target, type, dataTransfer);
}

function recordDropEffect(dataTransfer: DataTransfer): () => DataTransfer['dropEffect'] {
  let effect = dataTransfer.dropEffect;
  Object.defineProperty(dataTransfer, 'dropEffect', {
    configurable: true,
    get: () => effect,
    set: (value: DataTransfer['dropEffect']) => {
      effect = value;
    },
  });
  return () => effect;
}

function expectDragOverIsCancelled(target: Element): void {
  const dataTransfer = transferOf([makeImageFile()]);
  const dropEffect = recordDropEffect(dataTransfer);
  const event = dispatchDrag(target, 'dragover', dataTransfer);
  expect(event.defaultPrevented).toBe(true);
  expect(dropEffect()).toBe('copy');
}

function pasteOn(target: Element, clipboardData: DataTransfer): void {
  act(() => {
    target.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    );
  });
}

async function pressEnterIn(input: HTMLElement): Promise<void> {
  await userEvent.click(input);
  await waitFor(() => expect(input.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('{Enter}');
}

async function expectDropIsRefusedWithAReason(textbox: Element) {
  expectDragOverIsCancelled(textbox);
  dropImageOn(textbox);
  await waitFor(() => {
    expect(dropRefusalText()).not.toBe('');
  });
  expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).toBeNull();
  expect(toastMessages).toEqual([]);
}

function createTextbox(): Promise<HTMLElement> {
  return screen.findByRole('textbox', { name: 'Ask an agent' });
}

function renderCreateComposer() {
  return renderWithI18n(<CreatePromptComposer scenario="new-project" />);
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = {
    'claude-code': { installed: true },
    codex: { installed: true },
    cursor: { installed: true },
  };
  toastMessages.length = 0;
  dispatchCalls.length = 0;
  window.localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  consoleErrorSpy.mockRestore();
  delete window.okDesktop;
});

describe('every ComposerMentionInput surface either refuses the drop with a reason or defers it to its host', () => {
  test('UserMessageEditor resend composer defers the drop to its host panel', async () => {
    const hostDrops: string[] = [];
    renderWithI18n(
      <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- test-harness drop-target probe standing in for the host panel — drop is a pointer-only affordance, mirroring ThreadView's real drop host.
        onDrop={(event) => {
          hostDrops.push(...Array.from(event.dataTransfer.files).map((file) => file.name));
        }}
      >
        <MentionRecencyContext value={EMPTY_MENTION_RECENCY}>
          <UserMessageEditor
            initialText="try again with the screenshot"
            currentAgent={{ source: 'registry', id: 'claude-acp', name: 'Claude Agent' }}
            canSendHere
            onCancel={() => {}}
            onSend={() => Promise.resolve()}
          />
        </MentionRecencyContext>
      </div>,
    );
    const textbox = await screen.findByRole('textbox', { name: /edit and send again/i });

    expect(textbox.textContent).toBe('try again with the screenshot');

    dropImageOn(textbox, makeImageFile());

    expect(hostDrops).toEqual([DROP_TEST_FILE_NAME]);
    expect(dropRefusalText()).toBe('');
    expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).toBeNull();
  });

  test('empty-state CreatePromptComposer with a link-opened desktop target', async () => {
    saveStickyAgent('cursor');
    renderCreateComposer();
    const textbox = await createTextbox();

    await expectDropIsRefusedWithAReason(textbox);
    expect(dropRefusalText()).toContain('opens via a link');
  });
});

describe('the empty-state CreatePromptComposer with an in-app agent thread target', () => {
  test.each(['Desktop', 'browser'] as const)(
    '%s ordinary text paste remains editable text',
    async (host) => {
      if (host === 'Desktop') installDesktop({ getPathForFile: () => null });
      registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
      renderCreateComposer();
      const textbox = await createTextbox();
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'ordinary pasted text');
      pasteOn(textbox, clipboardData);
      await waitFor(() => expect(textbox.textContent).toBe('ordinary pasted text'));
      expect(document.querySelector('[data-testid$="-pending-upload"]')).toBeNull();
      expect(document.querySelector('[data-testid$="-pending-attachment"]')).toBeNull();
      expect(toastMessages).toEqual([]);
    },
  );

  test('empty-state keeps staging refusals after launching the ready subset', async () => {
    installDesktop({
      getPathForFile: (file: File) =>
        file.name === 'refused.pdf' ? null : `/Downloads/${file.name}`,
      chatAttachments: {
        dispatch: async (request: ChatAttachmentRequest) =>
          request.kind === 'stage'
            ? { ok: false, reason: 'storage-failed' }
            : stagingBridge().dispatch(request),
      },
    });
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read these files' }] }],
    });
    const launches: AgentThreadLaunchDetail[] = [];
    const stop = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
      queueMicrotask(() => detail.onSettled?.(true));
    });
    try {
      renderCreateComposer();
      const textbox = await createTextbox();
      for (const name of ['refused.pdf', 'ready.pdf'])
        dropImageOn(textbox, new File(['x'], name, { type: 'application/pdf' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('refused.pdf'));
      await waitFor(() => expect(attachmentChipEvidence('ready.pdf')).not.toBeNull());
      await userEvent.click(screen.getByTestId('create-with-agent'));
      await waitFor(() => expect(launches).toHaveLength(1));
      expect(launches[0]?.attachments).toMatchObject([{ path: stagedPathOf('ready.pdf') }]);
      expect(screen.getByRole('alert').textContent).toContain(
        "Couldn't save a copy of refused.pdf to attach it.",
      );
      await userEvent.click(screen.getByRole('button', { name: 'Remove refused.pdf' }));
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      stop();
    }
  });

  test('a prompt typed after an empty Send reaches the launched thread with its dropped image', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    const launches: AgentThreadLaunchDetail[] = [];
    const unsubscribe = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
      queueMicrotask(() => detail.onSettled?.(true));
    });
    try {
      renderCreateComposer();
      const textbox = await createTextbox();
      await pressEnterIn(textbox);
      expect(launches).toHaveLength(0);
      await userEvent.fill(textbox, 'a wiki for the screenshot');

      expectDragOverIsCancelled(textbox);
      dropImageOn(textbox);
      await waitFor(() => {
        expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).not.toBeNull();
      });
      expect(dropRefusalText()).toBe('');
      await userEvent.click(screen.getByTestId('create-with-agent'));

      await waitFor(() => {
        expect(launches).toHaveLength(1);
      });
      expect(launches[0]?.prompt).toContain('a wiki for the screenshot');
      expect(collectImageParts(launches[0])).toContainEqual(
        expect.objectContaining({
          kind: 'image',
          mimeType: 'image/png',
          data: DROP_TEST_PNG_BASE64,
        }),
      );
      await waitFor(() => {
        expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).toBeNull();
      });
      expect(textbox.textContent).toBe('');
      expect(toastMessages).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  test('sending an attached image to an app opened by a link is refused, and the image and prompt stay', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read the screenshot' }] }],
    });
    const launches: AgentThreadLaunchDetail[] = [];
    const unsubscribe = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
    try {
      renderCreateComposer();
      const textbox = await createTextbox();
      dropImageOn(textbox);
      await waitFor(() => {
        expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).not.toBeNull();
      });

      await userEvent.click(screen.getByTestId('create-with-agent-menu'));
      await userEvent.click(await screen.findByTestId('create-agent-option-cursor'));
      await userEvent.click(screen.getByTestId('create-with-agent'));

      await waitFor(() => {
        expect(toastMessages).toEqual([expect.stringContaining("doesn't accept attachments")]);
      });
      expect(dispatchCalls).toEqual([]);
      expect(launches).toEqual([]);
      expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).not.toBeNull();
      expect(textbox.textContent).toBe('Read the screenshot');
    } finally {
      unsubscribe();
    }
  });

  test('a drop on the card outside the text box attaches instead of falling through', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderCreateComposer();
    await createTextbox();

    const dropTarget = screen.getByTestId('create-with-agent');
    expectDragOverIsCancelled(dropTarget);
    dropImageOn(dropTarget);

    await waitFor(() => {
      expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).not.toBeNull();
    });
    expect(dropRefusalText()).toBe('');
  });

  test('the card signals accept while a file is dragged over it and clears when the drag leaves', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderCreateComposer();
    await createTextbox();
    const card = screen.getByTestId('create-prompt-card');
    const dataTransfer = transferOf([makeImageFile()]);

    dispatchDrag(card, 'dragenter', dataTransfer);
    expect(card.getAttribute('data-drag-active')).toBe('accept');

    dispatchDrag(card, 'dragleave', dataTransfer);
    expect(card.getAttribute('data-drag-active')).toBeNull();
  });
});

test.each(['preflight', 'settlement'] as const)(
  'Create admits one pending submission during %s',
  async (delay) => {
    const launches: AgentThreadLaunchDetail[] = [];
    const stop = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
    let holdChecks = false;
    const checks: Array<(result: 'exists') => void> = [];
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
      project: {
        checkTargetExists: () =>
          holdChecks
            ? new Promise<'exists'>((resolve) => checks.push(resolve))
            : Promise.resolve('exists'),
      },
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read this draft' }] }],
    });
    renderCreateComposer();
    const input = await createTextbox();
    dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
    const sendingStatus = screen.getByTestId('composer-submission-status');
    expect(sendingStatus.textContent).toBe('');
    try {
      holdChecks = delay === 'preflight';
      await userEvent.click(screen.getByTestId('create-with-agent'));
      if (delay === 'preflight') await waitFor(() => expect(checks.length).toBeGreaterThan(0));
      else await waitFor(() => expect(launches).toHaveLength(1));
      expect(screen.getByText('Sending').getAttribute('role')).toBe('status');
      expect(screen.getByText('Sending')).toBe(sendingStatus);
      expect(sendingStatus.closest('button, [aria-busy="true"]')).toBeNull();
      await pressEnterIn(input);
      await act(async () => {
        holdChecks = false;
        for (const resolve of checks.splice(0)) resolve('exists');
      });
      await waitFor(() => expect(launches.length).toBeGreaterThan(0));
      await act(async () => {});
      expect(launches, 'one launch intent until actual callback settlement').toHaveLength(1);
      expect(launches[0]?.attachments).toEqual([
        expect.objectContaining({ path: stagedPathOf('draft.pdf'), name: 'draft.pdf' }),
      ]);
      expect(launches[0]?.prompt).toContain('Read this draft');
      await act(async () => launches[0]?.onSettled?.(true));
      expect(input.textContent).toBe('');
      expect(attachmentChipEvidence('draft.pdf')).toBeNull();
    } finally {
      stop();
      holdChecks = false;
      for (const resolve of checks.splice(0)) resolve('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test('Create preserves the rich refused draft and releases ownership for an intentional retry', async () => {
  const launches: AgentThreadLaunchDetail[] = [];
  const stop = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Review this ' },
          {
            type: 'composerMention',
            attrs: { path: 'notes/reference.md', label: 'Reference', mentionKind: 'file' },
          },
        ],
      },
    ],
  });
  renderCreateComposer();
  const input = await createTextbox();
  try {
    dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
    const before = input.innerHTML;
    expect(input.textContent).toContain('Review this');
    expect(input.querySelector('[data-composer-mention="notes/reference.md"]')).not.toBeNull();
    await userEvent.click(screen.getByTestId('create-with-agent'));
    await waitFor(() => expect(launches).toHaveLength(1));
    const first = launches[0];
    expect(first?.attachments).toHaveLength(1);
    expect(first?.prompt).toContain('notes/reference.md');
    await act(async () => first?.onSettled?.(false, 'Draft refused'));
    expect(screen.getByRole('alert').textContent).toContain('Draft refused');
    expect(input.innerHTML).toBe(before);
    expect(attachmentChipEvidence('draft.pdf')).not.toBeNull();
    await userEvent.click(screen.getByTestId('create-with-agent'));
    await waitFor(() => expect(launches).toHaveLength(2));
    expect(launches[1]?.prompt).toBe(first?.prompt);
    expect(launches[1]?.attachments).toEqual(first?.attachments);
    await act(async () => first?.onSettled?.(true));
    expect(input.innerHTML).toBe(before);
    await pressEnterIn(input);
    expect(launches, 'an old callback cannot release a newer pending submission').toHaveLength(2);
    await act(async () => launches[1]?.onSettled?.(true));
    expect(input.textContent).toBe('');
    expect(attachmentChipEvidence('draft.pdf')).toBeNull();
  } finally {
    stop();
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
    });
  }
});

test('Create still sends a refused prompt again, with its file, when the first try succeeds while that file is checked', async () => {
  const launches: AgentThreadLaunchDetail[] = [];
  onTestFinished(subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail)));
  let holdChecks = false;
  const checks: Array<(result: 'exists') => void> = [];
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: {
      checkTargetExists: () =>
        holdChecks
          ? new Promise<'exists'>((resolve) => checks.push(resolve))
          : Promise.resolve('exists'),
    },
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read this draft' }] }],
  });
  renderCreateComposer();
  const input = await createTextbox();
  dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
  await userEvent.click(screen.getByTestId('create-with-agent'));
  await waitFor(() => expect(launches).toHaveLength(1));
  await act(async () => launches[0]?.onSettled?.(false, 'Draft refused'));
  holdChecks = true;
  await userEvent.click(screen.getByTestId('create-with-agent'));
  await waitFor(() => expect(checks.length).toBeGreaterThan(0));

  await act(async () => launches[0]?.onSettled?.(true));
  await act(async () => {
    for (const resolve of checks.splice(0)) resolve('exists');
  });

  await waitFor(() => expect(launches).toHaveLength(2));
  expect(launches[1]?.prompt).toBe(launches[0]?.prompt);
  expect(launches[1]?.attachments).toEqual(launches[0]?.attachments);
  await act(async () => launches[1]?.onSettled?.(true));
  expect(input.textContent).toBe('');
  expect(attachmentChipEvidence('draft.pdf')).toBeNull();
});

test.each([
  { settled: 'started', started: true, edit: null, next: ['Original draft'] },
  {
    settled: 'refused',
    started: false,
    edit: 'Newer draft',
    next: ['Original draft', 'Newer draft'],
  },
])(
  'Create keeps what was added while a chat was starting, once it has $settled, and sends it next',
  async ({ started, edit, next }) => {
    const launches: AgentThreadLaunchDetail[] = [];
    const stop = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original draft' }] }],
    });
    renderCreateComposer();
    const input = await createTextbox();
    try {
      await userEvent.click(screen.getByTestId('create-with-agent'));
      await waitFor(() => expect(launches).toHaveLength(1));
      if (edit !== null) await userEvent.fill(input, edit);
      dropImageOn(input, new File(['newer'], 'newer.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('newer.pdf')).not.toBeNull());
      await act(async () => launches[0]?.onSettled?.(started, 'Test refusal'));
      expect([...input.querySelectorAll('p')].map((line) => line.textContent)).toEqual(next);
      expect(attachmentChipEvidence('newer.pdf')).not.toBeNull();
      await userEvent.click(screen.getByTestId('create-with-agent'));
      await waitFor(() => expect(launches).toHaveLength(2));
      expect(launches[1]?.prompt).toContain(next.join('\n'));
      expect(launches[1]?.attachments).toMatchObject([{ name: 'newer.pdf' }]);
      await act(async () => launches[1]?.onSettled?.(true));
      expect(input.textContent).toBe('');
    } finally {
      stop();
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test('Create gives a prompt back above what replaced it when preparing its files breaks off', async () => {
  const launches: AgentThreadLaunchDetail[] = [];
  onTestFinished(subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail)));
  const broken: unknown[] = [];
  const onRejection = (event: PromiseRejectionEvent) => {
    event.preventDefault();
    broken.push(event.reason);
  };
  window.addEventListener('unhandledrejection', onRejection);
  onTestFinished(() => window.removeEventListener('unhandledrejection', onRejection));
  const bridge = stagingBridge();
  const folder = Promise.withResolvers<never>();
  let folderNeverComes = false;
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: {
      ...bridge,
      dispatch: (request: ChatAttachmentRequest) =>
        folderNeverComes && request.kind === 'create' ? folder.promise : bridge.dispatch(request),
    },
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original draft' }] }],
  });
  renderCreateComposer();
  const input = await createTextbox();
  dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
  await userEvent.click(screen.getByTestId('create-with-agent'));
  await waitFor(() => expect(launches).toHaveLength(1));
  await act(async () => launches[0]?.onSettled?.(false, 'Test refusal'));
  folderNeverComes = true;
  await userEvent.click(screen.getByTestId('create-with-agent'));
  await userEvent.fill(input, 'Newer draft');

  const failure = new Error('staging-unavailable');
  await act(async () => folder.reject(failure));

  await waitFor(() => expect(broken).toEqual([failure]));
  expect(launches).toHaveLength(1);
  expect([...input.querySelectorAll('p')].map((line) => line.textContent)).toEqual([
    'Original draft',
    'Newer draft',
  ]);
});

test('Create preserves edits made during attachment preflight and keeps the accepted request consistent', async () => {
  const launches: AgentThreadLaunchDetail[] = [];
  const stop = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
  const checks: Array<(result: 'exists') => void> = [];
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: { checkTargetExists: () => new Promise<'exists'>((resolve) => checks.push(resolve)) },
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Original instruction ' },
          {
            type: 'composerMention',
            attrs: { path: 'notes/original.md', label: 'Original', mentionKind: 'file' },
          },
        ],
      },
    ],
  });
  renderCreateComposer();
  const input = await createTextbox();
  try {
    dropImageOn(input, new File(['file'], 'preflight.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('preflight.pdf')).not.toBeNull());
    await userEvent.click(screen.getByTestId('create-with-agent'));
    await waitFor(() => expect(checks).toHaveLength(1));
    await userEvent.fill(input, 'New preflight instruction');
    await act(async () => {
      for (const resolve of checks.splice(0)) resolve('exists');
    });
    await waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]?.prompt).toContain('Original instruction');
    expect(launches[0]?.prompt).toContain('notes/original.md');
    expect(launches[0]?.prompt).not.toContain('New preflight instruction');
    await act(async () => launches[0]?.onSettled?.(true));
    expect(input.textContent).toBe('New preflight instruction');
  } finally {
    stop();
    for (const resolve of checks.splice(0)) resolve('exists');
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false);
    });
  }
});

test('Create keeps its current draft until forwarded delivery is confirmed', async () => {
  const launches: AgentThreadLaunchDetail[] = [];
  const stop = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
  installDesktop({});
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep this newer draft' }] }],
  });
  renderCreateComposer();
  const input = await createTextbox();
  try {
    await userEvent.click(screen.getByTestId('create-with-agent'));
    await waitFor(() => expect(launches).toHaveLength(1));
    await act(async () => launches[0]?.onSettled?.('forwarded'));
    expect(input.textContent).toBe('Keep this newer draft');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('create-with-agent').hasAttribute('disabled')).toBe(false);
  } finally {
    stop();
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false);
    });
  }
});
