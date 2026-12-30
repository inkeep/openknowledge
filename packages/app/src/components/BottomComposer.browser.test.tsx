import { EditorView as CodeMirrorView } from '@codemirror/view';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { type ComponentProps, type Ref, useEffect, useImperativeHandle, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { mentionRecencyAttribute } from '@/components/acp/composer-mention-input.test-helper';
import { composerArrivesAtRest } from '@/components/composer-at-rest.test-helper';
import { __resetComposerDraftForTests } from '@/components/composer-draft-store';
import type {
  HandoffDispatchOptions,
  startAgentThreadForInput,
} from '@/components/handoff/useHandoffDispatch';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { FULL_PAGE_CM_HOST_SELECTORS, type FullPageCmHost } from '@/editor/document-scrollports';
import type { EditorSurface } from '@/editor/selection-stats';
import { TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { agentCommandsScope, rememberAnnouncedCommands } from '@/lib/acp/agent-commands';
import {
  getDefaultRegisteredAgent,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from '@/lib/acp/registered-agents';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import {
  loadStickyAgent as loadStickyDefaultAgent,
  saveStickyAgent as saveStickyDefaultAgent,
} from '@/lib/unified-agent-store';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { movePointerOnto } from '../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

composerArrivesAtRest();

let mockInlineMentions: string[] = [];
let emitMentions: ((mentions: string[]) => void) | null = null;

vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actual,
    ComposerMentionInput: ({
      ref,
      ariaLabel,
      onEmptyChange,
      onMentionsChange,
      onSubmit,
      className,
      mentionRecency,
    }: {
      ref?: Ref<ComposerMentionInputHandle>;
      ariaLabel: string;
      onEmptyChange: (isEmpty: boolean) => void;
      onMentionsChange?: (mentions: string[]) => void;
      onSubmit: () => void;
      className?: string;
      mentionRecency?: { currentPath: string | null; recentPaths: readonly string[] };
    }) => {
      const localRef = useRef<HTMLTextAreaElement>(null);
      useEffect(() => {
        emitMentions = onMentionsChange ?? null;
        onMentionsChange?.(mockInlineMentions);
      }, [onMentionsChange]);
      useImperativeHandle(ref, () => ({
        focus: () => localRef.current?.focus(),
        blur: () => localRef.current?.blur(),
        clear: () => {
          if (localRef.current) localRef.current.value = '';
          onEmptyChange(true);
          onMentionsChange?.([]);
        },
        getContent: () => ({
          instruction: localRef.current?.value ?? '',
          mentions: mockInlineMentions,
          attachments: [],
        }),
        focusEnd: () => localRef.current?.focus(),
        refuseDrop: () => {},
        setText: (text: string) => {
          if (localRef.current) localRef.current.value = text;
          onEmptyChange(text.trim() === '');
        },
        appendText: () => true,
        followSent: () => expect.unreachable(),
        getDoc: () => null,
        setDoc: () => false,
        prependDoc: () => {},
        openMentionPicker: () => {},
        openSlashCommandPicker: () => {},
      }));
      return (
        <textarea
          ref={localRef}
          aria-label={ariaLabel}
          className={className}
          data-mention-recency={mentionRecencyAttribute(mentionRecency)}
          onChange={(event) => onEmptyChange(event.target.value.trim() === '')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              localRef.current?.blur();
            } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
      );
    },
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
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
  };
});

let liveSelection: unknown = null;
let liveFrontmatterSelection: unknown = null;
vi.doMock('@/hooks/use-selection-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-context')>();
  return {
    ...actual,
    useSelectionContext: (_documentPath: string | null, surface: string) =>
      surface === 'frontmatter' ? liveFrontmatterSelection : liveSelection,
    usePublishFrontmatterSelection: () => {},
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble(),
  };
});

const recordAskedAiSpy = vi.fn(() => {});
vi.doMock('@/lib/onboarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/onboarding-signals')>();
  return { ...actual, recordOnboardingUsedAgents: recordAskedAiSpy };
});

type StartThreadOptions = Parameters<typeof startAgentThreadForInput>[1];

const dispatchCalls: Array<{ target: string; input: unknown }> = [];
let lastDispatchOptions: HandoffDispatchOptions | null = null;
const startThreadCalls: unknown[] = [];
const startThreadOpts: StartThreadOptions[] = [];
const buildArgs: Array<{
  documentPath: string | null;
  docRelativePath?: string;
  folderRelativePath?: string;
  workspace: unknown;
  instruction: string;
  mentions: readonly string[];
  selection?: unknown;
}> = [];
const toastErrors: string[] = [];
let dispatchImpl: () => Promise<{ ok: boolean }> = () => Promise.resolve({ ok: true });
let builderReturnsNull = false;
const terminalLaunchCalls: Array<{ input: unknown; cli: string | undefined }> = [];

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({
      dispatch: (target: string, input: unknown, options: HandoffDispatchOptions) => {
        dispatchCalls.push({ target, input });
        lastDispatchOptions = options;
        return dispatchImpl();
      },
    }),
    buildComposerHandoffInput: (args: {
      documentPath: string | null;
      docRelativePath?: string;
      folderRelativePath?: string;
      workspace: unknown;
      instruction: string;
      mentions: readonly string[];
      selection?: unknown;
    }) => {
      buildArgs.push(args);
      if (builderReturnsNull || !args.workspace) return null;
      return {
        compose: {
          instruction: args.instruction,
          mentions: args.mentions,
          selection: args.selection,
        },
      };
    },
    startAgentThreadForInput: (input: unknown, opts?: StartThreadOptions) => {
      startThreadCalls.push(input);
      startThreadOpts.push(opts);
    },
  };
});

vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string')
          toastErrors.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

const agentSetup = { offered: true, open: vi.fn() };
beforeEach(() => {
  agentSetup.open.mockClear();
  __resetComposerDraftForTests();
});

vi.doMock('@/components/settings/settings-page-opener', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/settings/settings-page-opener')>();
  return {
    ...actual,
    useSettingsPageOpener: () => (agentSetup.offered ? agentSetup.open : null),
  };
});

const { BottomComposer } = await import('./BottomComposer');
const { TerminalLaunchProvider } = await import('./handoff/TerminalLaunchContext');
const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
  '@/components/ui/base-dialog'
);

type ComposerProps = ComponentProps<typeof BottomComposer>;

const ALL_INSTALLED: Record<string, { installed: boolean | null }> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

function renderComposer(
  documentPath = 'notes.md',
  props: Partial<{
    dismissed: boolean;
    editorVisible: boolean;
    onAutoFoldChange: (folded: boolean) => void;
    onDismiss: () => void;
    onReopen: () => void;
  }> = {},
  options: { strict?: boolean; surface?: EditorSurface } = {},
) {
  const view = renderWithI18n(
    <BottomComposer
      documentPath={documentPath}
      surface={options.surface ?? 'wysiwyg'}
      {...props}
    />,
    { reactStrictMode: options.strict },
  );
  return {
    ...view,
    rerender: (next: ComposerProps) => view.rerender(<BottomComposer {...next} />),
  };
}

function renderComposerWithTerminal(
  documentPath = 'notes.md',
  installedClis: Record<string, boolean> = {},
) {
  return renderWithI18n(
    <TerminalLaunchProvider
      value={{
        launchInTerminal: (input, cli, onSettled) => {
          terminalLaunchCalls.push({ input, cli });
          onSettled?.(true);
        },
        installedClis,
      }}
    >
      <BottomComposer documentPath={documentPath} surface="wysiwyg" />
    </TerminalLaunchProvider>,
  );
}

function renderComposerWithThrowingTerminal(documentPath = 'notes.md') {
  return renderWithI18n(
    <TerminalLaunchProvider
      value={{
        launchInTerminal: () => {
          throw new Error('no terminal session');
        },
        installedClis: {},
      }}
    >
      <BottomComposer documentPath={documentPath} surface="wysiwyg" />
    </TerminalLaunchProvider>,
  );
}

function renderComposerWithInstalledClis(installed: Record<string, boolean>) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { ptyAvailable: true },
      terminal: { cliInstalledMap: async () => installed },
    },
  });
  return renderComposerWithTerminal('notes.md', installed);
}

function renderFolderComposer(folderPath = 'specs/foo') {
  return renderWithI18n(<BottomComposer folderPath={folderPath} />);
}

function getInput(): HTMLTextAreaElement {
  const input = screen.getByRole('textbox', { name: 'Ask AI' });
  if (!(input instanceof HTMLTextAreaElement))
    throw new Error('the Ask AI field is not a textarea');
  return input;
}

function sendButton(): HTMLButtonElement {
  const send = screen.getByTestId('ask-ai-send');
  if (!(send instanceof HTMLButtonElement)) throw new Error('Send is not a button');
  return send;
}

