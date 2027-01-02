import { useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import { ArrowUp } from 'lucide-react';
import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  createRef,
  type DragEvent,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Composer } from '@/components/Composer';
import { isExternalFileDrag } from '@/components/file-tree-adapter';
import { RotatingComposerPlaceholder } from '@/components/RotatingComposerPlaceholder';
import { Button } from '@/components/ui/base-button';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
import { NO_MENTION_PAGES, OPEN_BRAIN_PAGES } from '@/editor/composer-mention/composer-mention';
import { agentDisplayName } from '@/lib/acp/agent-display';
import type { PassageAttachment } from '@/lib/acp/passage-attachment';
import { usePlaceIsLive } from '@/lib/pinned-place';
import { cn } from '@/lib/utils';
import { CHAT_COLUMN_CLASS, CHAT_WIDTHS, useChatWidth } from './chat-width';
import { DocPathResolverContext } from './doc-path-links-context';
import { MentionRecencyContext } from './mention-recency-context';
import { ImagePreviewContext, PendingImageStrip } from './PendingImageStrip';

type DraftState = {
  readonly passages: readonly PassageAttachment[];
  readonly empty: boolean;
  readonly edited: boolean;
  readonly handedOver: boolean;
};

const samePassage = (a: PassageAttachment, b: PassageAttachment) =>
  a.data === b.data &&
  a.name === b.name &&
  a.note === b.note &&
  JSON.stringify(a.source) === JSON.stringify(b.source);

