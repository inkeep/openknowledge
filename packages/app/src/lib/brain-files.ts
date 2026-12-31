import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  FILE_LIST_MAX_LIMIT,
  knownRows,
  type PublicApiClient,
  publicApiCallNotSent,
  ReadableTrashEntrySchema,
} from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import * as z from 'zod';
import { connectBrainApi } from '@/lib/brain-api-support';
import { lookupNotSent, orReconnect, PageRefusal, refusalOf } from '@/lib/brain-call-failure';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { deleteDocumentById, trackLocalDelete } from '@/lib/file-deletion';
import { linkOnlyDeletableMessage } from '@/lib/file-op-gating';
import { readListPages } from '@/lib/list-pages';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import type { BrainRequestScope } from '@/lib/public-api-client';
import { answerIssueFields, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

type Api = PublicApiClient['brains'];
type CallOptions = { readonly signal?: AbortSignal };

export type FileItemKind = 'file' | 'folder' | 'asset';

export type FileItemIdentity =
  | { readonly id: string; readonly symlinkId?: undefined }
  | { readonly symlinkId: string; readonly id?: undefined }
  | { readonly id?: undefined; readonly symlinkId?: undefined };

export type FileItem = {
  readonly kind: FileItemKind;
  readonly path: string;
} & FileItemIdentity;

export interface NewFile {
  readonly path: string;
}

export interface FileMove {
  readonly item: FileItem;
  readonly toPath: string;
}

export interface FileCopy {
  readonly item: FileItem;
}

export interface FileDelete {
  readonly item: FileItem;
  readonly permanent?: boolean;
}

export interface FileCall {
  readonly signal?: AbortSignal | null;
  readonly scope?: BrainRequestScope;
}

export interface CreatedPage {
  readonly id: string;
  readonly path: string;
}

export interface MoveLinks {
  readonly skippedPages: readonly string[];
  readonly incomplete: boolean;
}

export interface MovedItem {
  readonly path: string;
  readonly links: MoveLinks;
}

export type DuplicatedItem =
  | { readonly kind: 'file'; readonly path: string; readonly id: string }
  | { readonly kind: 'asset'; readonly path: string; readonly id: string }
  | {
      readonly kind: 'folder';
      readonly path: string;
      readonly folderId: string;
      readonly hasChildren: boolean;
    };

export interface TrashReceipt {
  readonly id: string;
  readonly expiresAt: string;
  readonly attachmentsLeftInFolder?: boolean;
}

export interface DeletedItem {
  readonly id?: string;
  readonly path: string;
  readonly trashEntry: TrashReceipt | null;
}

export class UnreadableFileAnswer extends Error {
  constructor() {
    super(unreadableAnswerGuidance());
    this.name = 'UnreadableFileAnswer';
  }
}

const Stored = z.object({ id: z.string().min(1), path: z.string().min(1) });
const StoredFolder = Stored.extend({ hasChildren: z.boolean() });
const Links = z.object({
  skipped: z.array(z.object({ document: Stored })),
  incomplete: z.looseObject({}).nullable(),
});
const TrashEntry = z.object({ id: z.string().min(1), expiresAt: z.iso.datetime() });
const Trashed = z.object({ trashEntry: z.unknown() });

const CreatedDocument = z.object({ document: Stored });
const ReadDocument = CreatedDocument.extend({ content: z.string() });
const Moved = {
  file: z.object({ document: Stored, links: Links }),
  asset: z.object({ asset: Stored, links: Links }),
  folder: z.object({ folder: Stored, links: Links }),
};
const DuplicatedFolder = z.object({ folder: StoredFolder });
const Deleted = {
  file: Trashed.extend({ document: Stored }),
  asset: Trashed.extend({ asset: Stored }),
  folder: Trashed.extend({
    folder: Stored,
    warnings: z.array(z.object({ code: z.string() })).optional(),
  }),
};
const RestoredVersion = z.object({ version: z.string().min(1).nullable() });

function readAnswer<Schema extends z.ZodType>(
  schema: Schema,
  procedure: string,
  answer: z.input<Schema>,
): z.output<Schema> {
  const read = schema.safeParse(answer);
  if (read.success) return read.data;
  warnUnreadablePublicApiResponse('files', procedure, null, answerIssueFields(read.error.issues));
  throw new UnreadableFileAnswer();
}

interface BrainFiles {
  readonly api: Api;
  readonly brainId: string;
  readonly options: CallOptions;
}

async function brainFiles({ scope, signal }: FileCall): Promise<BrainFiles> {
  if (presentedPendingBrain() !== null)
    throw new PageRefusal(501, 'feature-disabled', brainSetupUnavailableCopy());
  const { api, brainId } = await orReconnect(() =>
    connectBrainApi('except-outputs', scope === undefined ? {} : { scope }),
  );
  return { api: api.brains, brainId, options: signal ? { signal } : {} };
}

function parentFolderOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

function joinFolderPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

export async function listedIdAt(
  api: Api,
  brainId: string,
  kind: 'asset' | 'symlink',
  path: string,
  options: CallOptions,
): Promise<string | undefined> {
  const folderPath = parentFolderOf(path);
  try {
    const { items } = await readListPages(async (cursor) => {
      const answer = await api.files.list(
        {
          params: { brainId },
          query: {
            kind: [kind],
            limit: FILE_LIST_MAX_LIMIT,
            ...(folderPath === '' ? {} : { folderPath }),
            ...(cursor === undefined ? {} : { cursor }),
          },
        },
        options,
      );
      if (answer.status !== 200) throw new Error('The file listing answered without a page');
      return answer.body;
    });
    return knownRows(items).find((item) => item.kind === kind && item.path === path)?.id;
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal?.status === 404 && refusal.data.resource === 'folder') return undefined;
    throw error;
  }
}

