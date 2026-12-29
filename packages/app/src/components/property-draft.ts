import type { FrontmatterPlace } from '@inkeep/openknowledge-core/bridge';
import type { FrontmatterValue } from '@inkeep/openknowledge-core/frontmatter/schema';
import {
  type ChangeEvent,
  type KeyboardEvent,
  use,
  useEffect,
  useEffectEvent,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { EditPlaceContext, useFrontmatterBinding } from '@/components/FrontmatterBindingContext';
import type { CommitHandler } from '@/components/PropertyWidgets';
import { mergePropertyText } from './merge-property-text';

type TextField = HTMLInputElement | HTMLTextAreaElement;

interface PropertyDraft {
  readonly text: string;
  readonly base: string;
  readonly begunAt: FrontmatterPlace | 'refused';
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
  onCommit: CommitHandler<string>,
  onSubmit?: (text: string) => void,
  textPath?: FrontmatterPlace['path'],
) {
  const place = use(EditPlaceContext);
  const binding = useFrontmatterBinding();
  const [draft, setDraft] = useState<PropertyDraft | null>(null);
  const text = draft?.text ?? saved;
  const base = onSubmit ? saved : (draft?.base ?? saved);
  const isRefused = draft?.begunAt === 'refused';
  const begunAt = draft === null || draft.begunAt === 'refused' ? place : draft.begunAt;

  function commitDraft() {
    if (text === base) return;
    const current = (textPath && binding && textAt(binding.current().map, textPath)) ?? saved;
    const next =
      textPath && current !== text ? (mergePropertyText(base, text, current) ?? text) : text;
    if (next !== current) return onCommit(next, begunAt);
  }

  const save = () =>
    setDraft(commitDraft() === 'refused' ? { text, base, begunAt: 'refused' } : null);

  const isDrafting = draft !== null;
  const saveOnLeaving = useEffectEvent(() => {
    if (!isRefused && commitDraft() !== 'refused') setDraft(null);
  });
  useEffect(
    () => (isDrafting ? onPageLeft(() => flushSync(() => saveOnLeaving())) : undefined),
    [isDrafting],
  );

  const renew = () => {
    if (isRefused) setDraft({ text, base, begunAt });
  };

  return {
    isDrafting,
    isRefused,
    save,
    renew,
    dropRefused: () => setDraft((current) => (current?.begunAt === 'refused' ? null : current)),
    field: {
      value: text,
      onChange: (event: ChangeEvent<TextField>) =>
        setDraft({ text: event.target.value, base, begunAt }),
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
