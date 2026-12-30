import {
  type BrainReadClient,
  type BrainReadInputs,
  createCompleteBrainReadClient,
  type DocumentTextResult,
  FindDocumentsPossiblyContainingTextInputSchema,
  MAX_DOCUMENTS_PER_TEXT_READ,
  streamDocumentTexts,
} from '@inkeep/openknowledge-core/brain-reads';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { ORPCError } from '@orpc/server';
import { stringBytes } from '../brain-reads/cached-text-copy.ts';
import type { DocId } from '../storage/doc-id.ts';
import type { StoredHeadVersion, StoredTextAt } from '../storage/providers.ts';
import type { BrainCommandInput } from './brain-shell.ts';
import { type GivenPages, sameVersion } from './given-pages.ts';
import { createReadAhead } from './read-ahead.ts';

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_BYTE_RUN = /[\xC2-\xDF][\x80-\xBF]|[\xE0-\xEF][\x80-\xBF]{2}|[\xF0-\xF4][\x80-\xBF]{3}/g;

export function decodeByteRuns(text: string): string {
  return text.replace(UTF8_BYTE_RUN, (run) => {
    try {
      return STRICT_UTF8.decode(Uint8Array.from(run, (char) => char.charCodeAt(0)));
    } catch {
      return run;
    }
  });
}

const MAX_QUEUED_TEXT_READS = 5_000;
const RECALLED_TEXT_BYTES = 16 * 1024 * 1024;
const READ_AHEAD_BYTES = 4 * 1024 * 1024;
const MAX_BYTES_PER_DOCUMENT = 8 * 1024 * 1024;

type TextAtVersion = { readonly content: string; readonly version: StoredHeadVersion };

export type RecalledTexts<K = DocumentPath> = {
  remember(name: K, text: TextAtVersion): void;
  recall(name: K, version: StoredHeadVersion): TextAtVersion | undefined;
};

export function recalledTexts<K = DocumentPath>(maxBytes = RECALLED_TEXT_BYTES): RecalledTexts<K> {
  const texts = new Map<K, TextAtVersion>();
  let bytes = 0;
  return {
    remember(name, text) {
      const held = texts.get(name);
      if (held !== undefined && sameVersion(held.version, text.version)) return;
      const total = bytes + stringBytes(text.content) - stringBytes(held?.content ?? '');
      if (total > maxBytes) return;
      texts.set(name, text);
      bytes = total;
    },
    recall(name, version) {
      const text = texts.get(name);
      return text !== undefined && sameVersion(text.version, version) ? text : undefined;
    },
  };
}

type TextSource = 'mirror' | 'mirror-or-persisted' | 'persisted';

function storedText(row: DocumentTextResult | undefined) {
  if (row === undefined) return { kind: 'absent' } as const;
  switch (row.status) {
    case 'ok':
      return { kind: 'text', content: row.text, version: row.version } as const;
    case 'version-unavailable':
      return { kind: 'version-unavailable' } as const;
    case 'too-large':
    case 'not-found':
    case 'mirror-unavailable':
      return { kind: 'absent' } as const;
    default:
      return row satisfies never;
  }
}

