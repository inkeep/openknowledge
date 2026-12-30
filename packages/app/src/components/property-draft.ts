import type { FrontmatterPlace } from '@inkeep/openknowledge-core/bridge';
import type { FrontmatterValue } from '@inkeep/openknowledge-core/frontmatter/schema';
import {
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent,
  use,
  useEffect,
  useEffectEvent,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { EditPlaceContext, useFrontmatterBinding } from '@/components/FrontmatterBindingContext';
import type { CommitHandler } from '@/components/PropertyWidgets';
import { isLeftForAnotherWindow } from '@/lib/left-for-another-window';
import { pasteRaisedFigures } from '@/lib/paste-raised-figures';
import { mergePropertyText } from './merge-property-text';

type TextField = HTMLInputElement | HTMLTextAreaElement;

interface PropertyDraft {
  readonly text: string;
  readonly start: string;
  readonly written?: number;
  readonly begunAt?: FrontmatterPlace;
  readonly isRefused?: true;
  readonly checkpoint?: string;
}

type DraftCommitHandler = (
  text: string,
  begunAt: FrontmatterPlace,
  draft: PropertyDraft,
  live: FrontmatterValue | undefined,
) => ReturnType<CommitHandler<string>> | { written: number | undefined } | 'added';

interface PropertyDraftOptions {
  readonly onSubmit?: (text: string) => void;
  readonly path?: FrontmatterPlace['path'];
  readonly asSaved?: (text: string) => string;
  readonly keepsOwnText?: boolean;
}

function valueAt(value: FrontmatterValue, path: FrontmatterPlace['path']) {
  for (const key of path) {
    if (typeof value !== 'object' || !Object.hasOwn(value, key)) return;
    value = Array.isArray(value) ? value[Number(key)] : value[key];
  }
  return value;
}

const LEAVING_SIGNALS = ['beforeunload', 'pagehide'] as const;

function onPageLeft(leave: () => void): () => void {
  const onHidden = () => {
    if (document.visibilityState === 'hidden') leave();
  };
  for (const signal of LEAVING_SIGNALS) window.addEventListener(signal, leave);
  document.addEventListener('visibilitychange', onHidden);
  return () => {
    for (const signal of LEAVING_SIGNALS) window.removeEventListener(signal, leave);
    document.removeEventListener('visibilitychange', onHidden);
  };
}

export function usePropertyDraft(
  saved: string,
  onCommit: DraftCommitHandler,
  { onSubmit, path, asSaved, keepsOwnText }: PropertyDraftOptions = {},
) {
  const place = use(EditPlaceContext);
  const binding = useFrontmatterBinding();
  const [draft, setDraft] = useState<PropertyDraft | null>(null);
  const [lastSaved, setLastSaved] = useState(saved);
  const text = draft?.text ?? saved;
  const start = draft?.start ?? saved;
  const base = onSubmit ? saved : (draft?.checkpoint ?? start);
  const isRefused = draft?.isRefused === true;
  const begunAt = draft?.begunAt ?? place;

  const isReplaced =
    !keepsOwnText && draft?.checkpoint === text && (asSaved?.(text) ?? text) !== saved;

  if (saved !== lastSaved) {
    setLastSaved(saved);
    if (isReplaced) setDraft(null);
  }

  function save(keepEditing = false) {
    if (!draft) return;
    if (text === base) {
      if (!keepEditing || draft.checkpoint === undefined || isReplaced) setDraft(null);
      return;
    }
    const live = path && binding ? valueAt(binding.current().map, path) : undefined;
    const current = typeof live === 'string' ? live : saved;
    const next =
      !keepsOwnText && path && current !== text
        ? (mergePropertyText(base, text, current) ?? text)
        : text;
    const outcome =
      keepsOwnText || next !== current
        ? onCommit(next, isRefused ? place : begunAt, draft, live)
        : undefined;
    if (outcome === 'refused') {
      setDraft({ ...draft, begunAt: keepEditing ? begunAt : undefined, isRefused: true });
    } else if (keepEditing && outcome !== 'added') {
      setDraft({ ...draft, checkpoint: text, ...outcome });
    } else setDraft(null);
    return outcome;
  }

  const isDrafting = draft !== null;
  const saveOnLeaving = useEffectEvent(() => {
    if (!isRefused) save(true);
  });
  useEffect(
    () => (isDrafting ? onPageLeft(() => flushSync(() => saveOnLeaving())) : undefined),
    [isDrafting],
  );

  const renew = () => {
    if (isRefused) setDraft({ ...draft, isRefused: undefined, begunAt: place });
  };

  return {
    isDrafting,
    isRefused,
    save,
    renew,
    dropRefused: () => setDraft((current) => (current?.isRefused ? null : current)),
    field: {
      value: text,
      onChange: (event: ChangeEvent<TextField>) =>
        setDraft({ ...draft, text: event.target.value, start, begunAt, isRefused: undefined }),
      onPaste: pasteRaisedFigures,
      onBlur: (event: FocusEvent<TextField>) => {
        if (!isRefused) save(isLeftForAnotherWindow(event));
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
