import { Trans, useLingui } from '@lingui/react/macro';
import { EmojiPicker, type EmojiPickerListComponents } from 'frimousse';

const EMOJI_LIST_COMPONENTS: EmojiPickerListComponents = {
  CategoryHeader: ({ category, ...props }) => (
    <div
      {...props}
      className="bg-popover px-3 pt-3 pb-1.5 font-medium text-muted-foreground text-xs"
    >
      {category.label}
    </div>
  ),
  Row: ({ children, ...props }) => (
    <div {...props} className="scroll-my-1.5 px-1.5">
      {children}
    </div>
  ),
  Emoji: ({ emoji, ...props }) => (
    // oxlint-disable-next-line ok/no-raw-html-interactive-element -- frimousse draws one for each emoji and marks the active one itself.
    <button
      type="button"
      {...props}
      className="flex size-8 items-center justify-center rounded-md text-lg data-[active]:bg-accent"
    >
      {emoji.emoji}
    </button>
  ),
};

export function FrimousseEmojiPicker({ onSelect }: { onSelect: (emoji: string) => void }) {
  const { t } = useLingui();
  return (
    <EmojiPicker.Root
      className="isolate flex h-[326px] w-[320px] flex-col bg-popover text-popover-foreground"
      onEmojiSelect={({ emoji }) => onSelect(emoji)}
    >
      <EmojiPicker.Search
        className="z-10 mx-2 mt-2 rounded-md border bg-background px-2.5 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        placeholder={t`Search emoji`}
        autoFocus
      />
      <EmojiPicker.Viewport className="subtle-scrollbar relative flex-1 overscroll-contain outline-none">
        <EmojiPicker.Loading className="absolute inset-0 flex items-center justify-center text-muted-foreground text-sm">
          <Trans>Loading</Trans>
        </EmojiPicker.Loading>
        <EmojiPicker.Empty className="absolute inset-0 flex items-center justify-center text-muted-foreground text-sm">
          <Trans>No emoji found.</Trans>
        </EmojiPicker.Empty>
        <EmojiPicker.List className="select-none pb-1.5" components={EMOJI_LIST_COMPONENTS} />
      </EmojiPicker.Viewport>
    </EmojiPicker.Root>
  );
}
