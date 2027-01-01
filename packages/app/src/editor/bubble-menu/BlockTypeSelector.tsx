import { Toolbar } from '@base-ui/react/toolbar';
import { onlySelectedLines, selectedListKind } from '@inkeep/openknowledge-core/extensions/shared';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { EditorState } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { isNodeActive, useEditorState } from '@tiptap/react';
import {
  ChevronDown,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  List,
  ListOrdered,
  ListTodo,
  Pilcrow,
  Quote,
  SquareCode,
} from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';

interface BlockType {
  name: string;
  label: MessageDescriptor;
  icon: React.ComponentType<{ className?: string }>;
  isActive: (lines: EditorState, list: ReturnType<typeof selectedListKind>) => boolean;
  command: (editor: Editor) => void;
}

const blockTypes: BlockType[] = [
  {
    name: 'paragraph',
    label: msg`Text`,
    icon: Pilcrow,
    isActive: (lines, list) => isNodeActive(lines, 'paragraph') && !list,
    command: (editor) => editor.chain().focus().setParagraph().run(),
  },
  {
    name: 'heading1',
    label: msg`Heading 1`,
    icon: Heading1,
    isActive: (lines) => isNodeActive(lines, 'heading', { level: 1 }),
    command: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    name: 'heading2',
    label: msg`Heading 2`,
    icon: Heading2,
    isActive: (lines) => isNodeActive(lines, 'heading', { level: 2 }),
    command: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    name: 'heading3',
    label: msg`Heading 3`,
    icon: Heading3,
    isActive: (lines) => isNodeActive(lines, 'heading', { level: 3 }),
    command: (editor) => editor.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  {
    name: 'heading4',
    label: msg`Heading 4`,
    icon: Heading4,
    isActive: (lines) => isNodeActive(lines, 'heading', { level: 4 }),
    command: (editor) => editor.chain().focus().toggleHeading({ level: 4 }).run(),
  },
  {
    name: 'heading5',
    label: msg`Heading 5`,
    icon: Heading5,
    isActive: (lines) => isNodeActive(lines, 'heading', { level: 5 }),
    command: (editor) => editor.chain().focus().toggleHeading({ level: 5 }).run(),
  },
  {
    name: 'heading6',
    label: msg`Heading 6`,
    icon: Heading6,
    isActive: (lines) => isNodeActive(lines, 'heading', { level: 6 }),
    command: (editor) => editor.chain().focus().toggleHeading({ level: 6 }).run(),
  },
  {
    name: 'bulletList',
    label: msg`Bullet List`,
    icon: List,
    isActive: (_lines, list) => !!list && !list.ordered && !list.task,
    command: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    name: 'orderedList',
    label: msg`Ordered List`,
    icon: ListOrdered,
    isActive: (_lines, list) => !!list?.ordered,
    command: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    name: 'taskList',
    label: msg`Task List`,
    icon: ListTodo,
    isActive: (_lines, list) => !!list?.task,
    command: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
  {
    name: 'blockquote',
    label: msg`Quote`,
    icon: Quote,
    isActive: (lines) => isNodeActive(lines, 'blockquote'),
    command: (editor) => editor.chain().focus().toggleBlockquote().run(),
  },
  {
    name: 'codeBlock',
    label: msg`Code Block`,
    icon: SquareCode,
    isActive: (lines) => isNodeActive(lines, 'codeBlock'),
    command: (editor) => editor.chain().focus().toggleCodeBlock().run(),
  },
];

export function BlockTypeSelector({ editor }: { editor: Editor }) {
  const { t } = useLingui();
  const { current, activeStates } = useEditorState({
    editor,
    selector: (ctx) => {
      const { state } = ctx.editor;
      const lines = onlySelectedLines(state) ?? state;
      const list = selectedListKind(lines);
      const activeStates = Object.fromEntries(
        blockTypes.map((bt) => [bt.name, bt.isActive(lines, list)]),
      );
      const current = blockTypes.find((bt) => activeStates[bt.name]) ?? blockTypes[0];
      return { current, activeStates };
    },
  });
  const CurrentIcon = current.icon;

  return (
    <DropdownMenu>
      <Toolbar.Button
        render={
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                className="gap-1 px-2 text-sm font-medium text-accent-foreground/80"
              />
            }
          />
        }
      >
        <CurrentIcon className="size-3.5" />
        <span className="max-sm:pointer-coarse:sr-only">{t(current.label)}</span>
        <ChevronDown className="size-3 opacity-50" />
      </Toolbar.Button>
      <DropdownMenuContent
        align="start"
        sideOffset={8}
        className="w-44 max-h-(--available-height) overflow-y-auto subtle-scrollbar"
      >
        {blockTypes.map((bt) => {
          const Icon = bt.icon;
          const active = activeStates[bt.name];
          return (
            <DropdownMenuItem
              key={bt.name}
              className={active ? 'bg-accent text-accent-foreground' : ''}
              onClick={() => {
                bt.command(editor);
              }}
            >
              <Icon className="size-4" />
              <span>{t(bt.label)}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
