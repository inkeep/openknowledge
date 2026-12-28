import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { ReactRenderer } from '@tiptap/react';
import { UserRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopupSearch,
} from '@/components/ui/combobox';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { editorCollisionBoundary } from '../utils/editor-visible-region';
import {
  getCachedMentionPeople,
  loadMentionPeople,
  matchingMentionPeople,
} from './mention-discovery';

const SHOWN_PEOPLE = 50;

export interface MentionCorrection {
  readonly close: () => void;
}

let current: MentionCorrection | null = null;

registerBrainScopeReset(() => current?.close());

interface ViewportPoint {
  readonly x: number;
  readonly y: number;
}

// precedent #floating-ui-positioning
function placementAtClickedLine(editor: Editor, mention: HTMLElement, { x, y }: ViewportPoint) {
  const { measure, collisionBoundary } = editorCollisionBoundary(editor, () => mention);
  const clicked = Array.from(mention.getClientRects()).findIndex(
    (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
  );
  return {
    anchor: {
      contextElement: mention,
      getBoundingClientRect: () => {
        measure();
        const lines = mention.getClientRects();
        const line = Math.min(Math.max(clicked, 0), lines.length - 1);
        return lines.item(line) ?? mention.getBoundingClientRect();
      },
    },
    collisionBoundary,
  };
}

function MentionCorrectionPicker({
  placement,
  onChoose,
  onClose,
}: {
  placement: ReturnType<typeof placementAtClickedLine>;
  onChoose: (userId: string) => void;
  onClose: (options: { refocus: boolean }) => void;
}) {
  const { t } = useLingui();
  const [people, setPeople] = useState<readonly CommentMentionCandidate[]>(getCachedMentionPeople);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [query, setQuery] = useState('');
  useEffect(() => {
    let shown = true;
    loadMentionPeople().then(
      (loaded) => {
        if (!shown) return;
        setPeople(loaded);
        setState('ready');
      },
      () => {
        if (shown) setState('error');
      },
    );
    return () => {
      shown = false;
    };
  }, []);
  const nothingToShow = {
    loading: t`Loading...`,
    error: t`Unable to load people`,
    ready: t`No matches`,
  };

  return (
    <Combobox
      open
      onOpenChange={(open, { reason }) => {
        const enterWithNobodyMarked = reason === 'none';
        if (!open && !enterWithNobodyMarked) onClose({ refocus: reason === 'escape-key' });
      }}
      items={people}
      itemToStringLabel={(person: CommentMentionCandidate) => person.displayName}
      filteredItems={matchingMentionPeople(people, query.trim()).slice(0, SHOWN_PEOPLE)}
      inputValue={query}
      onInputValueChange={setQuery}
      autoHighlight
      onValueChange={(person: CommentMentionCandidate | null) => {
        if (person !== null) onChoose(person.userId);
      }}
    >
      <ComboboxContent
        {...placement}
        collisionPadding={0}
        sticky
        sideOffset={4}
        positionerClassName="z-70"
        className="w-80"
        aria-label={t`Choose who this mention is for`}
        finalFocus={false}
      >
        <p className="px-2.5 pt-2 pb-1 text-xs text-muted-foreground">
          {t`We don't know who this mention is for. Choose a person to fix it.`}
        </p>
        <ComboboxPopupSearch
          aria-label={t`Search people`}
          placeholder={t`Search people`}
          onKeyDown={(event) => {
            if (event.key !== 'Tab') return;
            event.preventDefault();
            onClose({ refocus: true });
          }}
        />
        <ComboboxEmpty>{nothingToShow[state]}</ComboboxEmpty>
        <ComboboxList aria-label={t`People`}>
          {(person: CommentMentionCandidate) => (
            <ComboboxItem key={person.userId} value={person}>
              <UserRound aria-hidden="true" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{person.displayName}</span>
                {hasDistinctPersonDetail(person.displayName, person.email) ? (
                  <span className="truncate text-xs text-muted-foreground">{person.email}</span>
                ) : null}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

export function openMentionCorrection({
  editor,
  mention,
  openedAt,
  position,
}: {
  editor: Editor;
  mention: HTMLElement;
  openedAt: ViewportPoint;
  position: () => number | undefined;
}): MentionCorrection {
  current?.close();
  const close = ({ refocus }: { refocus: boolean }) => {
    if (current !== correction) return;
    current = null;
    picker.destroy();
    if (refocus && !editor.isDestroyed) editor.commands.focus();
  };
  const choose = (userId: string) => {
    const at = position();
    const node = at === undefined ? null : editor.state.doc.nodeAt(at);
    close({ refocus: false });
    if (at === undefined || node?.type.name !== 'userMention' || editor.isDestroyed) return;
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.setNodeMarkup(at, undefined, { ...node.attrs, userId });
        return true;
      })
      .run();
  };
  const picker = new ReactRenderer(MentionCorrectionPicker, {
    editor,
    props: {
      placement: placementAtClickedLine(editor, mention, openedAt),
      onChoose: choose,
      onClose: close,
    },
  });
  const correction: MentionCorrection = { close: () => close({ refocus: false }) };
  current = correction;
  return correction;
}