async function documentIdAt({ api, brainId, options }: BrainFiles, path: string): Promise<string> {
  const located = await api.documents.lookup({ brainId, path: storedDocumentPath(path) }, options);
  return readAnswer(Stored, 'brains.documents.lookup', located).id;
}

async function folderAt({ api, brainId, options }: BrainFiles, path: string) {
  const located = await api.folders.lookup({ brainId, path }, options);
  return readAnswer(Stored, 'brains.folders.lookup', located);
}

type Located = { readonly id: string } | { readonly symlinkId: string };

async function locateFolder(files: BrainFiles, path: string): Promise<Located> {
  const folder = await folderAt(files, path);
  if (folder.path === path) return folder;
  const parent = parentFolderOf(path);
  const resolvedParent = parent === '' ? '' : (await folderAt(files, parent)).path;
  const resolvedPath = joinFolderPath(resolvedParent, path.slice(path.lastIndexOf('/') + 1));
  if (folder.path === resolvedPath) return folder;
  const symlinkId = await listedIdAt(
    files.api,
    files.brainId,
    'symlink',
    resolvedPath,
    files.options,
  );
  if (symlinkId !== undefined) return { symlinkId };
  throw publicApiCallNotSent(new Error(`${path} no longer leads to the folder or link it named`));
}

async function locateAsset(files: BrainFiles, name: string): Promise<Located> {
  const id = await listedIdAt(files.api, files.brainId, 'asset', name, files.options);
  if (id === undefined)
    throw new PageRefusal(404, 'not-found', t`${name} is no longer in this brain.`);
  return { id };
}

async function locate(files: BrainFiles, item: FileItem): Promise<Located> {
  if (item.symlinkId !== undefined) return { symlinkId: item.symlinkId };
  if (item.id !== undefined) return { id: item.id };
  switch (item.kind) {
    case 'file':
      return lookupNotSent(documentIdAt(files, item.path).then((id) => ({ id })));
    case 'folder':
      return lookupNotSent(locateFolder(files, item.path));
    case 'asset':
      return lookupNotSent(locateAsset(files, item.path));
  }
}

export async function itemIdAt(
  kind: FileItemKind,
  path: string,
  call: FileCall,
): Promise<string | undefined> {
  const files = await brainFiles(call);
  if (kind === 'asset')
    return lookupNotSent(listedIdAt(files.api, files.brainId, kind, path, files.options));
  const located = await locate(files, { kind, path });
  return 'id' in located ? located.id : undefined;
}

export async function readItemAt(
  kind: 'file' | 'folder',
  path: string,
  call: FileCall,
): Promise<{ readonly id: string; readonly isEmpty: boolean }> {
  const { api, brainId, options } = await brainFiles(call);
  if (kind === 'folder') {
    const found = await api.folders.lookup({ brainId, path }, options);
    const { id, hasChildren } = readAnswer(StoredFolder, 'brains.folders.lookup', found);
    return { id, isEmpty: !hasChildren };
  }
  const read = await api.documents.content.lookup(
    { brainId, path: storedDocumentPath(path) },
    options,
  );
  const { document, content } = readAnswer(ReadDocument, 'brains.documents.content.lookup', read);
  return { id: document.id, isEmpty: content.trim() === '' };
}

async function movableId(files: BrainFiles, item: FileItem): Promise<string> {
  const located = await locate(files, item);
  if ('symlinkId' in located)
    throw new PageRefusal(400, 'symlink-refused', linkOnlyDeletableMessage());
  return located.id;
}

function movedItem(item: z.infer<typeof Stored>, links: z.infer<typeof Links>): MovedItem {
  return {
    path: item.path,
    links: {
      skippedPages: links.skipped.map(({ document }) => document.path),
      incomplete: links.incomplete !== null,
    },
  };
}

function deletedItem(
  item: z.infer<typeof Stored>,
  trashEntry: unknown,
  attachmentsLeftInFolder?: boolean,
): DeletedItem {
  const readable = ReadableTrashEntrySchema.safeParse(trashEntry);
  const receipt = TrashEntry.safeParse(readable.success ? readable.data : trashEntry);
  if (!receipt.success) return { ...item, trashEntry: null };
  return {
    ...item,
    trashEntry: attachmentsLeftInFolder
      ? { ...receipt.data, attachmentsLeftInFolder }
      : receipt.data,
  };
}

