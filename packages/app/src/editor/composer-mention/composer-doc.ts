import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { JSONContent } from '@tiptap/core';

export function composerDocHasContent(doc: JSONContent | null | undefined): boolean {
  const blocks = doc?.content;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => Array.isArray(block.content) && block.content.length > 0);
}

export type ComposerAttachmentPart = Extract<AttachmentPart, { kind: 'project-file' | 'folder' }>;

export function readComposerDoc(doc: JSONContent | null): {
  instruction: string;
  mentions: string[];
  attachments: ComposerAttachmentPart[];
} {
  const mentions: string[] = [];
  const attachments: ComposerAttachmentPart[] = [];
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const block of doc?.content ?? []) {
    let line = '';
    for (const inline of block.content ?? []) {
      if (inline.type === 'composerMention') {
        const path = String(inline.attrs?.path ?? '');
        if (path !== '') {
          line += `@${path}`;
          if (!seen.has(path)) {
            seen.add(path);
            mentions.push(path);
            const label = String(inline.attrs?.label ?? '');
            const kind =
              inline.attrs?.mentionKind === 'folder'
                ? ('folder' as const)
                : ('project-file' as const);
            attachments.push({ kind, path, name: label !== '' ? label : path });
          }
        }
      } else if (inline.type === 'composerCommand') {
        line += `/${String(inline.attrs?.name ?? '')}`;
      } else if (inline.type === 'hardBreak') {
        line += '\n';
      } else {
        line += inline.text ?? '';
      }
    }
    lines.push(line);
  }

  return { instruction: lines.join('\n').trim(), mentions, attachments };
}

export function composerDocOf(text: string): JSONContent & { readonly content: JSONContent[] } {
  return {
    type: 'doc',
    content: text.split('\n').map((line) => ({
      type: 'paragraph',
      content: line === '' ? [] : [{ type: 'text', text: line }],
    })),
  };
}