async function typePrompt(text: string): Promise<void> {
  await userEvent.fill(getInput(), text);
}

async function pressEnterInPrompt(): Promise<void> {
  act(() => getInput().focus());
  await userEvent.keyboard('{Enter}');
}

async function pressOpenAskAiShortcut(): Promise<void> {
  await userEvent.keyboard('{Shift>}{ControlOrMeta>}L{/ControlOrMeta}{/Shift}');
}

function recordOpenAskAiClaims(): boolean[] {
  const claimed: boolean[] = [];
  const record = (event: KeyboardEvent) => {
    if (matchesKeyboardShortcut(event, 'open-ask-ai')) claimed.push(event.defaultPrevented);
  };
  window.addEventListener('keydown', record);
  onTestFinished(() => window.removeEventListener('keydown', record));
  return claimed;
}

function openTooltip(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-slot="tooltip-content"]:not([data-closed])');
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = { ...ALL_INSTALLED };
  dispatchImpl = () => Promise.resolve({ ok: true });
  builderReturnsNull = false;
  liveSelection = null;
  liveFrontmatterSelection = null;
  mockInlineMentions = [];
  emitMentions = null;
  dispatchCalls.length = 0;
  startThreadCalls.length = 0;
  startThreadOpts.length = 0;
  recordAskedAiSpy.mockClear();
  buildArgs.length = 0;
  terminalLaunchCalls.length = 0;
  toast.clearAll();
  toastErrors.length = 0;
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  consoleErrorSpy.mockRestore();
  delete window.okDesktop;
});

describe('BottomComposer (shell behavior)', () => {
  test('the ⇧⌘L shortcut focuses the persistent field', async () => {
    renderComposer();
    const input = getInput();
    expect(document.activeElement).not.toBe(input);
    const claims = recordOpenAskAiClaims();

    await pressOpenAskAiShortcut();

    expect(document.activeElement).toBe(input);
    expect(claims).toEqual([true]);
  });

  test('mounting never steals focus, even under StrictMode effect double-invoke', () => {
    renderComposer('notes.md', {}, { strict: true });
    expect(document.activeElement).not.toBe(getInput());
  });

  test('⇧⌘L is ignored while a native form field is focused (no caret theft)', async () => {
    renderComposer();
    const composerInput = getInput();
    const nativeField = document.createElement('input');
    document.body.appendChild(nativeField);
    try {
      act(() => nativeField.focus());
      expect(document.activeElement).toBe(nativeField);
      const claims = recordOpenAskAiClaims();

      await pressOpenAskAiShortcut();

      expect(document.activeElement).toBe(nativeField);
      expect(document.activeElement).not.toBe(composerInput);
      expect(claims).toEqual([false]);
    } finally {
      nativeField.remove();
    }
  });

  test('the Add to prompt tooltip closes once the pointer leaves the button, even toward the tooltip', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderComposer();
    const addToPrompt = screen.getByTestId('ask-ai-add-to-prompt');

    await movePointerOnto(addToPrompt);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(openTooltip()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(100));
    const tooltip = await expect.poll(openTooltip).not.toBeNull().then(openTooltip);
    if (tooltip === null) throw new Error('the Add to prompt tooltip did not open');
    vi.useRealTimers();
    const tooltipBounds = tooltip.getBoundingClientRect();
    const bodyBounds = document.body.getBoundingClientRect();

    await userEvent.unhover(addToPrompt, {
      force: true,
      position: {
        x: tooltipBounds.left - bodyBounds.left + tooltipBounds.width / 2,
        y: tooltipBounds.top - bodyBounds.top + tooltipBounds.height / 2,
      },
    });

    await expect.poll(openTooltip, { timeout: 200 }).toBeNull();
  });
});

