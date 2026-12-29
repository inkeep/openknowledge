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
  readonly base: string;
  readonly begunAt?: FrontmatterPlace;
  readonly isRefused?: true;
  readonly savedText?: string;
  readonly isSaveReplaced?: boolean;
}

type DraftCommitHandler = (
  text: string,
  begunAt: FrontmatterPlace,
) => ReturnType<CommitHandler<string>> | 'added';

interface PropertyDraftOptions {
  readonly onSubmit?: (text: string) => void;
  readonly textPath?: FrontmatterPlace['path'];
  readonly asSaved?: (text: string) => string;
}

function textAt(value: FrontmatterValue, path: FrontmatterPlace['path']) {
  for (const key of path) {
    if (typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return;
    value = value[key];
  }
  return typeof value === 'string' ? value : undefined;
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
  { onSubmit, textPath, asSaved }: PropertyDraftOptions = {},
) {
  const place = use(EditPlaceContext);
  const binding = useFrontmatterBinding();
  const [draft, setDraft] = useState<PropertyDraft | null>(null);
  const [lastSaved, setLastSaved] = useState(saved);
  const text = draft?.text ?? saved;
  const base = onSubmit ? saved : (draft?.base ?? saved);
  const isRefused = draft?.isRefused === true;
  const begunAt = draft?.begunAt ?? place;

  if (saved !== lastSaved) {
    setLastSaved(saved);
    const own = draft?.savedText;
    if (draft && own !== undefined) {
      const isSaveReplaced = (asSaved?.(own) ?? own) !== saved;
      setDraft(isSaveReplaced && text === own ? null : { ...draft, isSaveReplaced });
    }
  }

  function commitDraft(at = begunAt) {
    if (text === base) return;
    const current = (textPath && binding && textAt(binding.current().map, textPath)) ?? saved;
    const next =
      textPath && current !== text ? (mergePropertyText(base, text, current) ?? text) : text;
    if (next !== current) return onCommit(next, at);
  }

  const save = () => {
    const outcome = commitDraft(isRefused ? place : begunAt);
    setDraft(outcome === 'refused' ? { text, base, isRefused: true } : null);
  };

  const saveAndGoOn = () => {
    if (text === base) {
      if (draft?.savedText !== text || draft.isSaveReplaced) setDraft(null);
      return;
    }
    const outcome = commitDraft();
    if (outcome !== 'refused')
      setDraft(outcome === 'added' ? null : { text, base: text, begunAt, savedText: text });
    return outcome;
  };

  const isDrafting = draft !== null;
  const saveOnLeaving = useEffectEvent(() => {
    if (!isRefused) saveAndGoOn();
  });
  useEffect(
    () => (isDrafting ? onPageLeft(() => flushSync(() => saveOnLeaving())) : undefined),
    [isDrafting],
  );

  const renew = () => {
    if (isRefused) setDraft({ text, base, begunAt: place });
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
        setDraft({
          text: event.target.value,
          base,
          begunAt,
          savedText: draft?.savedText,
          isSaveReplaced: draft?.isSaveReplaced,
        }),
      onPaste: pasteRaisedFigures,
      onBlur: (event: FocusEvent<TextField>) => {
        if (draft === null || isRefused) return;
        if (!isLeftForAnotherWindow(event)) save();
        else if (saveAndGoOn() === 'refused') setDraft({ text, base, begunAt, isRefused: true });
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
