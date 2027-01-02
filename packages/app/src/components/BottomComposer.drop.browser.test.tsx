import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { composerArrivesAtRest } from '@/components/composer-at-rest.test-helper';
import {
  __resetComposerDraftForTests,
  clearComposerDraft,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import {
  attachmentChipEvidence,
  collectImageParts,
  DROP_TEST_FILE_NAME,
  DROP_TEST_PNG_BASE64,
  dropRefusalText,
  liveRegionTexts,
  makeImageFile,
  removeAttachmentButton,
  stagedPathOf,
  stagingBridge,
} from '@/editor/composer-drop.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { OK_SIDEBAR_DRAG_MIME } from '@/lib/sidebar-drag';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

composerArrivesAtRest();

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

vi.doMock('@/hooks/use-selection-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-context')>();
  return { ...actual, useSelectionContext: () => null, usePublishFrontmatterSelection: () => {} };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/lib/onboarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/onboarding-signals')>();
  return { ...actual, recordOnboardingUsedAgents: () => {} };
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

const toastMessages: string[] = [];
vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (typeof notice.title === 'string') toastMessages.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

const ALL_INSTALLED: Record<string, { installed: boolean | null }> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

const DROPPED_FILE_NAME = DROP_TEST_FILE_NAME;
const INSTRUCTION = 'please describe the attached picture';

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

function dispatchDrag(
  target: Element,
  type: string,
  dataTransfer: DataTransfer,
  init: DragEventInit = {},
): DragEvent {
  const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, ...init });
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

async function renderComposer(
  documentPath = 'notes',
  { withTerminal = true, withSettingsPage = false } = {},
) {
  const { BottomComposer } = await import('./BottomComposer');
  const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
  return renderWithI18n(
    <SettingsPageOpenerContext value={withSettingsPage ? async () => {} : null}>
      <TerminalLaunchProvider
        value={
          withTerminal ? { launchInTerminal: () => {}, installedClis: { claude: true } } : null
        }
      >
        <BottomComposer documentPath={documentPath} surface="wysiwyg" />
      </TerminalLaunchProvider>
    </SettingsPageOpenerContext>,
  );
}

function seedInstructionDraft() {
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: INSTRUCTION }] }],
  });
}

function getInput() {
  return screen.getByRole('textbox', { name: 'Ask AI' });
}

function visibleFeedback(): string[] {
  return [...toastMessages, ...liveRegionTexts()];
}

let launches: AgentThreadLaunchDetail[] = [];
let confirmLaunches = true;
let unsubscribeLaunches: (() => void) | null = null;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = { ...ALL_INSTALLED };
  dispatchCalls.length = 0;
  toast.clearAll();
  toastMessages.length = 0;
  launches = [];
  confirmLaunches = true;
  unsubscribeLaunches = subscribeToAgentThreadLaunchRequests((detail) => {
    launches.push(detail);
    if (confirmLaunches) queueMicrotask(() => detail.onSettled?.(true));
  });
  window.localStorage.clear();
  clearComposerDraft();
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  unsubscribeLaunches?.();
  consoleErrorSpy.mockRestore();
  delete window.okDesktop;
});

describe('image drop on the bottom Ask AI composer with the in-app thread target', () => {
  test('a dropped image reaches the launched thread as an ACP image content block', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });

    await userEvent.click(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      expect(launches).toHaveLength(1);
    });
    const parts = collectImageParts(launches[0]);
    expect(parts).toContainEqual(
      expect.objectContaining({ kind: 'image', mimeType: 'image/png', data: DROP_TEST_PNG_BASE64 }),
    );

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    });
  });

  test('removing the chip keeps the image out of the launch payload', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
    const remove = removeAttachmentButton(DROPPED_FILE_NAME);
    expect(remove).toBeDefined();
    if (remove !== undefined) await userEvent.click(remove);
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();

    await userEvent.click(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      expect(launches).toHaveLength(1);
    });
    expect(collectImageParts(launches[0])).toEqual([]);
    expect(launches[0]?.prompt).toContain(INSTRUCTION);
  });
});