describe('BottomComposer (dispatch + picker + sticky default)', () => {
  test('Enter dispatches to the first-installed default carrying the typed instruction', async () => {
    renderComposer('specs/foo/SPEC.md');

    await typePrompt('condense this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(dispatchCalls[0]?.target).toBe('claude-code');
    expect(buildArgs[0]).toMatchObject({
      documentPath: 'specs/foo/SPEC.md',
      workspace: { contentDir: '/tmp/project', pathSeparator: '/' },
      instruction: 'condense this doc',
    });
    expect(dispatchCalls[0]?.input).toMatchObject({
      compose: { instruction: 'condense this doc' },
    });
    await waitFor(() => expect(getInput().value).toBe(''));
    expect(recordAskedAiSpy).toHaveBeenCalledTimes(1);
  });

  test('picking a non-default agent dispatches to it and persists the choice', async () => {
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    const option = await screen.findByTestId('ask-ai-agent-option-codex');
    expect(
      option.closest('[data-composer-portal]'),
      'the scroll clamp knows this portalled menu as part of the composer by this marker',
    ).not.toBeNull();
    await userEvent.click(option);

    expect(loadStickyDefaultAgent()).toBe('codex');

    await typePrompt('do the thing');
    await pressEnterInPrompt();

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(dispatchCalls[0]?.target).toBe('codex');
  });

  test('with a registered agent and nothing picked, the primary defaults to in-app thread', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    expect(loadStickyDefaultAgent()).toBeNull();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask Claude Agent');

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(startThreadCalls).toHaveLength(1));
    expect(startThreadOpts[0]).toMatchObject({ agent: { source: 'registry', id: 'claude-acp' } });
    expect(dispatchCalls).toHaveLength(0);
  });

  test('a message that failed to send and then went to a desktop agent no longer says it was not sent', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    const folds: boolean[] = [];
    const { container } = renderComposer('notes.md', {
      onAutoFoldChange: (folded) => folds.push(folded),
    });
    Object.assign(container.style, { position: 'relative', height: '100px', lineHeight: '20px' });
    await waitFor(() => expect(folds.at(-1)).toBe(true));
    await typePrompt('summarize this doc');
    await pressEnterInPrompt();
    await waitFor(() => expect(startThreadOpts).toHaveLength(1));
    act(() => getInput().blur());
    container.style.height = '90px';
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(folds.at(-1)).toBe(false);
    act(() => startThreadOpts[0]?.onSettled?.(false));
    expect((await screen.findByRole('alert')).textContent).toContain('Message not sent.');
    container.style.height = '100px';
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(folds.at(-1)).toBe(false);

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-codex'));
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  test('while the bars make room for writing, Ask stays for its own focus and open menu and gives way to the page otherwise', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    const { container } = renderComposer();
    container.setAttribute('data-writing-space', '');
    const ask = screen.getByTestId('bottom-composer');
    const height = () => ask.getBoundingClientRect().height;
    await expect.poll(height).toBe(0);

    await typePrompt('summarize this doc');
    await expect.poll(height).toBeGreaterThan(0);
    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    const option = await screen.findByTestId('ask-ai-agent-option-codex');
    await expect
      .poll(() => option.closest('[role="menu"]')?.contains(document.activeElement))
      .toBe(true);
    expect(height()).toBeGreaterThan(0);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('ask-ai-agent-option-codex')).toBeNull());

    act(() => getInput().focus());
    await pressEnterInPrompt();
    await waitFor(() => expect(startThreadOpts).toHaveLength(1));
    act(() => getInput().blur());
    await expect.poll(height).toBe(0);
    act(() => getInput().focus());
    act(() => startThreadOpts[0]?.onSettled?.(false));
    expect((await screen.findByRole('alert')).textContent).toContain('Message not sent.');
    expect(height()).toBeGreaterThan(0);
    act(() => getInput().blur());
    await expect.poll(height).toBe(0);

    container.removeAttribute('data-writing-space');
    await expect.poll(height).toBeGreaterThan(0);
    expect(screen.getByRole('alert').textContent).toContain('Message not sent.');
    container.setAttribute('data-writing-space', '');

    const otherMenu = document.body.appendChild(document.createElement('div'));
    onTestFinished(() => otherMenu.remove());
    otherMenu.setAttribute('data-composer-portal', '');
    otherMenu.tabIndex = -1;
    act(() => otherMenu.focus());
    expect(document.activeElement).toBe(otherMenu);
    await expect.poll(height).toBe(0);
  });

  test('retrying an older message in a desktop agent leaves the notice that a newer one was not sent', async () => {
    dispatchImpl = () => Promise.resolve({ ok: false });
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();
    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-codex'));
    await typePrompt('summarize this doc');
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    const retryOlder = lastDispatchOptions?.onRetryOpened;

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(
      await screen.findByTestId('ask-ai-agent-option-thread-registry:claude-acp'),
    );
    await typePrompt('list the open questions');
    await userEvent.click(sendButton());
    await waitFor(() => expect(startThreadOpts).toHaveLength(1));
    act(() => startThreadOpts[0]?.onSettled?.(false));
    expect((await screen.findByRole('alert')).textContent).toContain('Message not sent.');

    act(() => retryOlder?.());

    expect(recordAskedAiSpy).toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Message not sent.');
    expect(getInput().value).toBe('list the open questions');
  });

  test('registered agents get their own thread rows; picking one becomes the default', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    registerAgent({ source: 'registry', id: 'cursor-acp', name: 'Cursor Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    expect(screen.queryByTestId('ask-ai-agent-option-thread')).toBeNull();
    await userEvent.click(
      await screen.findByTestId('ask-ai-agent-option-thread-registry:claude-acp'),
    );

    expect(loadStickyDefaultAgent()).toBe('in-app-thread');
    expect(getDefaultRegisteredAgent()).toMatchObject({ id: 'claude-acp' });
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask Claude Agent');

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();
    await waitFor(() => expect(startThreadCalls).toHaveLength(1));
    expect(startThreadCalls[0]).toMatchObject({ compose: { instruction: 'summarize this doc' } });
    expect(startThreadOpts[0]).toMatchObject({ agent: { source: 'registry', id: 'claude-acp' } });
    expect(dispatchCalls).toHaveLength(0);
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
    act(() => startThreadOpts[0]?.onSettled?.(true));
    expect(recordAskedAiSpy).toHaveBeenCalledTimes(1);
  });

  test('on the Cloud web app the agent menu has no Configure agents row', async () => {
    agentSetup.offered = false;
    onTestFinished(() => {
      agentSetup.offered = true;
    });
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await screen.findAllByRole('menuitem');

    expect(screen.queryByTestId('ask-ai-agent-option-settings')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Configure agents' })).toBeNull();
  });

  test('the Settings row opens Configure agents', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    renderComposer();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-settings'));

    expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    expect(startThreadCalls).toHaveLength(0);
    expect(dispatchCalls).toHaveLength(0);
  });

  test('a terminal launch that throws keeps the draft, toasts, and records no Ask-AI step', async () => {
    renderComposerWithThrowingTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal'));

    await typePrompt('summarize this doc');
    await pressEnterInPrompt();

    await waitFor(() => expect(toastErrors.length).toBeGreaterThan(0));
    expect(toastErrors.some((m) => m.includes('open the terminal'))).toBe(true);
    expect(getInput().value).toBe('summarize this doc');
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
    expect(dispatchCalls).toHaveLength(0);
  });

  test('the Codex CLI option launches the docked terminal with cli=codex', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal-codex'));

    expect(loadStickyDefaultAgent()).toBe('terminal-cli:codex');
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Codex CLI');

    await typePrompt('do the codex thing');
    expect(terminalLaunchCalls).toHaveLength(0);
    await pressEnterInPrompt();

    await waitFor(() => expect(terminalLaunchCalls).toHaveLength(1));
    expect(terminalLaunchCalls[0]).toMatchObject({
      cli: 'codex',
      input: { compose: { instruction: 'do the codex thing' } },
    });
    expect(dispatchCalls).toHaveLength(0);
    expect(recordAskedAiSpy).toHaveBeenCalledTimes(1);
  });

  test('a sticky per-CLI pick from a prior session preselects that CLI on mount', () => {
    saveStickyDefaultAgent('terminal-cli:cursor');
    renderComposerWithTerminal();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor CLI');
  });

  test('desktop with no sticky pick leads with the first-installed CLI (Codex when Claude is absent)', async () => {
    renderComposerWithInstalledClis({
      claude: false,
      codex: true,
      opencode: false,
      cursor: true,
    });
    await waitFor(() =>
      expect(screen.getByTestId('ask-ai-send').textContent).toContain('Codex CLI'),
    );
  });

  test('no CLI installed and no in-app agent shows a plain Ask — no forced Claude CLI', async () => {
    renderComposerWithInstalledClis({
      claude: false,
      codex: false,
      opencode: false,
      cursor: false,
    });
    await waitFor(() => expect(screen.getByTestId('ask-ai-send').textContent).toContain('Ask'));
    expect(screen.getByTestId('ask-ai-send').textContent).not.toContain('Claude CLI');
  });

  test('a sticky agent from a prior session is preselected on mount', () => {
    saveStickyDefaultAgent('codex');
    renderComposer();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('ChatGPT');
  });

  test('a sticky agent that is no longer installed falls back to first-installed', () => {
    saveStickyDefaultAgent('cursor');
    installStates = { ...ALL_INSTALLED, cursor: { installed: false } };
    renderComposer();

    const send = screen.getByTestId('ask-ai-send');
    expect(send.textContent).toContain('Claude');
    expect(send.textContent).not.toContain('Cursor');
  });

  test('Send shows a pending state while the dispatch is in flight', async () => {
    let resolveDispatch: (value: { ok: boolean }) => void = () => {};
    dispatchImpl = () => {
      const { promise, resolve } = Promise.withResolvers<{ ok: boolean }>();
      resolveDispatch = resolve;
      return promise;
    };

    saveStickyDefaultAgent('cursor');
    renderComposer();
    await typePrompt('in flight');
    await userEvent.click(sendButton());

    expect(sendButton()).toHaveAttribute('aria-disabled', 'true');
    expect(getInput().value).toBe('in flight');

    expect(dispatchCalls.map((call) => call.target)).toEqual(['cursor']);
    act(() => saveStickyDefaultAgent('codex'));
    expect(sendButton()).toHaveAccessibleName('Open Cursor Desktop');

    act(() => {
      resolveDispatch({ ok: true });
    });

    await waitFor(() => expect(getInput().value).toBe(''));
    expect(sendButton()).toHaveAccessibleName('Open ChatGPT Desktop');
  });

  test('Send is disabled and Enter is a no-op while the field is empty', async () => {
    renderComposer();

    expect(sendButton().disabled).toBe(true);
    await pressEnterInPrompt();
    expect(dispatchCalls).toHaveLength(0);
  });
});

describe('BottomComposer (selection pill)', () => {
  const inlineSel = {
    surface: 'wysiwyg',
    documentPath: 'notes.md',
    markdown: 'hello world',
    charLen: 11,
    lineCount: 1,
  };
  const linesSel = {
    surface: 'source',
    documentPath: 'notes.md',
    markdown: 'a\nb\nc',
    charLen: 5,
    lineCount: 3,
    sourceLineStart: 10,
    sourceLineEnd: 12,
  };

  test('a live single-line selection renders a removable pill with a compact label (no raw text)', async () => {
    liveSelection = inlineSel;
    renderComposer();
    const pill = screen.getByTestId('composer-selection-pill');
    expect(pill.textContent).toContain('notes.md');
    expect(pill.textContent).not.toContain('hello world');

    await userEvent.click(screen.getByRole('button', { name: 'Remove selection' }));
    expect(screen.queryByTestId('composer-selection-pill')).toBeNull();
  });

  test('with a passage pinned the add menu offers no Commands, since a command could not carry it', async () => {
    setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
    onTestFinished(() => setBrowserBrainId(null));
    const agent = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
    registerAgent(agent);
    rememberAnnouncedCommands(agentCommandsScope(), [
      {
        previous: undefined,
        info: {
          threadId: 'review-chat',
          agent,
          title: 'Review',
          status: 'ready',
          createdAt: 1,
          lastActivityAt: 1,
          lastSeq: -1,
          availableCommands: [{ name: 'review', description: 'Review the page' }],
        },
      },
    ]);
    liveSelection = inlineSel;
    renderComposer();
    const openAddMenu = async () => {
      await userEvent.click(screen.getByTestId('ask-ai-add-to-prompt'));
      await screen.findByRole('menuitem', { name: 'Attach files' });
    };

    await openAddMenu();
    expect(screen.queryByRole('menuitem', { name: /Commands/ })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Remove selection' }));
    await openAddMenu();
    expect(screen.getByRole('menuitem', { name: /Commands/ })).toBeTruthy();
  });

  test('a multi-line source selection shows a compact line-range label', () => {
    liveSelection = linesSel;
    renderComposer();
    expect(screen.getByTestId('composer-selection-pill').textContent).toContain('notes.md (10-12)');
  });

  test('submit threads the selection (as inline) into the dispatch input', async () => {
    liveSelection = inlineSel;
    renderComposer('notes.md');
    await typePrompt('summarize this');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.selection).toEqual({ kind: 'inline', markdown: 'hello world' });
    expect(dispatchCalls[0]?.input).toMatchObject({
      compose: { selection: { kind: 'inline', markdown: 'hello world' } },
    });
  });

  test('a pinned selection alone (empty instruction) enables Send and dispatches', async () => {
    liveSelection = inlineSel;
    renderComposer();
    expect(sendButton().disabled).toBe(false);
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.selection).toEqual({ kind: 'inline', markdown: 'hello world' });
    await waitFor(() => expect(screen.queryByTestId('composer-selection-pill')).toBeNull());
  });

  test('the lead doc is the SELECTION’s own doc, not the active doc (cross-doc pin)', async () => {
    liveSelection = { ...inlineSel, documentPath: 'docA.md' };
    renderComposer('docB.md');
    await typePrompt('explain this passage');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.documentPath).toBe('docA.md');
    expect(buildArgs[0]?.mentions).not.toContain('docA.md');
  });
});