export async function createPage(
  { path }: NewFile,
  idempotencyKey: string,
  call: FileCall,
): Promise<CreatedPage> {
  const { api, brainId, options } = await brainFiles(call);
  const created = await api.documents.create(
    { brainId, path, content: '', idempotencyKey },
    options,
  );
  return readAnswer(CreatedDocument, 'brains.documents.create', created).document;
}

export async function createFolder(
  { path }: NewFile,
  idempotencyKey: string,
  call: FileCall,
): Promise<CreatedPage> {
  const { api, brainId, options } = await brainFiles(call);
  const created = await api.folders.create(
    { params: { brainId }, body: { path, idempotencyKey } },
    options,
  );
  return readAnswer(Stored, 'brains.folders.create', created);
}

export async function moveItem(
  { item, toPath }: FileMove,
  idempotencyKey: string,
  call: FileCall,
): Promise<MovedItem> {
  const files = await brainFiles(call);
  const { api, brainId, options } = files;
  const id = await movableId(files, item);
  const body = { path: toPath, idempotencyKey };
  switch (item.kind) {
    case 'file': {
      const params = { brainId, documentId: id };
      const moved = await api.documents.move({ params, body }, options);
      const { document, links } = readAnswer(Moved.file, 'brains.documents.move', moved);
      return movedItem(document, links);
    }
    case 'asset': {
      const params = { brainId, assetId: id };
      const moved = await api.assets.move({ params, body }, options);
      const { asset, links } = readAnswer(Moved.asset, 'brains.assets.move', moved);
      return movedItem(asset, links);
    }
    case 'folder': {
      const params = { brainId, folderId: id };
      const moved = await api.folders.move({ params, body }, options);
      const { folder, links } = readAnswer(Moved.folder, 'brains.folders.move', moved);
      return movedItem(folder, links);
    }
  }
}

export async function duplicateItem(
  { item }: FileCopy,
  idempotencyKey: string,
  call: FileCall,
): Promise<DuplicatedItem> {
  const files = await brainFiles(call);
  const { api, brainId, options } = files;
  const id = await movableId(files, item);
  const body = { idempotencyKey };
  switch (item.kind) {
    case 'file': {
      const params = { brainId, documentId: id };
      const copy = await api.documents.duplicate({ params, body }, options);
      return { kind: 'file', ...readAnswer(Stored, 'brains.documents.duplicate', copy) };
    }
    case 'asset': {
      const params = { brainId, assetId: id };
      const copy = await api.assets.duplicate({ params, body }, options);
      return { kind: 'asset', ...readAnswer(Stored, 'brains.assets.duplicate', copy) };
    }
    case 'folder': {
      const params = { brainId, folderId: id };
      const copy = await api.folders.duplicate({ params, body }, options);
      const { folder } = readAnswer(DuplicatedFolder, 'brains.folders.duplicate', copy);
      return {
        kind: 'folder',
        path: folder.path,
        folderId: folder.id,
        hasChildren: folder.hasChildren,
      };
    }
  }
}

export async function deleteItem(
  { item, permanent = false }: FileDelete,
  call: FileCall,
): Promise<DeletedItem> {
  const files = await brainFiles(call);
  const { api, brainId, options } = files;
  const located = await locate(files, item);
  if ('symlinkId' in located) {
    const params = { brainId, symlinkId: located.symlinkId };
    const link = await api.symlinks.delete({ params }, options);
    const { path } = readAnswer(Stored, 'brains.symlinks.delete', link);
    return { path, trashEntry: null };
  }
  const { id } = located;
  const query = permanent ? { permanent } : {};
  switch (item.kind) {
    case 'file': {
      const deleted = await deleteDocumentById(
        api,
        brainId,
        { id, path: item.path },
        query,
        options,
      );
      const answer = readAnswer(Deleted.file, 'brains.documents.delete', deleted);
      return deletedItem(answer.document, answer.trashEntry);
    }
    case 'asset': {
      const params = { brainId, assetId: id };
      const deleted = await api.assets.delete({ params, query }, options);
      const answer = readAnswer(Deleted.asset, 'brains.assets.delete', deleted);
      return deletedItem(answer.asset, answer.trashEntry);
    }
    case 'folder': {
      const params = { brainId, folderId: id };
      const deleted = await trackLocalDelete(
        { kind: 'folder', path: item.path },
        api.folders.delete({ params, query }, options),
      );
      const answer = readAnswer(Deleted.folder, 'brains.folders.delete', deleted);
      return deletedItem(
        answer.folder,
        answer.trashEntry,
        answer.warnings?.some(({ code }) => code === 'attachments_left_in_folder'),
      );
    }
  }
}

export async function restoreDocumentVersion(
  { documentPath, version }: { readonly documentPath: string; readonly version: string },
  call: FileCall,
): Promise<void> {
  const files = await brainFiles(call);
  const { api, brainId, options } = files;
  const documentId = await lookupNotSent(documentIdAt(files, documentPath));
  const restored = await api.documents.versions.restore({ brainId, documentId, version }, options);
  readAnswer(RestoredVersion, 'brains.documents.versions.restore', restored);
}