describe('image drop in a note window', () => {
  test('the drop is refused by name even with the in-app thread target selected', async () => {
    installDesktop({ windowKind: 'note' });
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain('note windows');
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    expect(launches).toEqual([]);
    expect(dispatchCalls).toEqual([]);
  });
});

describe('a drop that carries no attachable file', () => {
  test('an empty file is refused by name rather than falling through to the browser', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    const input = getInput();
    const empty = new File([], 'screenshots', { type: '' });
    const dropEvent = dispatchDrag(input, 'drop', transferOf([empty]));

    expect(dropEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(dropRefusalText()).toContain('Folders and empty files');
    });
    expect(attachmentChipEvidence('screenshots')).toBeNull();
  });
});

describe('the composer drop surface itself', () => {
  test('dragover is cancelled with a copy drop effect so a real browser will deliver the drop', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    expectDragOverIsCancelled(getInput());
    expectDragOverIsCancelled(screen.getByTestId('ask-ai-composer-card'));
  });

  test('dragover in refuse mode sets dropEffect copy (never none) so the drop event still fires', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor');

    expectDragOverIsCancelled(getInput());
  });
});

describe('drops on the composer card outside the text box', () => {
  test('a drop on a non-editor child of the card attaches instead of falling through', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
  });

  test('a card drop for a target with no attachment channel refuses visibly', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(screen.getByTestId('ask-ai-composer-card'));

    await waitFor(() => {
      expect(dropRefusalText()).toContain('opens via a link');
    });
    expect(toastMessages).toEqual([]);
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
  });
});

describe('attachments with no agent configured at all', () => {
  test.each([
    {
      host: 'the app has an Agent connections page',
      withSettingsPage: true,
      reason:
        'No agents are set up yet — add an in-app agent in Agent connections to attach files.',
    },
    {
      host: 'the local browser editor has none',
      withSettingsPage: false,
      reason:
        'No agents are set up yet. Install one on this computer, such as Claude Code or Codex, to attach files.',
    },
  ])(
    'an image drop is refused with a way forward when $host',
    async ({ withSettingsPage, reason }) => {
      installStates = {};
      seedInstructionDraft();
      await renderComposer('notes', { withTerminal: false, withSettingsPage });

      dropImageOn(getInput());

      await waitFor(() => {
        expect(dropRefusalText()).toContain(reason);
      });
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    },
  );
});

