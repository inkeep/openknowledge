import type { InstallState } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { type ReactNode, type Ref, useImperativeHandle, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { publishSelectionContext } from '@/editor/selection-context';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { __resetComposerDraftForTests, getComposerDraft } from './composer-draft-store';

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/components/handoff/OpenInAgentMenuItem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/OpenInAgentMenuItem')>();
  return {
    ...actual,
    TargetIcon: ({ id }: { id: string }) => <span data-testid={`target-icon-${id}`} />,
  };
});

const installedAll: Record<string, InstallState> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: installedAll, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});

type StartThread =
  typeof import('@/components/handoff/useHandoffDispatch').startAgentThreadForInput;
const sent: Array<Parameters<StartThread>[1]> = [];
const opens: Array<(outcome: { ok: true }) => void> = [];
const startAgentThreadForInput: StartThread = (_input, opts) => {
  sent.push(opts);
};

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: () => new Promise((opened) => opens.push(opened)) }),
    startAgentThreadForInput,
  };
});

type Handle = {
  focus: () => void;
  blur: () => void;
  clear: () => void;
  setText: (text: string) => void;
  getDoc: () => JSONContent;
  getContent: () => { instruction: string; mentions: string[] };
};

function docToInstruction(doc: JSONContent | undefined): string {
  if (!doc?.content) return '';
  return doc.content
    .map((block) =>
      (block.content ?? [])
        .map((node) =>
          node.type === 'composerMention' ? `@${node.attrs?.path ?? ''}` : (node.text ?? ''),
        )
        .join(''),
    )
    .join('\n')
    .trim();
}

function textToDoc(value: string): JSONContent {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: value ? [{ type: 'text', text: value }] : [] }],
  };
}

vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actual,
    ComposerMentionInput: ({
      ref,
      ariaLabel,
      onEmptyChange,
      onContentChange,
      onSubmit,
      initialDoc,
    }: {
      ref?: Ref<Handle>;
      ariaLabel: string;
      onEmptyChange: (isEmpty: boolean) => void;
      onContentChange?: (doc: JSONContent) => void;
      onSubmit: () => void;
      initialDoc?: JSONContent;
    }) => {
      const [doc, setDoc] = useState<JSONContent>(() => initialDoc ?? textToDoc(''));
      const localRef = useRef<HTMLTextAreaElement>(null);

      const emit = (next: JSONContent) => {
        setDoc(next);
        onEmptyChange(docToInstruction(next) === '');
        onContentChange?.(next);
      };

      useImperativeHandle(ref, () => ({
        focus: () => localRef.current?.focus(),
        blur: () => localRef.current?.blur(),
        clear: () => emit(textToDoc('')),
        setText: (text: string) => emit(textToDoc(text)),
        getDoc: () => doc,
        getContent: () => {
          const mentions: string[] = [];
          for (const block of doc.content ?? []) {
            for (const node of block.content ?? []) {
              if (node.type === 'composerMention' && node.attrs?.path) {
                mentions.push(String(node.attrs.path));
              }
            }
          }
          return { instruction: docToInstruction(doc), mentions };
        },
      }));

      const mentionNodes = (doc.content ?? []).flatMap((block) =>
        (block.content ?? []).filter((node) => node.type === 'composerMention'),
      );

      return (
        <div>
          <textarea
            ref={localRef}
            aria-label={ariaLabel}
            value={docToInstruction(doc)}
            onChange={(event) => emit(textToDoc(event.target.value))}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                onSubmit();
              }
            }}
          />
          {mentionNodes.map((node, i) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: stable list of seeded chips in a test double
              key={i}
              data-composer-mention={String(node.attrs?.path ?? '')}
            >
              @{String(node.attrs?.label ?? node.attrs?.path ?? '')}
            </span>
          ))}
          <button
            type="button"
            data-testid={`insert-mention-${ariaLabel}`}
            onClick={() => {
              const block = doc.content?.[0] ?? { type: 'paragraph', content: [] };
              const next: JSONContent = {
                type: 'doc',
                content: [
                  {
                    ...block,
                    content: [
                      ...(block.content ?? []),
                      { type: 'composerMention', attrs: { path: 'ideas/foo.md', label: 'Foo' } },
                    ],
                  },
                ],
              };
              emit(next);
            }}
          >
            insert mention
          </button>
        </div>
      );
    },
  };
});

