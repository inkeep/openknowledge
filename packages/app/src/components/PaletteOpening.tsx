import { useLingui } from '@lingui/react/macro';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import { createContext, type ReactNode, Suspense, use, useState } from 'react';
import { LazyOverlay, LoadingNote } from '@/components/LazySurface';
import { CommandDialog, CommandInput, CommandList } from '@/components/ui/command';
import { getFullPageCmViewAt } from '@/editor/full-page-cm-views';
import { captureFocusReturn, deepActiveElement } from '@/lib/focus-return';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';

export function beginPaletteOpening() {
  const restore = captureFocusReturn();
  return {
    restoreFocus() {
      if (!restore?.()) return;
      const target: TiptapEditorHTMLElement | null = deepActiveElement();
      (target?.editor?.view ?? getFullPageCmViewAt(target))?.focus();
    },
  };
}

type Opening = ReturnType<typeof beginPaletteOpening>;
interface InitialInput {
  query: string;
  composition: PromiseWithResolvers<void> | null;
}
const empty: InitialInput = { query: '', composition: null };
const OpeningInput = createContext<InitialInput | null>(null);

export function useOpeningQuery(): string | null {
  const input = use(OpeningInput);
  if (!input) return null;
  const { query, composition } = input;
  if (composition) use(composition.promise);
  return query;
}

export function PaletteOpening({
  opening,
  dismiss,
  children,
}: {
  opening: Opening | null;
  dismiss: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const [input, setInput] = useState(empty);
  if (!opening && input !== empty) setInput(empty);
  const label = t`Search files, folders, or commands`;
  function endComposition(query: string) {
    input.composition?.resolve();
    setInput({ query, composition: null });
  }
  const loading = opening && (
    <CommandDialog
      open
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
      title={t`Workspace Command Palette`}
      description={t`Search files, folders, and commands for the current workspace.`}
      className="sm:max-w-2xl"
      label={label}
      query={input.query}
      onQueryChange={(query) => setInput((prev) => ({ ...prev, query }))}
      resetHighlightKey=""
    >
      <CommandInput
        autoFocus
        placeholder={label}
        onCompositionStart={() =>
          setInput({ ...input, composition: Promise.withResolvers<void>() })
        }
        onCompositionEndCapture={({ currentTarget }) => endComposition(currentTarget.value)}
        onInput={({ nativeEvent, currentTarget }) => {
          const isComposing = nativeEvent instanceof InputEvent && nativeEvent.isComposing;
          if (input.composition && !isComposing) endComposition(currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (isImeCompositionKey(event)) return;
          if (matchesKeyboardShortcut(event.nativeEvent, 'command-palette')) {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
          }
        }}
      />
      <CommandList aria-busy="true" />
      <LoadingNote className="flex justify-center p-4 text-muted-foreground" />
    </CommandDialog>
  );
  return (
    <LazyOverlay open={opening !== null} onDismiss={dismiss}>
      <OpeningInput value={input}>
        <Suspense fallback={loading}>{children}</Suspense>
      </OpeningInput>
    </LazyOverlay>
  );
}