describe('pasting an image into the Ask AI composer', () => {
  test('a pasted image attaches for the in-app thread target', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    pasteOn(getInput(), transferOf([makeImageFile()]));

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
  });

  test.for([
    'send',
    'remove',
    'picture alone',
    'storage full',
    'desktop copy',
    'desktop image',
    'change page',
    'note window',
  ] as const)(
    'restores the question and accounts for its attachments after reload (%s)',
    async (action) => {
      registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
      const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('valid brain');
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
      onTestFinished(() => switchBrainScope({ brainPath: null }));
      if (action.startsWith('desktop'))
        installDesktop({
          project: { checkTargetExists: async () => 'missing' },
          getPathForFile: (file) => `/Downloads/${file.name}`,
          chatAttachments: stagingBridge(),
        });
      if (action === 'storage full') {
        const filler = 'x'.repeat(100_000);
        for (let i = 0; ; i++) {
          try {
            localStorage.setItem(`filler-${i}`, filler);
          } catch (error) {
            if (!(error instanceof DOMException && error.name === 'QuotaExceededError'))
              throw error;
            break;
          }
        }
      }
      const reload = async () => {
        cleanup();
        __resetComposerDraftForTests();
        await renderComposer();
      };
      await renderComposer();
      const file =
        action === 'desktop copy'
          ? new File([new Uint8Array([0, 1])], 'plan.pdf', { type: 'application/pdf' })
          : action === 'storage full'
            ? new File([new Uint8Array(120_000)], 'plan.png', { type: 'image/png' })
            : makeImageFile();
      pasteOn(getInput(), transferOf([file]));
      const chip = { name: `Remove ${file.name}` };
      await screen.findByRole('button', chip);
      const alone = action === 'picture alone';
      if (!alone) await userEvent.fill(getInput(), INSTRUCTION);
      if (action === 'note window') installDesktop({ windowKind: 'note' });
      await reload();
      expect(getInput().textContent).toBe(alone ? '' : INSTRUCTION);
      if (action === 'storage full' || action === 'desktop copy') {
        expect(screen.queryByRole('button', chip)).toBeNull();
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Your text was kept. Attach the files again.',
        );
        if (action === 'desktop copy') {
          await userEvent.fill(getInput(), '');
          expect(screen.queryByRole('alert')).toBeNull();
          pasteOn(getInput(), transferOf([file]));
          await screen.findByRole('button', chip);
          await reload();
          expect(screen.queryByRole('button', chip)).toBeNull();
          expect(screen.queryByRole('alert')).toBeNull();
          await userEvent.fill(getInput(), INSTRUCTION);
        } else {
          pasteOn(getInput(), transferOf([makeImageFile()]));
          await screen.findByRole('button', { name: `Remove ${DROPPED_FILE_NAME}` });
        }
        expect(screen.queryByRole('alert')).toBeNull();
        return;
      }
      const remove = screen.getByRole('button', chip);
      if (action === 'note window') {
        expect(screen.getByTestId('ask-ai-send')).toBeDisabled();
        await userEvent.click(remove);
        expect(screen.getByTestId('ask-ai-send')).toBeEnabled();
        return;
      }
      if (action === 'change page') confirmLaunches = false;
      if (action === 'remove') {
        await userEvent.click(remove);
        await reload();
      }
      await pressEnterIn(getInput());
      await waitFor(() => expect(launches).toHaveLength(1));
      expect(collectImageParts(launches[0]).map(({ data }) => data)).toEqual(
        action === 'remove' ? [] : [DROP_TEST_PNG_BASE64],
      );
      if (action === 'change page') {
        cleanup();
        await renderComposer('another');
        await act(async () => launches[0]?.onSettled?.(true));
        expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
      }
      await waitFor(() => expect(getInput().textContent).toBe(''));
      await reload();
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    },
  );

  test.each([
    { action: 'paste again', leave: true },
    { action: 'reattach missing', leave: true },
    { action: 'finish read before delivery', leave: true },
    { action: 'finish read after delivery', leave: true },
    { action: 'edit words', leave: true },
    { action: 'add picture', leave: false },
    { action: 'edit words', leave: false },
  ])(
    'delivery takes only the submitted picture ($action, leave page: $leave)',
    async ({ action, leave }) => {
      registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
      const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('valid brain');
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
      onTestFinished(() => switchBrainScope({ brainPath: null }));
      if (action === 'reattach missing')
        installDesktop({
          getPathForFile: (file) => `/Downloads/${file.name}`,
          chatAttachments: stagingBridge(),
          project: { checkTargetExists: async () => 'missing' },
        });
      confirmLaunches = false;
      await renderComposer();
      const file = makeImageFile();
      const chip = { name: `Remove ${file.name}` };
      pasteOn(getInput(), transferOf([file]));
      await screen.findByRole('button', chip);
      await userEvent.fill(getInput(), INSTRUCTION);
      await pressEnterIn(getInput());
      await waitFor(() => expect(launches).toHaveLength(1));
      expect(collectImageParts(launches[0])).toHaveLength(action === 'reattach missing' ? 0 : 1);
      if (leave) {
        cleanup();
        await renderComposer('another');
      }
      const deliver = () => act(async () => launches[0]?.onSettled?.(true));
      const later = { name: 'Remove later.png' };
      const adding = action === 'add picture' || action.startsWith('finish read');
      if (action === 'add picture') {
        pasteOn(getInput(), transferOf([makeImageFile('later.png')]));
        await screen.findByRole('button', later);
      } else if (adding) {
        const read = FileReader.prototype.readAsDataURL;
        const ready = Promise.withResolvers<() => void>();
        const hold = vi
          .spyOn(FileReader.prototype, 'readAsDataURL')
          .mockImplementationOnce(function (this: FileReader, blob) {
            ready.resolve(() => read.call(this, blob));
          });
        onTestFinished(() => hold.mockRestore());
        pasteOn(getInput(), transferOf([makeImageFile('later.png')]));
        const finish = await ready.promise;
        if (action === 'finish read after delivery') await deliver();
        finish();
        await screen.findByRole('button', later);
      } else if (action === 'edit words') {
        await userEvent.fill(getInput(), 'Check another page');
      } else {
        pasteOn(getInput(), transferOf([file]));
        await waitFor(() =>
          expect(screen.queryAllByRole('button', chip)).toHaveLength(
            action === 'paste again' ? 2 : 1,
          ),
        );
      }
      if (action !== 'finish read after delivery') await deliver();
      const words = action === 'edit words' ? 'Check another page' : INSTRUCTION;
      const check = () => {
        expect(getInput().textContent).toBe(words);
        expect(screen.queryAllByRole('button', chip)).toHaveLength(
          adding || action === 'edit words' ? 0 : 1,
        );
        if (adding) expect(screen.getByRole('button', later)).toBeVisible();
      };
      check();
      cleanup();
      __resetComposerDraftForTests();
      await renderComposer();
      check();
      if (!leave) {
        await pressEnterIn(getInput());
        await waitFor(() => expect(launches).toHaveLength(2));
        expect(collectImageParts(launches[1]).map(({ name }) => name)).toEqual(
          adding ? ['later.png'] : [],
        );
      }
    },
  );

  test.each([
    { question: 'with words', words: INSTRUCTION, after: 'a reload' },
    { question: 'without words', words: '', after: 'a reload' },
    { question: 'with words', words: INSTRUCTION, after: 'another page' },
  ])(
    'a question $question that got back only one of its files after $after asks for the others until they are attached again',
    async ({ words, after }) => {
      registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
      const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('valid brain');
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
      onTestFinished(() => switchBrainScope({ brainPath: null }));
      installDesktop({
        getPathForFile: (file) => `/Downloads/${file.name}`,
        chatAttachments: stagingBridge(),
      });
      const paste = async (file: File) => {
        pasteOn(getInput(), transferOf([file]));
        await screen.findByRole('button', { name: `Remove ${file.name}` });
      };
      const pointedTo = (name: string) =>
        new File([new Uint8Array([0, 1])], name, { type: 'application/pdf' });
      await renderComposer();
      for (const file of [makeImageFile(), pointedTo('plan.pdf'), pointedTo('list.pdf')])
        await paste(file);
      if (words !== '') await userEvent.fill(getInput(), words);

      cleanup();
      if (after === 'a reload') __resetComposerDraftForTests();
      await renderComposer();

      expect(screen.getByRole('button', { name: `Remove ${DROPPED_FILE_NAME}` })).toBeVisible();
      expect(screen.queryByRole('button', { name: /^Remove .*\.pdf$/ })).toBeNull();
      const notice = 'Your text was kept. Attach the files again.';
      expect(screen.getByRole('alert')).toHaveTextContent(notice);
      await paste(pointedTo('plan.pdf'));
      expect(screen.getByRole('alert')).toHaveTextContent(notice);
      await paste(pointedTo('list.pdf'));
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  test('the box shows the pictures of the brain on screen when the window moves between two that hold some', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const show = (id: string) => {
      const brainId = parseDeviceBrainId(id) ?? expect.unreachable('valid brain');
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    };
    const paste = (name: string) => {
      const picture = makeImageFile();
      pasteOn(getInput(), transferOf([new File([picture], name, { type: picture.type })]));
    };
    const shown = () =>
      screen.queryAllByRole('button', { name: /^Remove / }).map((chip) => chip.ariaLabel);
    const [home, garden] = [crypto.randomUUID(), crypto.randomUUID()];
    show(home);
    await renderComposer();
    paste('house.png');
    await waitFor(() => expect(shown()).toEqual(['Remove house.png']));
    act(() => show(garden));
    await waitFor(() => expect(shown()).toEqual([]));
    paste('tree.png');
    await waitFor(() => expect(shown()).toEqual(['Remove tree.png']));
    act(() => show(home));
    await waitFor(() => expect(shown()).toEqual(['Remove house.png']));
    act(() => show(garden));
    await waitFor(() => expect(shown()).toEqual(['Remove tree.png']));
  });

  test('a pasted image is refused by name for a target with no attachment channel', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();

    pasteOn(getInput(), transferOf([makeImageFile()]));

    await waitFor(() => {
      expect(dropRefusalText()).toContain('opens via a link');
    });
    expect(toastMessages).toEqual([]);
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
  });

  test.each([
    ['the web app', () => {}],
    [
      'the desktop app',
      () => installDesktop({ getPathForFile: () => '', chatAttachments: stagingBridge() }),
    ],
  ])(
    'cells copied from a spreadsheet arrive in %s as text, without the picture that comes with them',
    async (_where, prepare) => {
      prepare();
      registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
      await renderComposer();
      const cells = transferOf([makeImageFile()]);
      cells.setData('text/plain', 'Pears\t12.50');
      cells.setData('text/html', '<table><tr><td>Pears</td><td>12.50</td></tr></table>');

      pasteOn(getInput(), cells);
      pasteOn(getInput(), transferOf([makeImageFile('photo.png')]));

      await waitFor(() => expect(attachmentChipEvidence('photo.png')).not.toBeNull());
      await waitFor(() =>
        expect(document.querySelector('[data-testid$="-pending-upload"]')).toBeNull(),
      );
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
      expect(getInput().textContent).toBe('Pears\t12.50');
    },
  );
});