const { BottomComposer } = await import('./BottomComposer');
const { CreatePromptComposer } = await import('./empty-state/CreatePromptComposer');
const { registerAgent } = await import('@/lib/acp/registered-agents');
const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
const { IN_APP_THREAD_ID, saveStickyAgent, terminalCliId } = await import(
  '@/lib/unified-agent-store'
);

beforeEach(() => {
  sent.length = 0;
  opens.length = 0;
  window.localStorage.clear();
  __resetComposerDraftForTests();
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' }, { makeDefault: true });
});

afterEach(() => {
  cleanup();
  __resetComposerDraftForTests();
});

function textareaNamed(name: string): HTMLTextAreaElement {
  const element = screen.getByRole('textbox', { name });
  if (!(element instanceof HTMLTextAreaElement)) throw new Error(`${name} is not a text area`);
  return element;
}

function bottomInput() {
  return textareaNamed('Ask AI');
}

function heroInput() {
  return textareaNamed('Ask an agent');
}

function renderBottom(documentPath = 'notes') {
  return renderWithI18n(<BottomComposer documentPath={documentPath} surface="wysiwyg" />);
}

function renderHero() {
  return renderWithI18n(<CreatePromptComposer scenario="new-project" />);
}

describe('shared draft across composer placements', () => {
  test('a draft typed in the bottom (docked) composer appears in the create (hero) composer', async () => {
    const docked = renderBottom();
    await userEvent.fill(bottomInput(), 'condense my AGENTS.md');

    docked.unmount();

    renderHero();
    await waitFor(() => expect(heroInput().value).toBe('condense my AGENTS.md'));
  });

  test('a draft typed in the create (hero) composer appears in the bottom (docked) composer', async () => {
    const hero = renderHero();
    await userEvent.fill(heroInput(), 'research flightless birds');

    hero.unmount();

    renderBottom();
    await waitFor(() => expect(bottomInput().value).toBe('research flightless birds'));
  });

  test('an @-mention chip inserted in the bottom composer survives as a chip node in the create composer', async () => {
    const docked = renderBottom();
    await userEvent.fill(bottomInput(), 'see ');
    await userEvent.click(screen.getByTestId('insert-mention-Ask AI'));

    docked.unmount();

    renderHero();

    await waitFor(() => {
      const chip = document.querySelector('span[data-composer-mention="ideas/foo.md"]');
      expect(chip).not.toBeNull();
    });
  });

  test('the chip also survives the reverse direction (hero → bottom)', async () => {
    const hero = renderHero();
    await userEvent.fill(heroInput(), 'reference ');
    await userEvent.click(screen.getByTestId('insert-mention-Ask an agent'));

    hero.unmount();

    renderBottom();
    await waitFor(() => {
      const chip = document.querySelector('span[data-composer-mention="ideas/foo.md"]');
      expect(chip).not.toBeNull();
    });
  });

  test('the draft survives a doc → empty → doc round trip (remount restores it)', async () => {
    const first = renderBottom();
    await userEvent.fill(bottomInput(), 'summarize my week');
    first.unmount();

    const empty = renderHero();
    await waitFor(() => expect(heroInput().value).toBe('summarize my week'));
    empty.unmount();

    renderBottom('other');
    await waitFor(() => expect(bottomInput().value).toBe('summarize my week'));
  });

  test('the draft persists across a reload (store re-hydrates the doc from storage)', async () => {
    const docked = renderBottom();
    await userEvent.fill(bottomInput(), 'draft a spec');
    docked.unmount();

    __resetComposerDraftForTests();

    renderBottom();
    await waitFor(() => expect(bottomInput().value).toBe('draft a spec'));
  });

  test('a prompt whose chat starts after its bottom composer closed leaves the composer opened since', async () => {
    const docked = renderBottom();
    await userEvent.fill(bottomInput(), 'draft a spec');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(sent).toHaveLength(1));
    docked.unmount();
    renderBottom('other');
    expect(bottomInput().value).toBe('draft a spec');

    act(() => sent[0]?.onSettled?.(true));

    await waitFor(() => expect(bottomInput().value).toBe(''));
  });

  describe('a prompt a terminal agent accepts after its box went away', () => {
    const answers: Array<(started: boolean) => void> = [];

    function withHeldTerminal(composer: ReactNode) {
      return (
        <TerminalLaunchProvider
          value={{
            installedClis: { claude: true },
            launchInTerminal: (_input, _cli, onSettled) => {
              if (onSettled !== undefined) answers.push(onSettled);
            },
          }}
        >
          {composer}
        </TerminalLaunchProvider>
      );
    }

    beforeEach(() => {
      answers.length = 0;
      saveStickyAgent(terminalCliId('claude'));
    });

    test('is not back in Ask AI when it was collapsed meanwhile and is reopened', async () => {
      const askAi = (dismissed: boolean) =>
        withHeldTerminal(
          <BottomComposer documentPath="notes" surface="wysiwyg" dismissed={dismissed} />,
        );
      const docked = renderWithI18n(askAi(false));
      await userEvent.fill(bottomInput(), 'draft a spec');
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(answers).toHaveLength(1));

      docked.rerender(askAi(true));
      expect(screen.queryByRole('textbox')).toBeNull();
      act(() => answers[0]?.(true));
      docked.rerender(askAi(false));

      expect(bottomInput().value).toBe('');
    });

    describe('with a quoted passage', () => {
      const askAi = (dismissed: boolean) =>
        withHeldTerminal(
          <BottomComposer documentPath="notes" surface="wysiwyg" dismissed={dismissed} />,
        );
      const quote = () => screen.queryByTestId('composer-selection-pill');
      const highlight = (markdown: string) =>
        publishSelectionContext('notes', 'wysiwyg', {
          surface: 'wysiwyg',
          documentPath: 'notes',
          markdown,
          charLen: markdown.length,
          lineCount: 1,
        });

      beforeEach(() => highlight('Harvest starts in May.'));

      afterEach(() => publishSelectionContext('notes', 'wysiwyg', null));

      test.each([
        {
          agent: 'a terminal agent',
          sticky: terminalCliId('claude'),
          accept: () => answers.shift()?.(true),
        },
        {
          agent: 'an in-app agent',
          sticky: IN_APP_THREAD_ID,
          accept: () => sent.shift()?.onSettled?.(true),
        },
        {
          agent: 'an outside app',
          sticky: 'cursor',
          accept: () => opens.shift()?.({ ok: true }),
        },
      ])(
        'leaves no quote behind in the collapsed box once $agent accepts it',
        async ({ sticky, accept }) => {
          saveStickyAgent(sticky);
          const docked = renderWithI18n(askAi(false));
          expect(quote()).not.toBeNull();
          await userEvent.fill(bottomInput(), 'when is this');
          await userEvent.keyboard('{Enter}');
          await waitFor(() => expect(answers.length + sent.length + opens.length).toBe(1));

          docked.rerender(askAi(true));
          await act(async () => accept());
          docked.rerender(askAi(false));

          expect(bottomInput().value).toBe('');
          expect(quote()).toBeNull();
        },
      );

      test.each([
        { box: 'open', collapsed: false },
        { box: 'collapsed', collapsed: true },
      ])('keeps a passage quoted after the send in the $box box', async ({ collapsed }) => {
        const docked = renderWithI18n(askAi(false));
        await userEvent.fill(bottomInput(), 'when is this');
        await userEvent.keyboard('{Enter}');
        await waitFor(() => expect(answers).toHaveLength(1));

        docked.rerender(askAi(collapsed));
        act(() => highlight('Pruning starts in June.'));
        act(() => answers[0]?.(true));
        docked.rerender(askAi(false));

        expect(bottomInput().value).toBe('');
        await userEvent.click(screen.getByRole('button', { name: 'Show selection preview' }));
        expect(screen.getByText('Pruning starts in June.')).toBeVisible();
      });

      test('keeps the quote with a question typed after the send', async () => {
        const docked = renderWithI18n(askAi(false));
        await userEvent.fill(bottomInput(), 'when is this');
        await userEvent.keyboard('{Enter}');
        await waitFor(() => expect(answers).toHaveLength(1));
        await userEvent.fill(bottomInput(), 'and where is this');

        docked.rerender(askAi(true));
        act(() => answers[0]?.(true));
        docked.rerender(askAi(false));

        expect(bottomInput().value).toBe('and where is this');
        expect(quote()).not.toBeNull();
      });
    });

    test('is not kept as a draft when its new tab was closed meanwhile', async () => {
      const hero = renderWithI18n(
        withHeldTerminal(<CreatePromptComposer scenario="new-project" />),
      );
      await userEvent.fill(heroInput(), 'draft a spec');
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(answers).toHaveLength(1));

      hero.unmount();
      expect(getComposerDraft().doc).not.toBeNull();
      act(() => answers[0]?.(true));

      expect(getComposerDraft().doc).toBeNull();
    });
  });
});

expectPageListDoublesToConform('usePageList');