export function withBrainReadTexts(
  store: BrainCommandInput['store'],
  client: BrainReadClient,
  signal: AbortSignal,
  options: {
    readonly maxBatchDocuments?: number;
    readonly recalled?: RecalledTexts;
    readonly given?: GivenPages;
    readonly now?: () => number;
  } = {},
): BrainCommandInput['store'] {
  const maxBatchDocuments = options.maxBatchDocuments ?? MAX_DOCUMENTS_PER_TEXT_READ;
  if (
    !Number.isSafeInteger(maxBatchDocuments) ||
    maxBatchDocuments < 1 ||
    maxBatchDocuments > MAX_DOCUMENTS_PER_TEXT_READ
  )
    throw new RangeError(
      `The document batch size must be between 1 and ${MAX_DOCUMENTS_PER_TEXT_READ}.`,
    );
  const reads = createCompleteBrainReadClient(client);
  let documentIds: Map<DocumentPath, DocId> | undefined;
  function catalogByName() {
    if (documentIds) return documentIds;
    const index = new Map<DocumentPath, DocId>();
    for (const { path, id } of store.registry.catalogSnapshot()) index.set(path, id);
    documentIds = index;
    return index;
  }
  type Selector = Extract<
    BrainReadInputs['readDocumentTexts'],
    { documents: unknown }
  >['documents'][number];
  const ahead = createReadAhead(() => catalogByName().keys(), options.now);
  let stopReadingAhead: (() => void) | undefined;
  const pending: {
    request: Selector;
    readonly next?: () => readonly DocumentPath[];
    resolve(value: DocumentTextResult | undefined): void;
    reject(error: unknown): void;
  }[] = [];
  function askedAhead(names: readonly DocumentPath[]) {
    return names.flatMap((name) => {
      const documentId = catalogByName().get(name);
      const request: Selector | undefined = documentId && { documentId, source: 'mirror' };
      return request === undefined ? [] : [{ request, resolve: ahead.hold(name) }];
    });
  }
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function flush() {
    if (active) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    active = true;
    try {
      while (pending.length > 0) {
        const batch = pending.splice(0, maxBatchDocuments);
        const next = batch.length === 1 ? (batch[0]?.next?.() ?? []) : [];
        const extra = askedAhead(next.slice(0, maxBatchDocuments - batch.length));
        const wanted = new AbortController();
        const documents = [...batch, ...extra];
        let delivered = 0;
        let aheadBytes = 0;
        try {
          signal.throwIfAborted();
          for await (const document of streamDocumentTexts(
            reads,
            { documents: documents.map((entry) => entry.request) },
            { signal: AbortSignal.any([signal, wanted.signal]) },
            { maxAssembledBytes: documents.length * MAX_BYTES_PER_DOCUMENT },
          )) {
            documents[delivered]?.resolve(document);
            delivered++;
            if (extra.length === 0 || delivered < batch.length) continue;
            if (delivered > batch.length) {
              if (document.status !== 'ok') break;
              aheadBytes += document.totalBytes;
            }
            if (pending.length > 0 || aheadBytes > READ_AHEAD_BYTES) break;
            stopReadingAhead = () => wanted.abort();
          }
          for (const entry of batch.slice(delivered))
            entry.reject(
              new ORPCError('BAD_GATEWAY', {
                message: 'The project read ended before every document arrived.',
              }),
            );
        } catch (error) {
          for (const entry of batch.slice(delivered)) entry.reject(error);
        } finally {
          stopReadingAhead = undefined;
          for (const entry of extra.slice(Math.max(0, delivered - batch.length)))
            entry.resolve(undefined);
        }
      }
    } finally {
      active = false;
    }
  }
  async function text(name: DocumentPath, source: TextSource, version?: StoredHeadVersion) {
    const row = await unrecalledText(name, source, version);
    if (row?.status === 'ok')
      options.recalled?.remember(name, { content: row.text, version: row.version });
    return row;
  }
  async function unrecalledText(
    name: DocumentPath,
    source: TextSource,
    version?: StoredHeadVersion,
  ) {
    const documentId = catalogByName().get(name);
    if (documentId === undefined) return undefined;
    signal.throwIfAborted();
    const held = source === 'persisted' ? undefined : await ahead.take(name);
    if (held?.status === 'ok') return held;
    const request: Selector =
      source === 'persisted'
        ? { documentId, source, ...(version === undefined ? {} : { version }) }
        : { documentId, source };
    if (version !== undefined)
      return (await reads.readDocumentTexts({ documents: [request] }, { signal })).documents[0];
    if (pending.length >= MAX_QUEUED_TEXT_READS)
      throw new ORPCError('RESOURCE_EXHAUSTED', { message: 'The shell read queue is full.' });
    return new Promise<DocumentTextResult | undefined>((resolve, reject) => {
      pending.push({
        request,
        resolve,
        reject,
        ...(source === 'persisted' ? {} : { next: () => ahead.after(name) }),
      });
      stopReadingAhead?.();
      if (pending.length >= maxBatchDocuments) void flush();
      else if (!active && timer === undefined)
        timer = setTimeout(() => {
          void flush();
        }, 0);
    });
  }
  return {
    ...store,
    corpus: {
      ...store.corpus,
      async mirroredHeadsMentioning(texts) {
        if (!FindDocumentsPossiblyContainingTextInputSchema.safeParse({ texts }).success)
          return undefined;
        const ids = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await reads.findDocumentsPossiblyContainingText(
            { texts: [...texts], limit: 200, ...(cursor ? { cursor } : {}) },
            { signal },
          );
          if (page.coverage !== 'complete') return undefined;
          for (const id of page.documentIds) ids.add(id);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        const matches = new Map<DocumentPath, boolean>();
        for (const [name, id] of catalogByName()) matches.set(name, ids.has(id));
        return matches;
      },
      async readMirroredHead(name, { waits = true } = {}) {
        const given = options.given?.text(name);
        if (given !== undefined) return { ok: true, ...given };
        const row = storedText(await text(name, waits ? 'mirror-or-persisted' : 'mirror'));
        return row.kind === 'text'
          ? { ok: true, content: row.content, version: row.version }
          : { ok: false, reason: 'not-mirrored' };
      },
    },
    ledger: {
      ...store.ledger,
      async readStoredHead(name) {
        const given = options.given?.currentText(name);
        if (given !== undefined) return { ok: true, ...given };
        const row = storedText(await text(name, 'persisted'));
        return row.kind === 'text'
          ? { ok: true, content: row.content, version: row.version }
          : { ok: false, reason: 'not-found' };
      },
      async readStoredTextAt(name, version): Promise<StoredTextAt> {
        const recalled =
          version === undefined
            ? options.given?.currentText(name)
            : (options.given?.textAt(name, version) ?? options.recalled?.recall(name, version));
        if (recalled !== undefined) return { ok: true, ...recalled };
        const row = storedText(await text(name, 'persisted', version));
        if (row.kind === 'text') return { ok: true, content: row.content, version: row.version };
        if (row.kind === 'version-unavailable')
          return { ok: false, reason: 'version-unreadable', cause: 'gap' };
        return { ok: false, reason: 'not-found' };
      },
    },
  };
}