describe('BottomComposer (folder mode)', () => {
  test('the folder is a context chip from the start, and removing it sends to the whole brain', async () => {
    renderFolderComposer('specs/foo');
    const chip = await screen.findByTestId('composer-context-chip-file-specs/foo');
    expect(chip.textContent).toContain('foo');
    expect(screen.queryByTestId('ask-ai-collapse')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /Remove foo from context/i }));
    expect(screen.queryByTestId('composer-context-chip-file-specs/foo')).toBeNull();
    await typePrompt('audit everything');
    await userEvent.click(sendButton());

    await waitFor(() => expect(buildArgs).toHaveLength(1));
    expect(buildArgs[0]).toMatchObject({ documentPath: null, instruction: 'audit everything' });
    expect(buildArgs[0]?.folderRelativePath).toBeUndefined();
  });

  test.each([
    ['as its chip', false],
    ['mentioned in the text after its chip was removed', true],
  ])('a prompt goes out about the folder itself with the folder %s', async (_, mentioned) => {
    renderFolderComposer('specs/foo');
    if (mentioned) {
      await userEvent.click(screen.getByRole('button', { name: /Remove foo from context/i }));
      mockInlineMentions = ['specs/foo'];
    }
    await typePrompt('audit this folder');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]).toMatchObject({
      documentPath: null,
      folderRelativePath: 'specs/foo',
      instruction: 'audit this folder',
    });
    expect(buildArgs[0]?.mentions).not.toContain('specs/foo');
    expect(dispatchCalls[0]?.target).toBe('claude-code');
  });
});

describe('BottomComposer (top-row file-context chips lifecycle)', () => {
  test('the first keystroke adds the active file as a top-row chip (basename label)', async () => {
    renderComposer('specs/foo/SPEC.md');
    expect(screen.queryByTestId('composer-context-chips')).toBeNull();
    await typePrompt('do a thing');
    const chip = await screen.findByTestId('composer-context-chip-file-specs/foo/SPEC.md');
    expect(chip.textContent).toContain('SPEC.md');
    expect(screen.getByRole('button', { name: /Remove SPEC\.md from context/i })).toBeTruthy();
  });

  test('a file mentioned in the text has no chip until the mention is removed', async () => {
    mockInlineMentions = ['fileA.md'];
    renderComposer('fileA.md');
    await typePrompt('@fileA do it');
    expect(screen.queryByTestId('composer-context-chip-file-fileA.md')).toBeNull();

    act(() => emitMentions?.([]));
    expect(await screen.findByTestId('composer-context-chip-file-fileA.md')).toBeTruthy();
  });

  test('dispatch carries the file-chip set as @path mentions (active doc is the lead)', async () => {
    const { rerender } = renderComposer('fileA.md');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');
    rerender({ documentPath: 'fileB.mdx', surface: 'wysiwyg' });
    await screen.findByTestId('composer-context-chip-file-fileB.mdx');
    expect(screen.getByTestId('composer-context-chip-file-fileA.md')).toBeTruthy();

    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]).toMatchObject({
      documentPath: 'fileB.mdx',
      docRelativePath: 'fileB.mdx',
      mentions: ['fileA.md'],
    });
  });

  test('a removed file chip stays away for this draft, even after visiting another file and coming back, and the prompt goes to the whole brain', async () => {
    const { rerender } = renderComposer('fileA.md');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');
    await userEvent.click(screen.getByRole('button', { name: /Remove fileA\.md from context/i }));
    rerender({ documentPath: 'fileB.md', surface: 'wysiwyg' });
    await screen.findByTestId('composer-context-chip-file-fileB.md');
    await userEvent.click(screen.getByRole('button', { name: /Remove fileB\.md from context/i }));
    rerender({ documentPath: 'fileA.md', surface: 'wysiwyg' });
    expect(screen.queryByTestId('composer-context-chips')).toBeNull();

    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.documentPath).toBeNull();
    expect(buildArgs[0]?.mentions).toEqual([]);
  });

  test('the file-chip set + dismissals reset after a dispatch', async () => {
    renderComposer('fileA.md');
    await typePrompt('drafting');
    await screen.findByTestId('composer-context-chip-file-fileA.md');

    await userEvent.click(sendButton());
    await waitFor(() => expect(getInput().value).toBe(''));
    expect(screen.queryByTestId('composer-context-chips')).toBeNull();

    await typePrompt('again');
    expect(await screen.findByTestId('composer-context-chip-file-fileA.md')).toBeTruthy();
  });
});

