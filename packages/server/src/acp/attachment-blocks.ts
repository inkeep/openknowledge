import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContentBlock, PromptCapabilities } from '@agentclientprotocol/sdk';
import {
  type AttachmentDropReason,
  type AttachmentPart,
  isTextishMime,
  passageNoteText,
  THREAD_DOCUMENT_PATH,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { passageNoteForAgent } from '@inkeep/openknowledge-core/comments-api';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { nameForAgent, quotedContext, rewriteForAgent } from '@inkeep/openknowledge-core/handoff';
import { fileRouteOfName, isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import { assetContentTypeForPath } from '../services/asset-classification.ts';

function mimeTypeOf(path: string): string | null {
  const type = assetContentTypeForPath(path);
  if (!isDocumentName(path)) return type;
  return isTextishMime(type) ? type : null;
}

export function hasOpenPage(attachments: readonly AttachmentPart[] | undefined): boolean {
  const open = attachments?.find((part) => part.kind === 'project-file' && part.open === true);
  return open?.path !== undefined && isDocumentName(open.path);
}

function fileUri(absPath: string): string {
  return pathToFileURL(absPath).href.replaceAll('$', '%24').replaceAll('@', '%40');
}

const EMBED_MAX_BYTES = 512 * 1024;

const TEXT_IS_ATTACHED =
  '. Its text as the person sees it now is attached, so you can answer from it without reading it. People can change it during this chat: read it again when a later step depends on its current text, and before you replace it.';

const END_OF_ATTACHMENTS: ContentBlock = {
  type: 'resource',
  resource: { uri: 'openknowledge:///', text: 'End of the attached page.', mimeType: 'text/plain' },
};

const MAY_HAVE_CHANGED =
  '. Read it before you answer from it or edit it, even if you read it earlier: it may have changed.';

export type AttachmentPathResolver = (
  requestedPath: string,
) => Promise<{ abs: string; rel: string; documentPath: DocumentPath | null }>;

export type OpenPageNote =
  | { readonly kind: 'text'; readonly path: string; readonly text: string }
  | { readonly kind: 'may-have-changed' };

interface ConversionDepsCommon {
  readonly contentDir?: string;
  readonly sessionCwd?: string;
  readonly openPage?: OpenPageNote;
  readonly readFile?: typeof readFile;
  readonly stat?: typeof stat;
}

export type ConversionDeps = ConversionDepsCommon &
  (
    | {
        readonly attachmentSources: 'project';
        readonly readDocText?: (path: DocumentPath) => Promise<string | null>;
      }
    | {
        readonly attachmentSources: 'embedded';
        readonly readDocText?: never;
      }
  );

function linkName(name: string): string {
  return rewriteForAgent(name).text;
}

function passageProvenance(part: AttachmentPart & { readonly kind: 'blob' }): string | null {
  if (part.source === undefined) return null;
  const { [THREAD_DOCUMENT_PATH]: documentPath, selection } = part.source;
  const selectionLabel =
    selection.kind === 'lines'
      ? `lines ${selection.startLine}-${selection.endLine}`
      : selection.kind === 'inline'
        ? 'inline selection'
        : 'anchored selection';
  return `Source document: ${documentPath} (${selectionLabel})`;
}

function promptPath(part: AttachmentPart, path: string, { sessionCwd }: ConversionDeps): string {
  return 'sourceRoot' in part &&
    part.sourceRoot !== undefined &&
    sessionCwd !== undefined &&
    part.sourceRoot !== sessionCwd
    ? resolvePath(part.sourceRoot, path)
    : path;
}

type AttachmentRefusal =
  | { readonly reason: 'path-refused'; readonly refusedPath?: string }
  | {
      readonly reason: Exclude<AttachmentDropReason, 'path-refused' | 'image-path-only'>;
      readonly refusedPath?: never;
    };

type DroppedAttachment = { readonly part: AttachmentPart } & AttachmentRefusal;
type AttachmentConversion =
  | { readonly block: ContentBlock; readonly refusedPath?: never }
  | ({ readonly dropped: true } & AttachmentRefusal);

export function relativeChildPath(root: string, absolutePath: string): string | null {
  const rel = relative(root, absolutePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : null;
}

function pathMarker(part: AttachmentPart, path: string, deps: ConversionDeps): string {
  const target = promptPath(part, path, deps);
  return target === path ? path : `Attached file: ${target}`;
}

export async function partToBlock(
  part: AttachmentPart,
  capabilities: PromptCapabilities | null | undefined,
  resolve: AttachmentPathResolver,
  deps: ConversionDeps,
): Promise<AttachmentConversion> {
  if (
    'sourceRoot' in part &&
    part.sourceRoot !== undefined &&
    part.sourceRoot !== deps.contentDir
  ) {
    if (part.path !== undefined && !isAbsolute(part.path) && isAbsolute(part.sourceRoot)) {
      const refusedPath = resolvePath(part.sourceRoot, part.path);
      if (relativeChildPath(part.sourceRoot, refusedPath) !== null)
        return { dropped: true, reason: 'path-refused', refusedPath };
    }
    return { dropped: true, reason: 'path-refused' };
  }

  const readFileImpl = deps.readFile ?? readFile;
  const statImpl = deps.stat ?? stat;

  if (part.kind === 'path') {
    return { block: { type: 'text', text: pathMarker(part, part.path, deps) } };
  }

  if (part.kind === 'image') {
    if (capabilities?.image !== true) {
      return part.path === undefined
        ? { dropped: true, reason: 'images-not-supported' }
        : { block: { type: 'text', text: pathMarker(part, part.path, deps) } };
    }
    return {
      block: { type: 'image', data: part.data, mimeType: part.mimeType },
    };
  }

  if (part.kind === 'blob') {
    if (!part.textPayload) {
      return {
        dropped: true,
        reason: 'binary-not-supported',
      };
    }
    if (capabilities?.embeddedContext !== true) {
      const attachment = `--- Attachment: ${part.name} ---\n${part.data}\n--- End attachment ---`;
      return {
        block: {
          type: 'text',
          text: `\n\n${quotedContext(attachment, 'attachment')}`,
        },
      };
    }
    let uri = `attachment:///${encodeURIComponent(part.name || 'attachment')}`;
    if (part.source !== undefined && deps.attachmentSources === 'project') {
      try {
        uri = fileUri((await resolve(part.source[THREAD_DOCUMENT_PATH])).abs);
      } catch {
        return { dropped: true, reason: 'path-refused' };
      }
    }
    return {
      block: {
        type: 'resource',
        resource: {
          uri,
          text: quotedContext(part.data, 'attachment'),
          ...(part.mimeType !== '' ? { mimeType: part.mimeType } : {}),
        },
      },
    };
  }

  if (part.kind === 'project-file') {
    let target: { abs: string; rel: string };
    try {
      target = await resolve(part.path);
    } catch {
      return { dropped: true, reason: 'path-refused' };
    }
    const mimeType = mimeTypeOf(target.rel);
    return {
      block: {
        type: 'resource_link',
        uri:
          deps.attachmentSources === 'embedded'
            ? `openknowledge:///${target.rel.split('/').map(encodeURIComponent).join('/')}`
            : fileUri(target.abs),
        name: linkName(target.rel),
        ...(mimeType !== null ? { mimeType } : {}),
      },
    };
  }

  if (part.kind === 'folder') {
    let abs: string;
    try {
      ({ abs } = await resolve(part.path));
    } catch {
      return { dropped: true, reason: 'path-refused' };
    }
    return {
      block: {
        type: 'resource_link',
        uri: fileUri(abs),
        name: linkName(part.name || basename(part.path) || part.path),
        mimeType: 'inode/directory',
      },
    };
  }

  let abs: string;
  let documentPath: DocumentPath | null;
  try {
    ({ abs, documentPath } = await resolve(part.path));
  } catch {
    return { dropped: true, reason: 'path-refused' };
  }

  if (documentPath !== null && deps.readDocText !== undefined) {
    return docPartToBlock(part, documentPath, abs, capabilities, deps.readDocText);
  }

  let sizeBytes: number | null = null;
  try {
    const info = await statImpl(abs);
    sizeBytes = info.size;
  } catch {
    return { dropped: true, reason: 'file-unavailable' };
  }

  const mimeType = mimeTypeOf(part.path);
  const name = linkName(part.name || basename(part.path) || part.path);
  const uri = fileUri(abs);

  const canEmbedText =
    capabilities?.embeddedContext === true &&
    sizeBytes <= EMBED_MAX_BYTES &&
    isDocumentName(part.path);
  if (!canEmbedText) {
    return {
      block: {
        type: 'resource_link',
        uri,
        name,
        ...(mimeType !== null ? { mimeType } : {}),
        ...(sizeBytes !== null ? { size: sizeBytes } : {}),
      },
    };
  }
  let text: string;
  try {
    text = await readFileImpl(abs, 'utf8');
  } catch {
    return { dropped: true, reason: 'file-read-failed' };
  }
  return {
    block: {
      type: 'resource',
      resource: {
        uri,
        text: quotedContext(text, 'attachment'),
        ...(mimeType !== null ? { mimeType } : {}),
      },
    },
  };
}

async function docPartToBlock(
  part: AttachmentPart & { readonly kind: 'file' },
  documentPath: DocumentPath,
  abs: string,
  capabilities: PromptCapabilities | null | undefined,
  readDocText: (path: DocumentPath) => Promise<string | null>,
): Promise<AttachmentConversion> {
  let text: string | null;
  try {
    text = await readDocText(documentPath);
  } catch {
    return { dropped: true, reason: 'file-read-failed' };
  }
  if (text === null) {
    return { dropped: true, reason: 'file-unavailable' };
  }
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  const mimeType = mimeTypeOf(part.path);
  const name = linkName(part.name || basename(part.path) || part.path);
  const uri = fileUri(abs);
  if (capabilities?.embeddedContext !== true || sizeBytes > EMBED_MAX_BYTES) {
    return {
      block: {
        type: 'resource_link',
        uri,
        name,
        ...(mimeType !== null ? { mimeType } : {}),
        size: sizeBytes,
      },
    };
  }
  return {
    block: {
      type: 'resource',
      resource: {
        uri,
        text: quotedContext(text, 'attachment'),
        ...(mimeType !== null ? { mimeType } : {}),
      },
    },
  };
}

export async function buildPromptBlocks(
  text: string,
  attachments: readonly AttachmentPart[] | undefined,
  capabilities: PromptCapabilities | null | undefined,
  resolve: AttachmentPathResolver,
  deps: ConversionDeps,
): Promise<{
  readonly blocks: readonly ContentBlock[];
  readonly dropped: readonly DroppedAttachment[];
}> {
  const markers = new Set<string>();
  let openMarker: string | null = null;
  let pageQuoted = false;
  const contentBlocks: ContentBlock[] = [];
  const dropped: DroppedAttachment[] = [];
  const pageText =
    deps.openPage?.kind === 'text' &&
    capabilities?.embeddedContext === true &&
    !text.startsWith('/')
      ? deps.openPage
      : undefined;
  const parts: AttachmentPart[] = [...(attachments ?? [])];
  const named = parts.some((part) => part.kind === 'project-file' && part.open === true);
  const unnamedPage: AttachmentPart | undefined =
    pageText === undefined || named
      ? undefined
      : { kind: 'project-file', path: pageText.path, name: pageText.path, open: true };
  if (unnamedPage !== undefined) parts.unshift(unnamedPage);
  for (const part of parts) {
    const outcome = await partToBlock(part, capabilities, resolve, deps);
    if (!('block' in outcome)) {
      const { dropped: _, ...refusal } = outcome;
      if (part !== unnamedPage) dropped.push({ part, ...refusal });
      continue;
    }
    if (part.kind === 'project-file' && part.open === true) {
      const page = fileRouteOfName(part.path) === 'page';
      const label = page ? 'Open page' : 'Open file';
      const link = nameForAgent(`${label}: [${part.name || part.path}](${part.path})`);
      if (part.path === pageText?.path && outcome.block.type === 'resource_link') {
        const { uri, mimeType } = outcome.block;
        openMarker = `${link}${TEXT_IS_ATTACHED}`;
        pageQuoted = true;
        contentBlocks.push({
          type: 'resource',
          resource: {
            uri,
            text: quotedContext(pageText.text, 'attachment'),
            ...(mimeType == null ? {} : { mimeType }),
          },
        });
        continue;
      }
      openMarker = `${link}${deps.openPage?.kind === 'may-have-changed' ? MAY_HAVE_CHANGED : ''}`;
    } else if (part.kind === 'file' || part.kind === 'folder' || part.kind === 'project-file') {
      const link = `[${part.name || part.path}](${promptPath(part, part.path, deps)})`;
      markers.add(nameForAgent(link));
    } else if (part.path !== undefined) {
      const marker = pathMarker(part, part.path, deps);
      markers.add(isAbsolute(part.path) ? marker : nameForAgent(marker));
    }
    if (part.kind !== 'path' && !(part.kind === 'image' && outcome.block.type === 'text')) {
      contentBlocks.push(outcome.block);
    }
    const provenance =
      part.kind === 'blob' && deps.attachmentSources === 'embedded'
        ? passageProvenance(part)
        : null;
    if (provenance !== null) {
      contentBlocks.push({ type: 'text', text: `\n\n${nameForAgent(provenance)}` });
    }
    const note = part.kind === 'blob' ? passageNoteText(part.note) : undefined;
    if (part.kind === 'blob' && note !== undefined) {
      contentBlocks.push({
        type: 'text',
        text: `\n\nNote on the passage above: ${passageNoteForAgent(note, part.noteMentions)}`,
      });
    }
  }
  if (pageQuoted) contentBlocks.push(END_OF_ATTACHMENTS);
  const mentions = [...markers].join(' ');
  if (text.startsWith('/')) {
    const agentText = mentions === '' ? text : `${text}\n\n${mentions}`;
    return { blocks: [{ type: 'text', text: agentText }, ...contentBlocks], dropped };
  }
  const prefix = [openMarker ?? '', mentions].filter((line) => line !== '').join('\n');
  const agentText = prefix === '' ? text : text === '' ? prefix : `${prefix}\n\n${text}`;
  return { blocks: [{ type: 'text', text: agentText }, ...contentBlocks], dropped };
}