describe('image drop followed by a target switch', () => {
  test('sending to a linkless target with an attachment pending refuses or strips visibly, never silently losing the image', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-cursor'));
    await waitFor(() => {
      expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor');
    });

    const feedbackBefore = new Set(visibleFeedback());
    await userEvent.click(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      const fresh = visibleFeedback().filter((text) => !feedbackBefore.has(text));
      expect(fresh).not.toEqual([]);
    });
    expect(collectImageParts(launches)).toEqual([]);
    expect(collectImageParts(dispatchCalls)).toEqual([]);
  });
});

describe('image drop with a target that has no attachment channel', () => {
  test('a link-opened desktop target names the link constraint in the refusal', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor');

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain('opens via a link');
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    expect(dispatchCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  test('a terminal CLI target names the terminal constraint in the refusal', async () => {
    saveStickyAgent(terminalCliId('claude'));
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain('runs in a terminal');
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    expect(dispatchCalls).toEqual([]);
    expect(launches).toEqual([]);
  });
});

describe('the attachment status live region', () => {
  test('announces the in-flight read, with Send off, then the ready count once it settles', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();
    const region = screen.getByTestId('composer-attachment-status');
    expect(region.textContent).toBe('');

    dropImageOn(getInput());

    expect(region.textContent).toContain('Uploading');
    expect(region.textContent).not.toContain('ready to send');
    expect(screen.getByTestId('ask-ai-send')).toHaveProperty('disabled', true);
    await waitFor(() => {
      expect(region.textContent).toContain('ready to send');
    });
    expect(region.textContent).not.toContain('Uploading');
    expect(screen.getByTestId('ask-ai-send')).toHaveProperty('disabled', false);
  });
});

describe('the drag highlight on the composer card', () => {
  test('an accept mount lights a distinct channel and survives a dragleave bubbling from a child', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();
    const card = screen.getByTestId('ask-ai-composer-card');
    const input = getInput();
    const dataTransfer = transferOf([makeImageFile()]);

    dispatchDrag(card, 'dragenter', dataTransfer);
    expect(card.getAttribute('data-drag-active')).toBe('accept');

    act(() => {
      input.dispatchEvent(
        new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }),
      );
      card.dispatchEvent(
        new DragEvent('dragleave', {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          relatedTarget: input,
        }),
      );
    });
    expect(card.getAttribute('data-drag-active')).toBe('accept');

    dispatchDrag(card, 'dragleave', dataTransfer);
    expect(card.getAttribute('data-drag-active')).toBeNull();
  });

  test('a refuse mount signals refusal during the drag instead of advertising acceptance', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();
    const card = screen.getByTestId('ask-ai-composer-card');

    dispatchDrag(card, 'dragenter', transferOf([makeImageFile()]));

    expect(card.getAttribute('data-drag-active')).toBe('refuse');
  });

  test('a sidebar row drag does not light the card even when it advertises Files', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();
    const card = screen.getByTestId('ask-ai-composer-card');
    const dataTransfer = transferOf([makeImageFile()]);
    dataTransfer.setData(OK_SIDEBAR_DRAG_MIME, '{}');
    expect(Array.from(dataTransfer.types)).toEqual(
      expect.arrayContaining(['Files', OK_SIDEBAR_DRAG_MIME]),
    );

    dispatchDrag(card, 'dragenter', dataTransfer);

    expect(card.getAttribute('data-drag-active')).toBeNull();
  });
});

