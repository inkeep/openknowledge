import { Toolbar } from '@base-ui/react/toolbar';
import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import {
  Bold,
  Code,
  Highlighter,
  Italic,
  RemoveFormatting,
  Strikethrough,
  Underline,
} from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import {
  formatShortcut,
  formatShortcutLabel,
  type KeyboardShortcutId,
} from '@/lib/keyboard-shortcuts';
import { type ClearableFormatMark, clearFormatting } from '../extensions/formatting-shortcuts';

const formatActions = [
  {
    name: 'bold',
    icon: Bold,
    command: (editor: Editor) => editor.chain().focus().toggleBold().run(),
    mark: 'strong',
    shortcutId: 'format-bold',
  },
  {
    name: 'italic',
    icon: Italic,
    command: (editor: Editor) => editor.chain().focus().toggleItalic().run(),
    mark: 'emphasis',
    shortcutId: 'format-italic',
  },
  {
    name: 'underline',
    icon: Underline,
    command: (editor: Editor) => editor.chain().focus().toggleUnderline().run(),
    mark: 'underline',
    shortcutId: 'format-underline',
  },
  {
    name: 'strikethrough',
    icon: Strikethrough,
    command: (editor: Editor) => editor.chain().focus().toggleStrike().run(),
    mark: 'strike',
    shortcutId: 'format-strike',
  },
  {
    name: 'code',
    icon: Code,
    command: (editor: Editor) => editor.chain().focus().toggleCode().run(),
    mark: 'code',
    shortcutId: 'format-inline-code',
  },
  {
    name: 'highlight',
    icon: Highlighter,
    command: (editor: Editor) => editor.chain().focus().toggleHighlight().run(),
    mark: 'highlight',
    shortcutId: 'format-highlight',
  },
] as const satisfies readonly {
  name: string;
  icon: typeof Bold;
  command: (editor: Editor) => boolean;
  mark: ClearableFormatMark;
  shortcutId: KeyboardShortcutId;
}[];

function ClearFormattingButton({ editor }: { editor: Editor }) {
  const { t } = useLingui();
  const label = t`Clear formatting`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toolbar.Button
            render={<Button variant="ghost" size="icon-xs" />}
            className="text-accent-foreground max-sm:pointer-coarse:hidden"
            aria-label={label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => clearFormatting(editor)}
          />
        }
      >
        <RemoveFormatting className="size-3.5" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        <span>{label}</span>
        <Kbd aria-label={formatShortcutLabel('format-clear')}>{formatShortcut('format-clear')}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}

export function InlineFormatButtons({ editor }: { editor: Editor }) {
  const activeStates = useEditorState({
    editor,
    selector: (ctx) =>
      Object.fromEntries(
        formatActions.map((action) => [action.name, ctx.editor.isActive(action.mark)]),
      ),
  });

  return (
    <div className="flex items-center gap-0.5">
      {formatActions.map((action) => {
        const Icon = action.icon;
        const active = activeStates[action.name];
        return (
          <Tooltip key={action.name}>
            <TooltipTrigger
              render={
                <Toolbar.Button
                  render={<Button variant="ghost" size="icon-xs" />}
                  aria-label={action.name}
                  aria-pressed={active}
                  className={active ? 'bg-accent text-primary' : 'text-accent-foreground'}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => action.command(editor)}
                />
              }
            >
              <Icon className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              <span className="capitalize">{action.name}</span>
              <Kbd aria-label={formatShortcutLabel(action.shortcutId)}>
                {formatShortcut(action.shortcutId)}
              </Kbd>
            </TooltipContent>
          </Tooltip>
        );
      })}
      <ClearFormattingButton editor={editor} />
    </div>
  );
}