describe('BottomComposer (compact selection chip + preview)', () => {
  const headingSel = {
    surface: 'wysiwyg',
    documentPath: 'notes.md',
    markdown: '## Heading\n- item one\n- item two',
    charLen: 30,
    lineCount: 3,
  };
  const frontmatterSel = {
    surface: 'frontmatter',
    documentPath: 'notes.md',
    markdown: 'a long description value',
    charLen: 24,
    lineCount: 1,
  };

  test('expanding the chip peeks the light-rendered preview (no literal ## / -)', async () => {
    liveSelection = headingSel;
    renderComposer('notes.md');
    expect(screen.queryByTestId('composer-selection-preview')).toBeNull();

    await userEvent.click(screen.getByTestId('composer-selection-peek'));
    const preview = screen.getByTestId('composer-selection-preview');
    expect(preview.textContent).toContain('Heading');
    expect(preview.textContent).toContain('• item one');
    expect(preview.textContent).not.toContain('##');
    expect(preview.textContent).not.toContain('- item');
  });

  const sentenceSel = {
    surface: 'wysiwyg',
    documentPath: 'notes.md',
    markdown: 'Music starts at seven.',
    charLen: 22,
    lineCount: 1,
  };

  const doors = { ...sentenceSel, markdown: 'Doors open at six.', charLen: 18 };

  const evening = Array.from({ length: 40 }, () => sentenceSel.markdown).join(' ');
  const eveningSel = { ...sentenceSel, markdown: evening, charLen: evening.length };
  const passageStatus = () => screen.getByTestId('composer-passage-status').textContent;

  async function movePointerAway() {
    const page = document.body.appendChild(document.createElement('p'));
    onTestFinished(() => page.remove());
    page.textContent = 'Doors open at six.';
    await movePointerOnto(page);
  }

  test('returning to Send shows the changed words even when the label is the same', async () => {
    liveSelection = doors;
    const onAutoFoldChange = () => {};
    const { container, rerender } = renderComposer('notes.md', { onAutoFoldChange });
    Object.assign(container.style, { position: 'relative', height: '600px', lineHeight: '20px' });
    await typePrompt('Who opens the hall?');
    const peek = screen.getByRole('button', {
      name: 'notes.md (selection) Show selection preview',
    });
    act(() => getInput().blur());

    const mark = (selection: typeof doors) => {
      liveSelection = selection;
      rerender({ documentPath: 'notes.md', surface: 'wysiwyg', onAutoFoldChange });
    };
    mark(sentenceSel);
    expect(passageStatus()).toBe('');
    expect(screen.queryByTestId('composer-selection-preview')).toBeNull();
    const before = sendButton().getBoundingClientRect();
    await movePointerOnto(sendButton());
    expect((await screen.findByTestId('composer-selection-preview')).textContent).toBe(
      sentenceSel.markdown,
    );
    expect(peek.textContent).toBe('notes.md (selection)');
    expect(passageStatus()).toBe('Your question will include a different passage.');
    expect(sendButton().getBoundingClientRect().top).toBe(before.top);

    const box = screen.getByTestId('ask-ai-composer-card');
    const height = box.offsetHeight;
    await movePointerAway();
    mark(eveningSel);
    expect(box.offsetHeight).toBe(height);

    await userEvent.click(sendButton());
    await waitFor(() => expect(buildArgs[0]?.selection).toMatchObject({ markdown: evening }));
  });

  test('after its passage is removed with the keyboard, a question says nothing about the next ones until one is back', async () => {
    liveSelection = doors;
    const { rerender } = renderComposer();
    const mark = (selection: typeof doors | null) => {
      liveSelection = selection;
      rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
    };
    await typePrompt('Who opens the hall?');
    await movePointerAway();
    mark(sentenceSel);
    await waitFor(() => expect(passageStatus()).toContain('different passage'));
    mark(null);

    act(() => screen.getByRole('button', { name: 'Remove selection' }).focus());
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByTestId('composer-selection-pill')).toBeNull();
    expect(passageStatus()).toBe('');
    mark(doors);
    mark(sentenceSel);
    expect(screen.getByTestId('composer-selection-pill')).toBeTruthy();
    expect(passageStatus()).toBe('');
    expect(screen.queryByTestId('composer-selection-preview')).toBeNull();
  });

  test.each([
    ['nothing is typed yet', headingSel, ''],
    ['the question had no passage', null, 'Who opens the hall?'],
  ])('a marked passage stays behind its label while %s', async (_, before, question) => {
    liveSelection = before;
    const { rerender } = renderComposer();
    if (question !== '') await typePrompt(question);
    act(() => getInput().focus());
    act(() => getInput().blur());

    liveSelection = { ...sentenceSel, markdown: 'Music starts', charLen: 12 };
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
    liveSelection = sentenceSel;
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
    act(() => getInput().focus());
    expect(screen.getByTestId('composer-selection-pill').textContent).toContain('(selection)');
    expect(screen.queryByTestId('composer-selection-preview')).toBeNull();
    const peek = screen.getByTestId('composer-selection-peek');
    await userEvent.click(peek);
    expect(screen.getByTestId('composer-selection-preview').textContent).toBe(sentenceSel.markdown);
    act(() => peek.blur());
    liveSelection = doors;
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
    expect(screen.getByTestId('composer-selection-preview').textContent).toBe(doors.markdown);
  });

  test('an open preview follows the marked text but keeps its height until one is back in the box', async () => {
    liveSelection = doors;
    const { rerender } = renderComposer();
    await typePrompt('Who opens the hall?');
    const peek = screen.getByTestId('composer-selection-peek');
    await userEvent.click(peek);
    act(() => peek.blur());
    const preview = () => screen.getByTestId('composer-selection-preview').textContent;
    const box = screen.getByTestId('ask-ai-composer-card');
    const height = box.offsetHeight;

    liveSelection = eveningSel;
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
    fireEvent.pointerMove(getInput(), { buttons: 1 });
    expect(preview()).toBe(evening);
    expect(box.offsetHeight).toBe(height);
    act(() => getInput().focus());
    expect(box.offsetHeight).toBeGreaterThan(height);

    await userEvent.click(peek);
    act(() => peek.blur());
    act(() => getInput().focus());
    expect(screen.queryByTestId('composer-selection-preview')).toBeNull();
    liveSelection = doors;
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
    expect(preview()).toBe(doors.markdown);
    await typePrompt('');
    await waitFor(() => expect(screen.queryByTestId('composer-selection-preview')).toBeNull());
  });

  test('a preview that would hide the question leaves its label instead', async ({ signal }) => {
    liveSelection = headingSel;
    const folds: boolean[] = [];
    const onAutoFoldChange = (folded: boolean) => folds.push(folded);
    const { container, rerender } = renderComposer('notes.md', { onAutoFoldChange });
    await typePrompt('Who opens the hall?');
    const height = screen.getByTestId('bottom-composer').offsetHeight + 60;
    Object.assign(container.style, {
      position: 'relative',
      height: `${height}px`,
      lineHeight: '20px',
    });
    act(() => getInput().blur());
    await waitFor(() => expect(folds.at(-1)).toBe(false));

    liveSelection = sentenceSel;
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg', onAutoFoldChange });
    await movePointerOnto(sendButton());
    await waitFor(() => expect(passageStatus()).toContain('different passage'));
    await framesPassed(signal);
    expect(folds).not.toContain(true);
    expect(screen.getByTestId('composer-selection-peek').getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  test('a frontmatter-surface selection pins the same pill as a body selection', async () => {
    liveFrontmatterSelection = frontmatterSel;
    renderComposer('notes.md');
    const pill = screen.getByTestId('composer-selection-pill');
    expect(pill).toBeTruthy();
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    expect(buildArgs[0]?.selection).toMatchObject({ kind: 'inline' });
  });
});

describe('BottomComposer (dismiss / reopen)', () => {
  test('clicking the collapse handle calls onDismiss', async () => {
    const onDismiss = vi.fn(() => {});
    renderComposer('notes.md', { onDismiss });

    await userEvent.click(screen.getByRole('button', { name: 'Collapse Ask AI' }));

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test('⇧⌘L reads the current dismissed state, so a dismiss on a live instance still reopens', async () => {
    const onReopen = vi.fn(() => {});
    const { rerender } = renderComposer('notes.md', { onReopen });

    rerender({ documentPath: 'notes.md', surface: 'wysiwyg', onReopen, dismissed: true });
    expect(screen.queryByTestId('bottom-composer')).toBeNull();
    await pressOpenAskAiShortcut();

    expect(
      onReopen,
      'the open-Ask-AI subscription has no deps, so it is built once at mount and never rebuilt, ' +
        'and dismissing returns null only after every hook has run, which keeps that one ' +
        'subscription alive on the same instance. Reading `dismissed` and `onReopen` out of the ' +
        'mount closure instead of at call time would route a post-dismiss ⇧⌘L to the focus ' +
        'branch, where the input ref is already null, and the composer would never reopen',
    ).toHaveBeenCalledTimes(1);
  });
});

describe('BottomComposer (failure + defensive guards)', () => {
  test('an app that did not open leaves the prompt in the field and adds no toast of its own', async () => {
    dispatchImpl = () => Promise.resolve({ ok: false });

    renderComposer();
    await typePrompt('condense this doc');
    await userEvent.click(sendButton());

    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    expect(getInput().value).toBe('condense this doc');
    expect(toastErrors).toHaveLength(0);
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
  });

  test('a retry that opens the app clears the prompt', async () => {
    dispatchImpl = () => Promise.resolve({ ok: false });
    renderComposer();
    await typePrompt('condense this doc');
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    expect(getInput().value).toBe('condense this doc');

    act(() => lastDispatchOptions?.onRetryOpened?.());

    expect(getInput().value).toBe('');
  });

  test('text typed while the app opens stays in the field', async () => {
    const opening = Promise.withResolvers<{ ok: boolean }>();
    dispatchImpl = () => opening.promise;

    renderComposer();
    await typePrompt('condense this doc');
    await userEvent.click(sendButton());
    await waitFor(() => expect(dispatchCalls).toHaveLength(1));
    await typePrompt('and then the next one');
    await act(async () => opening.resolve({ ok: true }));

    await waitFor(() => expect(sendButton().disabled).toBe(false));
    expect(getInput().value).toBe('and then the next one');
  });

  test('a null build result surfaces a toast instead of a silent no-op', async () => {
    builderReturnsNull = true;

    renderComposer();
    await typePrompt('do the thing');
    await pressEnterInPrompt();

    await waitFor(() => expect(toastErrors).toHaveLength(1));
    expect(toastErrors[0]).toContain('send your prompt');
    expect(dispatchCalls).toHaveLength(0);
    expect(recordAskedAiSpy).not.toHaveBeenCalled();
  });
});

describe('BottomComposer ⇧⌘L — overlay gate', () => {
  test('declines ⇧⌘L while an overlay owns the keyboard', async () => {
    renderWithI18n(
      <>
        <BottomComposer documentPath="notes" surface="wysiwyg" />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Command palette</DialogTitle>
            <DialogDescription>Search files and commands</DialogDescription>
          </DialogContent>
        </Dialog>
      </>,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
    const composerInput = document.querySelector('textarea');
    expect(composerInput).not.toBeNull();
    const claims = recordOpenAskAiClaims();

    await pressOpenAskAiShortcut();

    expect(claims).toEqual([false]);
    expect(document.activeElement).not.toBe(composerInput);
  });
});

describe('BottomComposer (end-of-document scroll compensation)', () => {
  const PORT_BOTTOM = 700;
  const CARD_TOP = 600;
  const CARET_INSIDE_THE_GAP = 700;
  const CARET_INSIDE_THE_GAP_AFTER_A_REVEAL = 900;
  const planted: HTMLElement[] = [];
  const editors: Editor[] = [];
  const cmViews: CodeMirrorView[] = [];
  const registered: Array<{ documentPath: string; editor: Editor }> = [];
  const registeredCmViews: Array<{ documentPath: string; view: CodeMirrorView }> = [];

  async function registerCaseEditor(documentPath: string, editor: Editor): Promise<void> {
    const { registerEditor } = await import('@/editor/active-editor');
    registerEditor(documentPath, editor);
    registered.push({ documentPath, editor });
  }

  async function registerCaseCmView(
    documentPath: string,
    host: FullPageCmHost,
    view: CodeMirrorView,
  ): Promise<void> {
    const { registerFullPageCmView } = await import('@/editor/full-page-cm-views');
    registerFullPageCmView(documentPath, view, host);
    registeredCmViews.push({ documentPath, view });
  }

  function trackScroll(el: HTMLElement, scrollTop: number): number[] {
    const writes: number[] = [];
    let current = scrollTop;
    Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => current,
      set: (next: number) => {
        current = next;
        writes.push(next);
      },
    });
    el.getBoundingClientRect = () => new DOMRect(0, 0, 0, PORT_BOTTOM);
    return writes;
  }

  function plantScrollport(scrollTop: number): { el: HTMLElement; writes: number[] } {
    const el = document.createElement('div');
    el.className = 'editor-doc-scroll';
    const writes = trackScroll(el, scrollTop);
    document.body.appendChild(el);
    planted.push(el);
    return { el, writes };
  }

  function plantCmScrollport(
    host: FullPageCmHost,
    scrollTop: number,
    caretDocY: number,
  ): { view: CodeMirrorView; writes: number[] } {
    const outer = document.createElement('div');
    outer.className = 'editor-doc-scroll';
    const selector = FULL_PAGE_CM_HOST_SELECTORS[host];
    const hostEl = document.createElement('div');
    if (selector.startsWith('[')) hostEl.setAttribute(selector.slice(1, -1), '');
    else hostEl.className = selector.slice(1);
    outer.append(hostEl);
    document.body.append(outer);
    planted.push(outer);
    const view = new CodeMirrorView({ parent: hostEl, doc: 'caret' });
    cmViews.push(view);
    const writes = trackScroll(view.scrollDOM, scrollTop);
    vi.spyOn(view, 'coordsAtPos').mockImplementation(() => ({
      top: caretDocY - view.scrollDOM.scrollTop - 18,
      bottom: caretDocY - view.scrollDOM.scrollTop,
      left: 0,
      right: 0,
    }));
    return { view, writes };
  }

  function plantPortal(attributes: Record<string, string>): HTMLElement {
    const portal = document.createElement('div');
    for (const [name, value] of Object.entries(attributes)) portal.setAttribute(name, value);
    const row = document.createElement('button');
    row.type = 'button';
    portal.appendChild(row);
    document.body.appendChild(portal);
    planted.push(portal);
    return row;
  }

  function caretEditor(port: { el: HTMLElement }, caretDocY: number): Editor {
    const element = document.createElement('div');
    port.el.appendChild(element);
    const editor = new Editor({ element, extensions: [StarterKit], content: '<p>caret</p>' });
    editors.push(editor);
    vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(() => ({
      top: caretDocY - port.el.scrollTop - 18,
      bottom: caretDocY - port.el.scrollTop,
      left: 0,
      right: 0,
    }));
    return editor;
  }

  let clock = 0;
  let realGetBoundingClientRect: (this: Element) => DOMRect;

  function giveTheCardALayoutBox(): void {
    realGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      return this.matches('[data-testid="ask-ai-composer-card"]')
        ? new DOMRect(0, CARD_TOP, 0, PORT_BOTTOM - CARD_TOP)
        : realGetBoundingClientRect.call(this);
    };
  }

  function holdTheBackstopTimer(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }

  async function cardResizeDelivered(clockAfterIt = clock): Promise<void> {
    const card = screen.getByTestId('ask-ai-composer-card');
    await act(
      () =>
        new Promise<void>((resolve) => {
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            clock = clockAfterIt;
            resolve();
          });
          observer.observe(card);
        }),
    );
  }

  const nextFrame = () =>
    act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

  beforeEach(async () => {
    const { __resetScrollRestoreCoordination } = await import(
      '@/editor/scroll-restore-coordination'
    );
    __resetScrollRestoreCoordination();
    clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const realRequestAnimationFrame = window.requestAnimationFrame.bind(window);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) =>
      realRequestAnimationFrame(() => callback(clock)),
    );
    giveTheCardALayoutBox();
  });

  afterEach(async () => {
    cleanup();
    Element.prototype.getBoundingClientRect = realGetBoundingClientRect;
    vi.useRealTimers();
    vi.mocked(performance.now).mockRestore();
    vi.mocked(window.requestAnimationFrame).mockRestore();
    const { unregisterEditor } = await import('@/editor/active-editor');
    for (const { documentPath, editor } of registered.splice(0))
      unregisterEditor(documentPath, editor);
    const { unregisterFullPageCmView } = await import('@/editor/full-page-cm-views');
    for (const { documentPath, view } of registeredCmViews.splice(0)) {
      unregisterFullPageCmView(documentPath, view);
    }
    const { __resetScrollRestoreCoordination } = await import(
      '@/editor/scroll-restore-coordination'
    );
    __resetScrollRestoreCoordination();
    for (const editor of editors.splice(0)) editor.destroy();
    for (const view of cmViews.splice(0)) view.destroy();
    for (const el of planted.splice(0)) el.remove();
  });

  test('clamps only the scrollport the reader had already parked at its end', async () => {
    holdTheBackstopTimer();
    const nearEnd = plantScrollport(380);
    const midDocument = plantScrollport(100);

    renderComposer();
    await nextFrame();

    expect(
      nearEnd.writes,
      'a reader already at the end of the document has to be carried down as the card grows, ' +
        'which is the whole compensation this component performs',
    ).not.toHaveLength(0);
    expect(
      nearEnd.el.scrollTop,
      'the clamp target is `scrollHeight - clientHeight`, 1000 - 600 here, and the reader started ' +
        'at 380 — inside the 40px slack but not at the end. Writing back the position already ' +
        'held under-clamps by the difference, which the e2e oracle tolerates up to the resting ' +
        'clearance',
    ).toBe(400);
    expect(
      midDocument.writes,
      'a scrollport parked mid-document must be left alone. Dropping the pinned filter turns ' +
        'every composer resize into a scroll-jack to the end of every enumerated surface',
    ).toHaveLength(0);
  });

  test.each([
    { page: 'keeps the line written on the page above Ask AI', behindPx: 0, follows: true },
    {
      page: 'leaves a page alone whose line was already behind Ask AI',
      behindPx: 60,
      follows: false,
    },
    {
      page: 'leaves a zoomed page alone whose line is out of sight',
      behindPx: 0,
      outOfSightPx: 100,
      follows: false,
    },
  ])(
    'a notice that a message was not sent $page',
    async ({ behindPx, outOfSightPx = 0, follows }) => {
      const { publishedAskComposerHeightPx } = await import('@/editor/ask-composer-inset');
      const { scrollportVisibleBand } = await import('@/editor/utils/editor-visible-region');
      registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
      const port = plantScrollport(100);
      renderComposer();
      await typePrompt('summarize this doc');
      await pressEnterInPrompt();
      await waitFor(() => expect(startThreadOpts).toHaveLength(1));
      await cardResizeDelivered();
      const heightBefore = publishedAskComposerHeightPx();
      const cardEdge = scrollportVisibleBand(port.el).bottom;
      const editor = caretEditor(port, cardEdge + behindPx + port.el.scrollTop);
      await registerCaseEditor('notes.md', editor);
      editor.view.focus();
      expect(editor.view.hasFocus()).toBe(true);
      if (outOfSightPx > 0) {
        onTestFinished(() => {
          vi.unstubAllGlobals();
        });
        vi.stubGlobal('visualViewport', { pageTop: 0, height: cardEdge - outOfSightPx });
      }

      act(() => startThreadOpts[0]?.onSettled?.(false));
      await screen.findByRole('alert');
      await waitFor(() => expect(publishedAskComposerHeightPx()).toBeGreaterThan(heightBefore));

      const grownBy = publishedAskComposerHeightPx() - heightBefore;
      expect(port.el.scrollTop).toBe(100 + (follows ? Math.ceil(grownBy) : 0));
    },
  );

  test('reveals the caret when the composer opens and leaves the scrollport alone on a document switch', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('opened-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    await registerCaseEditor(
      'switched-doc',
      caretEditor(port, CARET_INSIDE_THE_GAP_AFTER_A_REVEAL),
    );

    const { rerender } = renderComposer('opened-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'the composer arriving over the document is the transition this reveal exists for. This ' +
        'case renders with `reactStrictMode` because the reveal effect schedules a frame its own ' +
        'cleanup cancels: a double-invoked mount has to re-schedule and still reveal',
    ).not.toHaveLength(0);

    const afterOpen = port.writes.length;
    rerender({ documentPath: 'switched-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes.length,
      'switching documents under an already-mounted, already-open composer is not the card ' +
        'arriving over a caret. Scrolling `.editor-doc-scroll` here is a delta ' +
        'ScrollPreservingContainer did not write, so it reads as an external scroll and abandons ' +
        'the restore it is mid-way through. The completed arrival has consumed its reveal, so ' +
        '`switched-doc` must keep its viewport even with a caret below the occlusion line',
    ).toBe(afterOpen);
  });

  test('a document switch inside the pending reveal frame reveals neither document', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('arrived-over-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    await registerCaseEditor(
      'switched-under-doc',
      caretEditor(port, CARET_INSIDE_THE_GAP_AFTER_A_REVEAL),
    );

    const { rerender } = renderComposer('arrived-over-doc');
    rerender({ documentPath: 'switched-under-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'the reveal reads the card geometry a frame after the effect schedules it, and a switch ' +
        'inside that window re-aims it: the frame was scheduled for the document the card ' +
        'arrived over, and the document under the card is now a different one. Revealing either ' +
        'scrolls `.editor-doc-scroll` during the switch restore, which is the write the ' +
        'doc-switch case above exists to forbid',
    ).toHaveLength(0);
  });

  test('a surface toggle under a mounted composer reveals neither surface', async () => {
    const wysiwygPort = plantScrollport(100);
    const cmPort = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);
    await registerCaseEditor('toggled-doc', caretEditor(wysiwygPort, CARET_INSIDE_THE_GAP));
    await registerCaseCmView('toggled-doc', 'textDocEditor', cmPort.view);

    const { rerender } = renderComposer('toggled-doc');
    await nextFrame();
    await nextFrame();
    const afterOpen = wysiwygPort.writes.length;

    rerender({ documentPath: 'toggled-doc', surface: 'source' });
    await nextFrame();
    await nextFrame();

    expect(
      cmPort.writes,
      'toggling into source mode under an already-open card is not the card arriving. ' +
        'mode-switch-landing owns where the source view lands, and a reveal firing here writes a ' +
        'scroll delta that landing did not make. The completed arrival has consumed its reveal, ' +
        'so the source viewport must stay with its mode-switch landing',
    ).toHaveLength(0);
    expect(wysiwygPort.writes.length).toBe(afterOpen);
  });

  test('a surface toggle inside the pending reveal frame reveals neither surface', async () => {
    const wysiwygPort = plantScrollport(100);
    const cmPort = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);
    await registerCaseEditor('mid-frame-doc', caretEditor(wysiwygPort, CARET_INSIDE_THE_GAP));
    await registerCaseCmView('mid-frame-doc', 'textDocEditor', cmPort.view);

    const { rerender } = renderComposer('mid-frame-doc');
    rerender({ documentPath: 'mid-frame-doc', surface: 'source' });
    await nextFrame();
    await nextFrame();

    expect(
      wysiwygPort.writes,
      'the frame was scheduled for the surface the card arrived over, and the surface under the ' +
        'card is now a different one. Dropping the surface half of the in-frame staleness check ' +
        'lets that frame reveal the visual editor caret while the document is painting its ' +
        'source view',
    ).toHaveLength(0);
    expect(cmPort.writes).toHaveLength(0);
  });

  test('a CodeMirror host that registers after the arrival frame is not chased', async () => {
    const port = plantCmScrollport('textDocEditor', 100, CARET_INSIDE_THE_GAP);

    renderComposer('late-host-doc', {}, { surface: 'source' });
    await nextFrame();
    await nextFrame();

    await registerCaseCmView('late-host-doc', 'textDocEditor', port.view);
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'a lazily loaded text or Mermaid host can finish mounting after the one reveal frame. ' +
        'Leaving that arrival alone is deliberate. All three full-page CodeMirror hosts build ' +
        'their EditorView with no selection, so a view that registers this late has its caret ' +
        'at position 0, which a bottom-anchored card cannot occlude. Subscribing to ' +
        'subscribeFullPageCmViewRegistry to retry would turn the one-shot reveal into a ' +
        'deferred write against a scrollport that mode-switch landing or scroll restore is ' +
        'still placing, which is the write the document-switch cases above and the ' +
        'yielded-frame cases below forbid. The stub caret here sits inside the gap, so a retry ' +
        'implementation reds this',
    ).toHaveLength(0);
  });

  test('a remount with the composer still open reveals again', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('remounted-doc', caretEditor(port, CARET_INSIDE_THE_GAP));

    const { unmount } = renderComposer('remounted-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();
    expect(port.writes).not.toHaveLength(0);

    unmount();
    port.el.scrollTop = 100;
    const beforeRemount = port.writes.length;

    renderComposer('remounted-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes.length,
      'the composer unmounts whenever the terminal or agents column opens, so closing one puts ' +
        'the card back over a document it never left. That is the card arriving, not a switch ' +
        'underneath a mounted one, so a fresh mount reveals again',
    ).toBeGreaterThan(beforeRemount);
  });

  test('a composer mounted under a hidden editor reveals on its first visible arrival, and a later hide and show does not reveal again', async () => {
    const port = plantScrollport(100);
    await registerCaseEditor('hidden-mount-doc', caretEditor(port, CARET_INSIDE_THE_GAP));

    const { rerender } = renderComposer(
      'hidden-mount-doc',
      { editorVisible: false },
      { strict: true },
    );
    await nextFrame();
    await nextFrame();
    expect(
      port.writes,
      'a hidden editor card has no caret on screen for the composer to clear, so a mount under ' +
        'it has to leave the scrollport alone',
    ).toHaveLength(0);

    rerender({ documentPath: 'hidden-mount-doc', surface: 'wysiwyg', editorVisible: true });
    await nextFrame();
    await nextFrame();
    expect(
      port.writes,
      'the editor showing for the first time under a composer that mounted while it was hidden ' +
        'is the card arriving over a caret it has never revealed. Gating the reveal on the ' +
        'mount-time visibility alone leaves that caret under the card',
    ).not.toHaveLength(0);

    port.el.scrollTop = 100;
    const beforeRoundTrip = port.writes.length;
    rerender({ documentPath: 'hidden-mount-doc', surface: 'wysiwyg', editorVisible: false });
    await nextFrame();
    rerender({ documentPath: 'hidden-mount-doc', surface: 'wysiwyg', editorVisible: true });
    await nextFrame();
    await nextFrame();
    expect(
      port.writes.length,
      'a Chat visit hides and shows the editor under a composer that already revealed. That is ' +
        'not an arrival, and a reveal here writes a delta the viewport restore did not make. The ' +
        'scroll is reset into the gap first, so a reveal on every show reds this',
    ).toBe(beforeRoundTrip);
  });

  test('a reveal frame yields to a held scroll suppression, and a reopen recovers it', async () => {
    const { acquireScrollRestoreSuppression } = await import(
      '@/editor/scroll-restore-coordination'
    );
    const port = plantScrollport(100);
    await registerCaseEditor('held-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    const held = acquireScrollRestoreSuppression('held-doc', 'navigation');

    const { rerender } = renderComposer('held-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'a landing or a navigation seam owns the scrollport while it holds a suppression, and it ' +
        'will place the document itself. The reveal has to yield rather than fight it',
    ).toHaveLength(0);

    held.release();
    rerender({ documentPath: 'held-doc', surface: 'wysiwyg', dismissed: true });
    await nextFrame();
    rerender({ documentPath: 'held-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'yielding costs the caret its reveal for that arrival, so it stays where the seam left it ' +
        'until the card arrives again. Closing and reopening flips `dismissed`, which marks the ' +
        'arrival reveal owed again and re-runs the effect, so it reveals',
    ).not.toHaveLength(0);
  });

  test('a reveal frame that yielded does not fire on the next document switch', async () => {
    const { acquireScrollRestoreSuppression } = await import(
      '@/editor/scroll-restore-coordination'
    );
    const port = plantScrollport(100);
    await registerCaseEditor('yielded-doc', caretEditor(port, CARET_INSIDE_THE_GAP));
    await registerCaseEditor(
      'after-yield-doc',
      caretEditor(port, CARET_INSIDE_THE_GAP_AFTER_A_REVEAL),
    );
    const held = acquireScrollRestoreSuppression('yielded-doc', 'navigation');

    const { rerender } = renderComposer('yielded-doc', {}, { strict: true });
    await nextFrame();
    await nextFrame();
    expect(
      port.writes,
      'precondition: the frame has to reach the held suppression and yield, or the switch ' +
        'below measures a latch that was never at risk',
    ).toHaveLength(0);

    held.release();
    rerender({ documentPath: 'after-yield-doc', surface: 'wysiwyg' });
    await nextFrame();
    await nextFrame();

    expect(
      port.writes,
      'a frame that yielded to a seam must not be retried on the next document switch, or the ' +
        'reveal lands against a scrollport ScrollPreservingContainer is restoring and the ' +
        'restore is abandoned. The effect does not re-run on a switch, so a yield costs that ' +
        'arrival its reveal and nothing carries over',
    ).toHaveLength(0);
  });

  test('stops clamping once the 300ms compensation budget is spent', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(380);

    renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    const beforeDeadline = atEnd.writes.length;
    expect(beforeDeadline).not.toBe(0);

    clock = 301;
    await nextFrame();
    const atTheDeadline = atEnd.writes.length;
    expect(
      atTheDeadline,
      'a computer that stalls between two frames can finish the whole padding transition in that ' +
        'gap, so the frame that ends the burst still has to move the page',
    ).toBeGreaterThan(beforeDeadline);
    await nextFrame();
    await nextFrame();

    expect(
      atEnd.writes.length,
      'without the elapsed-time exit the compensator stops being a burst that tracks one card ' +
        'resize and becomes a permanent clamp, holding every pinned scrollport at its end for the ' +
        'life of the mount and fighting every programmatic scroll that fires none of the four ' +
        'cancel events — CodeMirror reveal, outline navigation, find-jump, scroll restore',
    ).toBe(atTheDeadline);
  });

  test('follows a page that is still growing when its first frame comes late', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(380);

    renderComposer();
    await cardResizeDelivered(401);
    act(() => {
      vi.advanceTimersByTime(401);
    });
    await nextFrame();
    expect(atEnd.el.scrollTop).toBe(400);

    Object.defineProperty(atEnd.el, 'scrollHeight', { value: 1100, configurable: true });
    clock += 240;
    await nextFrame();

    expect(
      atEnd.el.scrollTop,
      'the room for the card is a 240ms padding transition that starts at the first frame, so a ' +
        'budget or a backstop that counts from the resize is spent before the page has grown',
    ).toBe(500);
  });

  const CANCEL_EVENTS = [
    ['keydown', 'the page', (target: HTMLElement) => fireEvent.keyDown(target, { key: 'PageUp' })],
    ['mousedown', 'a menu of the page', (target: HTMLElement) => fireEvent.mouseDown(target)],
    ['wheel', 'the page', (target: HTMLElement) => fireEvent.wheel(target, { deltaY: 64 })],
    ['touchstart', 'the page', (target: HTMLElement) => fireEvent.touchStart(target)],
  ] as const;

  test.each(CANCEL_EVENTS)(
    'a %s in the card or in a menu of its own keeps the clamp, and one in %s cancels it',
    async (eventName, elsewhere, fire) => {
      holdTheBackstopTimer();
      const atEnd = plantScrollport(400);
      const composerOwned = {
        'the agent menu': plantPortal({ 'data-composer-portal': '' }),
        'the mention menu': plantPortal({ 'data-suggestion-popup': 'composer-mention' }),
        'the slash command menu': plantPortal({ 'data-suggestion-popup': 'composer-slash' }),
      };
      const page = {
        'the page': atEnd.el,
        'a menu of the page': plantPortal({ 'data-suggestion-popup': 'tag-suggestion' }),
      };
      renderComposer();
      await cardResizeDelivered();
      await nextFrame();
      expect(atEnd.writes.length).not.toBe(0);

      for (const [place, target] of Object.entries({ 'the card': getInput(), ...composerOwned })) {
        const before = atEnd.writes.length;
        fire(target);
        await nextFrame();
        expect(
          atEnd.writes.length,
          `a ${eventName} in ${place} is the author driving the composer, which is what grows the card`,
        ).toBeGreaterThan(before);
      }

      const beforeThePage = atEnd.writes.length;
      fire(page[elsewhere]);
      await nextFrame();
      await nextFrame();
      expect(
        atEnd.writes.length,
        `a ${eventName} in ${elsewhere} is the reader working in the page, whose scroll ` +
          'the clamp would otherwise fight for the rest of its 300ms',
      ).toBe(beforeThePage);
    },
  );

  test('unmounting supersedes the in-flight clamp instead of stacking a second loop on it', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);

    const { unmount } = renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    expect(atEnd.writes.length).not.toBe(0);

    unmount();
    await nextFrame();

    const beforeSettleFrame = atEnd.writes.length;
    await nextFrame();
    expect(
      atEnd.writes.length - beforeSettleFrame,
      'the destructor runs a settle pass for the collapsing card, so it must first dispose the ' +
        'burst it is replacing. Without a shared disposal token both loops keep writing, so every ' +
        'unmount and every coalesced resize adds another window listener set and another writer ' +
        'to the same scrollport',
    ).toBe(1);

    clock = 301;
    await nextFrame();
    const afterDeadline = atEnd.writes.length;
    await nextFrame();
    expect(
      atEnd.writes.length,
      'the post-unmount settle pass is a burst like any other, so it has to stop writing at the ' +
        'same 300ms deadline rather than owning the scrollport for the life of the page',
    ).toBe(afterDeadline);
  });

  test('unmounting a dismissed composer releases the settle clamp instead of leaving it ownerless', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);
    const { rerender, unmount } = renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    rerender({ documentPath: 'notes.md', surface: 'wysiwyg', dismissed: true });
    await nextFrame();
    unmount();
    await nextFrame();
    const afterUnmount = atEnd.writes.length;
    await nextFrame();
    await nextFrame();
    expect(
      atEnd.writes.length,
      'the collapsed branch installs a clamp of its own, four window listeners, a per-frame ' +
        'writer and a 400ms backstop, so unmounting out of it has to release the token. Without ' +
        'a destructor the burst keeps pinning live document scrollports after the component is gone',
    ).toBe(afterUnmount);
  });

  test('the 400ms backstop tears the clamp down when the elapsed-time deadline never arms', async () => {
    holdTheBackstopTimer();
    const atEnd = plantScrollport(400);

    renderComposer();
    await cardResizeDelivered();
    await nextFrame();
    expect(atEnd.writes.length).not.toBe(0);

    act(() => {
      vi.advanceTimersByTime(400);
    });

    const afterBackstop = atEnd.writes.length;
    await nextFrame();
    await nextFrame();
    expect(
      atEnd.writes.length,
      'the elapsed-time deadline only arms once the clock advances, and a clock that never ' +
        'advances is exactly the case where a frozen tab, a paused debugger or a machine that ' +
        'stops painting leaves the burst alive. The 400ms timer is the wall-clock backstop that ' +
        'ends it anyway, so without it the four window listeners and the per-frame writer outlive ' +
        'the card resize they were installed for. This case holds the frame clock at 0 so the ' +
        'deadline arm cannot fire, and fakes only setTimeout and clearTimeout so that ' +
        'requestAnimationFrame keeps producing real frames',
    ).toBe(afterBackstop);
  });
});