test('Ask AI keeps a missing-file chip after launching with ready attachments', async () => {
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: {
      checkTargetExists: async ({ path }: { path: string }) =>
        path === 'gone.pdf' ? 'missing' : 'exists',
    },
  });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  seedInstructionDraft();
  await renderComposer();
  for (const name of ['gone.pdf', 'ready.pdf'])
    dropImageOn(getInput(), new File(['x'], name, { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('ready.pdf')).not.toBeNull());
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(1));
  expect(launches[0]?.attachments).toMatchObject([{ path: stagedPathOf('ready.pdf') }]);
  expect(screen.getByRole('alert').textContent).toContain('gone.pdf');
  await userEvent.click(screen.getByRole('button', { name: 'Remove gone.pdf' }));
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a confirmed older launch leaves newly attached files in the newer draft', async () => {
  confirmLaunches = false;
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
  });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  seedInstructionDraft();
  await renderComposer();
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(1));
  dropImageOn(getInput(), new File(['new bytes'], 'newer.pdf', { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('newer.pdf')).not.toBeNull());
  await act(async () => launches[0]?.onSettled?.(true));
  expect(attachmentChipEvidence('newer.pdf')).not.toBeNull();
  expect(getInput().textContent).toBe(INSTRUCTION);
});

test.each(['preflight', 'settlement'] as const)(
  'Ask AI admits one pending submission during %s',
  async (delay) => {
    confirmLaunches = false;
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
    seedInstructionDraft();
    await renderComposer();
    const input = getInput();
    dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
    const sendingStatus = screen.getByTestId('composer-submission-status');
    expect(sendingStatus.textContent).toBe('');
    try {
      holdChecks = delay === 'preflight';
      await userEvent.click(screen.getByTestId('ask-ai-send'));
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
      expect(launches[0]?.prompt).toContain(INSTRUCTION);
      await act(async () => launches[0]?.onSettled?.(true));
      expect(getInput().textContent).toBe('');
      expect(attachmentChipEvidence('draft.pdf')).toBeNull();
    } finally {
      holdChecks = false;
      for (const resolve of checks.splice(0)) resolve('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test('Ask AI preserves the rich refused draft and releases ownership for an intentional retry', async () => {
  confirmLaunches = false;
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
  await renderComposer();
  const input = getInput();
  try {
    dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
    const before = input.innerHTML;
    expect(input.textContent).toContain('Review this');
    expect(input.querySelector('[data-composer-mention="notes/reference.md"]')).not.toBeNull();
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    const first = launches[0];
    expect(first?.attachments).toHaveLength(1);
    expect(first?.prompt).toContain('notes/reference.md');
    expect(input.innerHTML).toBe(before);
    await act(async () => first?.onSettled?.(false, 'Draft refused'));
    expect(screen.getByRole('alert').textContent).toContain('Draft refused');
    expect(input.innerHTML).toBe(before);
    expect(attachmentChipEvidence('draft.pdf')).not.toBeNull();
    await userEvent.click(screen.getByTestId('ask-ai-send'));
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
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
    });
  }
});

