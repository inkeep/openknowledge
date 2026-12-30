import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { hasPromptExpansionTrigger } from '@inkeep/openknowledge-core/handoff';
import type { JSONContent } from '@tiptap/core';

export function composerDocHasContent(doc: JSONContent | null | undefined): boolean {
  const blocks = doc?.content;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => Array.isArray(block.content) && block.content.length > 0);
}

export type ComposerAttachmentPart = Extract<AttachmentPart, { kind: 'project-file' | 'folder' }>;

export function readComposerDoc(
  doc: JSONContent | null,
  options: {
    readonly formatMention?: (mention: ComposerAttachmentPart) => string | undefined;
  } = {},
): {
  instruction: string;
  mentions: string[];
  attachments: ComposerAttachmentPart[];
} {
  const mentions: string[] = [];
  const attachments: ComposerAttachmentPart[] = [];
  const seen = new Map<string, ComposerAttachmentPart>();
  const lines: string[] = [];

  for (const block of doc?.content ?? []) {
    let line = '';
    for (const inline of block.content ?? []) {
      if (inline.type === 'composerMention') {
        const path = String(inline.attrs?.path ?? '');
        if (path !== '') {
          const existing = seen.get(path);
          let part: ComposerAttachmentPart;
          if (existing === undefined) {
            const label = String(inline.attrs?.label ?? '');
            const kind =
              inline.attrs?.mentionKind === 'folder'
                ? ('folder' as const)
                : ('project-file' as const);
            part = { kind, path, name: label !== '' ? label : path };
            seen.set(path, part);
            mentions.push(path);
            attachments.push(part);
          } else {
            part = existing;
          }
          line += options.formatMention?.(part) ?? `@${path}`;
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

export function readComposerPromptDoc(doc: JSONContent | null): {
  readonly instruction: string;
  readonly mentions: string[];
  readonly attachments: ComposerAttachmentPart[];
  readonly displayInstruction: string;
  readonly titleHint?: string;
} {
  const display = readComposerDoc(doc);
  const refIndices = new Map<string, number>();
  const promptDoc = readComposerDoc(doc, {
    formatMention: (mention) => {
      if (!hasPromptExpansionTrigger(mention.path)) return undefined;
      let index = refIndices.get(mention.path);
      if (index === undefined) {
        index = refIndices.size + 1;
        refIndices.set(mention.path, index);
      }
      return mention.kind === 'folder' ? `[attached folder ${index}]` : `[attached file ${index}]`;
    },
  });
  const attachments = promptDoc.attachments.map((part) => {
    const refIndex = refIndices.get(part.path);
    return refIndex === undefined ? part : { ...part, refIndex };
  });
  return {
    instruction: promptDoc.instruction,
    mentions: promptDoc.mentions,
    attachments,
    displayInstruction: display.instruction,
    ...(display.instruction !== promptDoc.instruction ? { titleHint: display.instruction } : {}),
  };
}

function lineContentWithTriggerMentions(
  line: string,
  triggerAttachments: readonly ComposerAttachmentPart[],
): JSONContent[] {
  if (line === '') return [];
  if (triggerAttachments.length === 0) return [{ type: 'text', text: line }];
  const nodes: JSONContent[] = [];
  let cursor = 0;
  let textStart = 0;
  while (cursor < line.length) {
    if (line[cursor] === '@') {
      const matched = triggerAttachments.find((part) => line.startsWith(`@${part.path}`, cursor));
      if (matched !== undefined) {
        if (cursor > textStart) {
          nodes.push({ type: 'text', text: line.slice(textStart, cursor) });
        }
        nodes.push({
          type: 'composerMention',
          attrs: {
            path: matched.path,
            label: matched.name || matched.path,
            mentionKind: matched.kind === 'folder' ? 'folder' : 'file',
          },
        });
        cursor += 1 + matched.path.length;
        textStart = cursor;
        continue;
      }
    }
    cursor += 1;
  }
  if (textStart < line.length) {
    nodes.push({ type: 'text', text: line.slice(textStart) });
  }
  return nodes;
}

export function composerDocOf(
  text: string,
  attachments?: readonly AttachmentPart[],
): JSONContent & { readonly content: JSONContent[] } {
  const triggerAttachments = (attachments ?? [])
    .filter(
      (part): part is ComposerAttachmentPart =>
        (part.kind === 'project-file' || part.kind === 'folder') &&
        part.path !== '' &&
        hasPromptExpansionTrigger(part.path),
    )
    .toSorted((a, b) => b.path.length - a.path.length);
  return {
    type: 'doc',
    content: text.split('\n').map((line) => ({
      type: 'paragraph',
      content: lineContentWithTriggerMentions(line, triggerAttachments),
    })),
  };
}