describe('what the Ask AI @ picker is told to list first', () => {
  test('a doc view hands the picker the open doc and no chat attachments', () => {
    renderComposer('foo');

    const handed = screen
      .getByRole('textbox', { name: 'Ask AI' })
      .getAttribute('data-mention-recency');
    expect(JSON.parse(handed ?? 'null')).toEqual({ currentPath: 'foo', recentPaths: [] });
  });
});

expectPageListDoublesToConform('usePageList');
describe('BottomComposer (composer inset publication)', () => {
  test('publishes its height to the inset surfaces without restyling the document root', async () => {
    const { ASK_COMPOSER_HEIGHT_VAR, publishedAskComposerHeightPx } = await import(
      '@/editor/ask-composer-inset'
    );
    const scroller = document.createElement('div');
    scroller.className = 'editor-doc-scroll';
    document.body.append(scroller);
    try {
      const { rerender, unmount } = renderComposer();
      const published = publishedAskComposerHeightPx();
      expect(published).toBeGreaterThan(0);
      expect(
        document.documentElement.style.getPropertyValue(ASK_COMPOSER_HEIGHT_VAR),
        'an inline custom property on <html> changes the style of every element in the ' +
          'document, so each composer resize restyled the whole open document',
      ).toBe('');
      expect(getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR)).toBe(
        `${published}px`,
      );
      rerender({ documentPath: 'notes.md', surface: 'wysiwyg', dismissed: true });
      expect(publishedAskComposerHeightPx()).toBe(0);
      rerender({ documentPath: 'notes.md', surface: 'wysiwyg' });
      expect(publishedAskComposerHeightPx()).toBe(published);
      unmount();
      expect(publishedAskComposerHeightPx()).toBe(0);
      expect(
        getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR),
        'withdrawing the inset leaves the scrollport on the initial value the app stylesheet ' +
          'registers for the property, not on the height the composer published',
      ).toBe('0px');
    } finally {
      scroller.remove();
    }
  });
});