test('Ask AI still sends a refused prompt again, with its file, when the first try succeeds while that file is checked', async () => {
  confirmLaunches = false;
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
  seedInstructionDraft();
  await renderComposer();
  dropImageOn(getInput(), new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(1));
  await act(async () => launches[0]?.onSettled?.(false, 'Draft refused'));
  holdChecks = true;
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(checks.length).toBeGreaterThan(0));

  await act(async () => launches[0]?.onSettled?.(true));
  await act(async () => {
    for (const resolve of checks.splice(0)) resolve('exists');
  });

  await waitFor(() => expect(launches).toHaveLength(2));
  expect(launches[1]?.prompt).toBe(launches[0]?.prompt);
  expect(launches[1]?.attachments).toEqual(launches[0]?.attachments);
  await act(async () => launches[1]?.onSettled?.(true));
  expect(getInput().textContent).toBe('');
  expect(attachmentChipEvidence('draft.pdf')).toBeNull();
});

test.each([
  { started: true, left: ['Newer draft'] },
  { started: false, left: ['Original draft', 'Newer draft'] },
])(
  'Ask AI keeps newer edits and attachments after settlement $started, below a prompt that was not sent, and can send $left',
  async ({ started, left }) => {
    confirmLaunches = false;
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original draft' }] }],
    });
    await renderComposer();
    const input = getInput();
    try {
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      await waitFor(() => expect(launches).toHaveLength(1));
      await userEvent.fill(input, 'Newer draft');
      dropImageOn(input, new File(['newer'], 'newer.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('newer.pdf')).not.toBeNull());
      await act(async () => launches[0]?.onSettled?.(started, 'Test refusal'));
      expect([...input.querySelectorAll('p')].map((line) => line.textContent)).toEqual(left);
      expect(attachmentChipEvidence('newer.pdf')).not.toBeNull();
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      await waitFor(() => expect(launches).toHaveLength(2));
      for (const line of left) expect(launches[1]?.prompt).toContain(line);
      expect(launches[1]?.attachments).toMatchObject([{ name: 'newer.pdf' }]);
      await act(async () => launches[1]?.onSettled?.(true));
      expect(input.textContent).toBe('');
    } finally {
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test.each(['missing', 'removed', 'unavailable'] as const)(
  'Ask AI can submit again after %s preparation',
  async (exit) => {
    confirmLaunches = false;
    let mode: 'exists' | 'missing' | 'held' | 'unavailable' = 'exists';
    const checks: Array<(result: 'exists') => void> = [];
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
      project: {
        checkTargetExists: () =>
          mode === 'held'
            ? new Promise<'exists'>((resolve) => checks.push(resolve))
            : mode === 'unavailable'
              ? Promise.reject(new Error('IPC channel closed'))
              : Promise.resolve(mode),
      },
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep the instruction' }] }],
    });
    await renderComposer();
    const input = getInput();
    try {
      dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
      mode = exit === 'removed' ? 'held' : exit;
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      if (exit === 'removed') {
        await waitFor(() => expect(checks.length).toBeGreaterThan(0));
        await userEvent.click(screen.getByRole('button', { name: 'Remove draft.pdf' }));
        await act(async () => {
          for (const resolve of checks.splice(0)) resolve('exists');
        });
        await waitFor(() => expect(launches).toHaveLength(1));
        expect(launches[0]?.attachments ?? []).toHaveLength(0);
        await act(async () => launches[0]?.onSettled?.(false, 'Retry this draft'));
        expect(input.textContent).toBe('Keep the instruction');
      } else {
        await waitFor(() => expect(launches).toHaveLength(1));
        if (exit === 'missing') {
          expect(screen.getByRole('alert').textContent).toContain('draft.pdf');
          expect(launches[0]?.attachments ?? []).toHaveLength(0);
        } else expect(launches[0]?.attachments).toHaveLength(1);
        await act(async () => launches[0]?.onSettled?.(false, 'Retry this draft'));
        expect(input.textContent).toBe('Keep the instruction');
      }
      const beforeRetry = launches.length;
      mode = 'exists';
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      await waitFor(() => expect(launches).toHaveLength(beforeRetry + 1));
      await act(async () => launches.at(-1)?.onSettled?.(true));
      expect(input.textContent).toBe('');
    } finally {
      for (const resolve of checks.splice(0)) resolve('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test('Ask AI accepts a later valid draft after an empty submit attempt', async () => {
  confirmLaunches = false;
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  await renderComposer();
  const input = getInput();
  try {
    expect(input.textContent).toBe('');
    await pressEnterIn(input);
    expect(launches).toHaveLength(0);
    await userEvent.fill(input, 'A valid later draft');
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]?.prompt).toContain('A valid later draft');
    await act(async () => launches[0]?.onSettled?.(true));
    expect(input.textContent).toBe('');
  } finally {
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
    });
  }
});

