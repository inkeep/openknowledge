import type { FrontmatterPlace } from '@inkeep/openknowledge-core/bridge';
import { type ChangeEvent, type KeyboardEvent, use, useState } from 'react';
import { flushSync } from 'react-dom';
import { EditPlaceContext } from '@/components/FrontmatterBindingContext';
import type { CommitHandler } from '@/components/PropertyWidgets';

type TextField = HTMLInputElement | HTMLTextAreaElement;

interface PropertyDraft {
  readonly text: string;
  readonly begunAt: FrontmatterPlace | 'refused';
}

export function usePropertyDraft(
  saved: string,
  onCommit: CommitHandler<string>,
  onSubmit?: (text: string) => void,
) {
  const place = use(EditPlaceContext);
  const [draft, setDraft] = useState<PropertyDraft | null>(null);
  const text = draft?.text ?? saved;
  const isRefused = draft?.begunAt === 'refused';
  const begunAt = draft === null || draft.begunAt === 'refused' ? place : draft.begunAt;

  function save() {
    const refused = text !== saved && onCommit(text, begunAt) === 'refused';
    setDraft(refused ? { text, begunAt: 'refused' } : null);
  }

  const renew = () => {
    if (isRefused) setDraft({ text, begunAt });
  };

  return {
    isDrafting: draft !== null,
    isRefused,
    save,
    renew,
    dropRefused: () => setDraft((current) => (current?.begunAt === 'refused' ? null : current)),
    field: {
      value: text,
      onChange: (event: ChangeEvent<TextField>) => setDraft({ text: event.target.value, begunAt }),
      onBlur: () => {
        if (draft !== null && !isRefused) save();
      },
      onKeyDown: (event: KeyboardEvent<TextField>) => {
        const field = event.currentTarget;
        const hasModifier = event.shiftKey || event.metaKey || event.ctrlKey;
        if (event.key === 'Enter' && !(hasModifier && field instanceof HTMLTextAreaElement)) {
          event.preventDefault();
          if (onSubmit) {
            onSubmit(text);
            setDraft(null);
            return;
          }
          flushSync(renew);
          field.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          flushSync(() => setDraft(null));
          field.blur();
        }
      },
    },
  };
}