export function newChatDraft(doc?: JSONContent, passages: readonly PassageAttachment[] = []) {
  const listeners = new Set<() => void>();
  let state: DraftState = {
    passages,
    empty: !composerDocHasContent(doc),
    edited: doc !== undefined || passages.length > 0,
    handedOver: false,
  };
  const change = (next: Partial<DraftState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  return {
    input: createRef<ComposerMentionInputHandle>(),
    doc,
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit() {
      if (!state.edited) change({ edited: true });
    },
    setEmpty(empty: boolean) {
      if (state.empty !== empty) change({ empty });
    },
    add(passage: PassageAttachment) {
      if (state.passages.some((held) => samePassage(held, passage))) return;
      change({ passages: [...state.passages, passage], edited: true });
    },
    remove(index: number) {
      change({ passages: state.passages.filter((_, i) => i !== index) });
    },
    handOver(): DraftState | null {
      if (state.handedOver) return null;
      const given = state;
      change({ passages: [], handedOver: true });
      return given;
    },
  };
}

export type ChatDraft = ReturnType<typeof newChatDraft>;

type DropTarget = Pick<
  ComponentProps<'div'>,
  'onDragEnter' | 'onDragOver' | 'onDragLeave' | 'onDrop'
>;

type Layout = {
  dropTarget: DropTarget;
  provider: Omit<ComponentProps<typeof Composer.Provider>, 'children'>;
  before?: ReactNode;
  controls: { attachments: ReactNode; input: ReactNode; actions: ReactNode };
  paste: (files: readonly File[]) => void;
};

function ComposerLayout({
  provider,
  before,
  controls: { attachments, input, actions },
  paste,
}: Layout) {
  return (
    <Composer.Provider {...provider}>
      <div className="px-4 pt-2 pb-4" data-testid="agent-thread-composer-region">
        {before}
        <Composer.Frame
          onPasteFiles={paste}
          className="relative rounded-lg border border-input bg-transparent dark:bg-input/30"
        >
          {attachments}
          <div className="relative">{input}</div>
          <div className="flex items-center gap-0.5 px-1.5 pt-1 pb-1.5">{actions}</div>
        </Composer.Frame>
      </div>
    </Composer.Provider>
  );
}

type Controls = {
  layout: Layout;
  preview: React.ContextType<typeof ImagePreviewContext>;
  docs: React.ContextType<typeof DocPathResolverContext>;
  recency: React.ContextType<typeof MentionRecencyContext>;
};
const Connect = createContext<((controls: Controls | null) => void) | null>(null);
const ChatRoot = createContext<RefObject<HTMLDivElement | null> | null>(null);

export function useChatRoot() {
  const own = useRef<HTMLDivElement>(null);
  const shared = use(ChatRoot);
  return { rootRef: shared ?? own, rendersRoot: shared === null };
}

export function ThreadComposerLayout(layout: Layout) {
  const connect = use(Connect);
  const preview = use(ImagePreviewContext);
  const docs = use(DocPathResolverContext);
  const recency = use(MentionRecencyContext);
  useLayoutEffect(() => {
    if (!connect) return;
    connect({ layout, preview, docs, recency });
    return () => connect(null);
  }, [connect, layout, preview, docs, recency]);
  return connect ? null : <ComposerLayout {...layout} />;
}

export function ChatDraftView({
  draft,
  agent,
  children,
  problem,
  retry,
}: {
  draft: ChatDraft;
  agent: string;
  children: ReactNode;
  problem?: string;
  retry: () => void;
}) {
  const { t } = useLingui();
  const [controls, connect] = useState<Controls | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const { empty, passages } = useSyncExternalStore(draft.subscribe, draft.read);
  const width = useChatWidth();
  const live = usePlaceIsLive();
  const agentName = agentDisplayName(agent);
  const label = t`Message ${agentName}`;
  const attachAgain = t`Your text was kept. Attach the files again.`;
  const refuseFiles = () => draft.input.current?.refuseDrop(attachAgain);
  const refuseDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    if (event.type === 'drop') refuseFiles();
  };
  const focus = () => draft.input.current?.focus('now');
  const waiting: Layout = {
    provider: {
      state: { empty, commands: null, pages: live ? OPEN_BRAIN_PAGES : NO_MENTION_PAGES },
      actions: { attachFiles: null },
      meta: { inputRef: draft.input },
    },
    paste: refuseFiles,
    dropTarget: { onDragOver: refuseDrop, onDrop: refuseDrop },
    before: problem !== undefined && (
      <div className="flex items-center gap-2 chat-composer-notice">
        <span role="alert">{problem}</span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            focus();
            retry();
          }}
        >{t`Try again`}</Button>
      </div>
    ),
    controls: {
      attachments: passages.length > 0 && (
        <PendingImageStrip
          testIdPrefix="agent-thread"
          images={passages}
          uploads={[]}
          onRemove={(index) => {
            draft.remove(index);
            focus();
          }}
        />
      ),
      input: (
        <>
          <Composer.Input
            ariaLabel={label}
            initialDoc={draft.doc}
            onEmptyChange={draft.setEmpty}
            onContentChange={() => draft.edit()}
            onSubmit={() => {}}
            onEscape={() => {}}
            attachmentDrop={{ kind: 'refuse', reason: attachAgain }}
            className="max-h-40 overflow-y-auto px-2.5 pt-1 text-base md:text-sm"
            testId="agent-thread-composer"
          />
          {empty && (
            <RotatingComposerPlaceholder
              phrases={[label]}
              rotating={false}
              className="px-2.5 pt-2"
              testId="agent-thread-composer-placeholder"
            />
          )}
        </>
      ),
      actions: (
        <Button
          type="button"
          size="icon-sm"
          className="ms-auto rounded-lg"
          disabled
          aria-label={t`Send`}
          data-testid="agent-thread-send"
        >
          <ArrowUp className="size-4" aria-hidden="true" />
        </Button>
      ),
    },
  };
  const shown = controls?.layout ?? waiting;
  return (
    <div
      ref={root}
      className="relative flex min-h-0 flex-1 flex-col text-(--ok-agent-thread-text)"
      style={{ '--ok-chat-column': CHAT_WIDTHS[width].maxWidth } as CSSProperties}
      data-agent-thread-root=""
      {...shown.dropTarget}
    >
      <ChatRoot value={root}>
        <Connect value={connect}>{children}</Connect>
      </ChatRoot>
      <div
        className={cn(CHAT_COLUMN_CLASS, 'flex min-h-0 flex-col')}
        onCompositionStartCapture={() => draft.edit()}
      >
        <MentionRecencyContext value={controls?.recency ?? null}>
          <ImagePreviewContext value={controls?.preview ?? null}>
            <DocPathResolverContext value={controls?.docs ?? null}>
              <ComposerLayout {...shown} />
            </DocPathResolverContext>
          </ImagePreviewContext>
        </MentionRecencyContext>
      </div>
    </div>
  );
}