test('Ask AI keeps its current draft until forwarded delivery is confirmed', async () => {
  confirmLaunches = false;
  installDesktop({});
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep this newer draft' }] }],
  });
  await renderComposer();
  const input = getInput();
  try {
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    await act(async () => launches[0]?.onSettled?.('forwarded'));
    expect(input.textContent).toBe('Keep this newer draft');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('ask-ai-send').hasAttribute('disabled')).toBe(false);
  } finally {
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false);
    });
  }
});

test.each(['here', 'away'])('keeps a file still staging on delivery (%s)', async (where) => {
  confirmLaunches = false;
  let staged: ((result: ChatAttachmentResult) => void) | undefined;
  const pendingStage: ChatAttachmentResult = {
    ok: true,
    kind: 'stage',
    path: '/private/draft/pending.pdf',
    sizeBytes: 5,
    reused: false,
  };
  installDesktop({
    getPathForFile: (file: File) =>
      file.name === 'pending.pdf' ? null : `/Downloads/${file.name}`,
    chatAttachments: {
      dispatch: (request: ChatAttachmentRequest) => {
        if (request.kind === 'create')
          return Promise.resolve({
            ok: true,
            kind: 'create',
            draftId: '00000000-0000-4000-8000-000000000001',
            directory: '/private/draft',
          });
        if (request.kind === 'stage-path')
          return Promise.resolve({
            ok: true,
            kind: 'stage',
            path: '/private/draft/first.pdf',
            sizeBytes: 5,
            reused: false,
          });
        if (request.kind !== 'stage') return Promise.resolve({ ok: true, kind: 'discard' });
        const { promise, resolve } = Promise.withResolvers<ChatAttachmentResult>();
        staged = resolve;
        return promise;
      },
    },
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Preserve this draft' }] }],
  });
  await renderComposer();
  const input = getInput();
  try {
    dropImageOn(input, new File(['first'], 'first.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('first.pdf')).not.toBeNull());
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    if (where === 'away') {
      cleanup();
      await renderComposer('another');
    }
    dropImageOn(getInput(), new File(['later'], 'pending.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(staged).toBeDefined());
    await act(async () => launches[0]?.onSettled?.(true));
    expect(getInput().textContent).toBe('Preserve this draft');
    await act(async () => staged?.(pendingStage));
    await waitFor(() => expect(attachmentChipEvidence('pending.pdf')).not.toBeNull());
    expect(screen.getByTestId('ask-ai-send').hasAttribute('disabled')).toBe(false);
  } finally {
    await act(async () => {
      staged?.(pendingStage);
      for (const launch of launches) launch.onSettled?.(false);
    });
  }
});

expectPageListDoublesToConform('usePageList');
