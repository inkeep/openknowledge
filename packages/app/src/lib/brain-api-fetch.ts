import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  FILE_LIST_MAX_LIMIT,
  knownRows,
  type PublicApiClient,
  type PublicApiOutputs,
  publicApiCallNotSent,
  ReadableTrashEntrySchema,
} from '@inkeep/openknowledge-core/public-api';
import type { LinkReport } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { connectBrainApi } from '@/lib/brain-api-support';
import { lookupNotSent, orReconnect, type Refusal, refusalOf } from '@/lib/brain-call-failure';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { linkOnlyDeletableMessage } from '@/lib/file-op-gating';
import { readListPages } from '@/lib/list-pages';
import { appliedBeforeFailing } from '@/lib/parse-api-error';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import type { BrainRequestScope } from '@/lib/public-api-client';
import { writeOutcomeUnknown } from '@/lib/public-api-failure';
import { unconfirmedFileChangeGuidance } from '@/lib/public-api-guidance';

type Body = Record<string, unknown>;
type Api = PublicApiClient['brains'];
type CallOptions = { readonly signal?: AbortSignal };
type Operation = (api: Api, brainId: string, body: Body, options: CallOptions) => Promise<unknown>;

const TRANSPORT_FIELDS = new Set([
  'scope',
  'agentId',
  'agentName',
  'colorSeed',
  'clientName',
  'clientVersion',
  'label',
]);

function fields(body: Body): Body {
  return Object.fromEntries(Object.entries(body).filter(([key]) => !TRANSPORT_FIELDS.has(key)));
}

const ref = (brainId: string, input: Body) => ({ brainId, ...input }) as never;

async function documentIdOf(
  api: Api,
  brainId: string,
  documentPath: unknown,
  options: CallOptions,
): Promise<string> {
  const located = await lookupNotSent(
    api.documents.lookup(ref(brainId, { path: storedDocumentPath(String(documentPath)) }), options),
  );
  return located.id;
}

type FileActionKind = 'file' | 'folder' | 'asset';

function fileActionKind(kind: unknown): FileActionKind {
  if (kind === 'file' || kind === 'folder' || kind === 'asset') return kind;
  throw new Error(`Unknown file kind: ${String(kind)}`);
}

function parentFolderOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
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

function goneFromBrain(name: string): Response {
  return problemResponse({
    status: 404,
    message: t`${name} is no longer in this brain.`,
    type: 'not-found',
    data: { resource: 'asset' },
  });
}

interface LinkAt {
  readonly symlinkId: string;
}

async function folderIdOf(
  api: Api,
  brainId: string,
  path: string,
  options: CallOptions,
): Promise<string | LinkAt> {
  const folder = await lookupNotSent(api.folders.lookup({ brainId, path }, options));
  if (folder.path === path) return folder.id;
  const parent = parentFolderOf(path);
  const resolvedParent =
    parent === ''
      ? ''
      : (await lookupNotSent(api.folders.lookup({ brainId, path: parent }, options))).path;
  const resolvedPath = joinFolderPath(resolvedParent, path.slice(path.lastIndexOf('/') + 1));
  if (folder.path === resolvedPath) return folder.id;
  const symlinkId = await lookupNotSent(listedIdAt(api, brainId, 'symlink', resolvedPath, options));
  if (symlinkId !== undefined) return { symlinkId };
  throw publicApiCallNotSent(new Error(`${path} no longer leads to the folder or link it named`));
}

function joinFolderPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

async function fileIdOf(
  api: Api,
  brainId: string,
  kind: FileActionKind,
  path: unknown,
  known: unknown,
  options: CallOptions,
): Promise<string | LinkAt | Response> {
  if (typeof known === 'string' && known !== '') return known;
  if (kind === 'file') return documentIdOf(api, brainId, path, options);
  if (kind === 'folder') return folderIdOf(api, brainId, String(path), options);
  const assetId = await lookupNotSent(listedIdAt(api, brainId, 'asset', String(path), options));
  return assetId ?? goneFromBrain(String(path));
}

function refusalWithoutId(found: LinkAt | Response): Response {
  return found instanceof Response ? found : linkActionRefusal();
}

function keyed(body: Body) {
  const { idempotencyKey } = body;
  return {
    ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
    ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
  };
}

function legacyLinks(links: LinkReport) {
  return {
    rewrittenDocs: links.rewritten.map(({ document, rewrites }) => ({
      path: document.path,
      rewrites,
    })),
    skippedDocs: links.skipped.map(({ document, reason }) => ({
      path: document.path,
      reason,
    })),
    linksNotRewritten: links.incomplete === null ? null : { reason: links.incomplete.reason },
  };
}

function linkActionRefusal(): Response {
  return problemResponse({
    status: 400,
    message: linkOnlyDeletableMessage(),
    type: 'symlink-refused',
    data: {},
  });
}

async function moveById(api: Api, brainId: string, body: Body, options: CallOptions) {
  if (typeof body.symlinkId === 'string') return linkActionRefusal();
  const kind = fileActionKind(body.kind);
  const fromPath = String(body.fromPath);
  const id = await fileIdOf(api, brainId, kind, fromPath, body.id, options);
  if (typeof id !== 'string') return refusalWithoutId(id);
  const request = { path: String(body.toPath), ...keyed(body) };
  if (kind === 'file') {
    const { document, links } = await api.documents.move(
      { params: { brainId, documentId: id }, body: request },
      options,
    );
    return {
      renamed: [{ fromPath, toPath: document.path }],
      renamedAssets: [],
      ...legacyLinks(links),
    };
  }
  if (kind === 'asset') {
    const { asset, links } = await api.assets.move(
      { params: { brainId, assetId: id }, body: request },
      options,
    );
    return {
      renamed: [],
      renamedAssets: [{ fromPath, toPath: asset.path }],
      ...legacyLinks(links),
    };
  }
  const { links } = await api.folders.move(
    { params: { brainId, folderId: id }, body: request },
    options,
  );
  return { renamed: [], renamedAssets: [], ...legacyLinks(links) };
}

async function duplicateById(api: Api, brainId: string, body: Body, options: CallOptions) {
  if (typeof body.symlinkId === 'string') return linkActionRefusal();
  const kind = fileActionKind(body.kind);
  const id = await fileIdOf(api, brainId, kind, body.path, body.id, options);
  if (typeof id !== 'string') return refusalWithoutId(id);
  const request = keyed(body);
  if (kind === 'file') {
    const document = await api.documents.duplicate(
      { params: { brainId, documentId: id }, body: request },
      options,
    );
    return { kind, path: document.path, duplicatedPaths: [document.path] };
  }
  if (kind === 'asset') {
    const asset = await api.assets.duplicate(
      { params: { brainId, assetId: id }, body: request },
      options,
    );
    return { kind, path: asset.path, duplicatedPaths: [] };
  }
  const { folder } = await api.folders.duplicate(
    { params: { brainId, folderId: id }, body: request },
    options,
  );
  return {
    kind,
    path: folder.path,
    folderId: folder.id,
    hasChildren: folder.hasChildren,
    duplicatedPaths: [],
  };
}

function trashEntryFields(trashEntry: PublicApiOutputs['brains']['trash']['get'] | null) {
  const entry =
    trashEntry?.kind === 'unknown'
      ? ReadableTrashEntrySchema.safeParse(trashEntry).data
      : trashEntry;
  return entry == null
    ? { trashEntryId: null }
    : { trashEntryId: entry.id, trashEntryExpiresAt: entry.expiresAt };
}

async function deleteLink(api: Api, brainId: string, symlinkId: string, options: CallOptions) {
  await api.symlinks.delete({ params: { brainId, symlinkId } }, options);
  return { deletedPaths: [], trashEntryId: null };
}

async function deleteById(api: Api, brainId: string, body: Body, options: CallOptions) {
  if (typeof body.symlinkId === 'string') return deleteLink(api, brainId, body.symlinkId, options);
  const kind = fileActionKind(body.kind);
  const id = await fileIdOf(api, brainId, kind, body.path, body.id, options);
  if (id instanceof Response) return id;
  if (typeof id !== 'string') return deleteLink(api, brainId, id.symlinkId, options);
  const query = body.permanent === true ? { permanent: true } : {};
  if (kind === 'file') {
    const { document, trashEntry } = await api.documents.delete(
      { params: { brainId, documentId: id }, query },
      options,
    );
    return {
      deletedPaths: [document.path],
      ...trashEntryFields(trashEntry),
    };
  }
  if (kind === 'asset') {
    const { trashEntry } = await api.assets.delete(
      { params: { brainId, assetId: id }, query },
      options,
    );
    return { deletedPaths: [], ...trashEntryFields(trashEntry) };
  }
  const { trashEntry, warnings } = await api.folders.delete(
    { params: { brainId, folderId: id }, query },
    options,
  );
  return { deletedPaths: [], ...trashEntryFields(trashEntry), warnings };
}

async function createFolderById(api: Api, brainId: string, body: Body, options: CallOptions) {
  const folder = await api.folders.create(
    { params: { brainId }, body: { path: String(body.path), ...keyed(body) } },
    options,
  );
  return { path: folder.path };
}

const BRAIN_FILE_OPERATIONS = {
  createPage: async (api, id, body, options) => {
    const created = await api.documents.create(ref(id, { content: '', ...fields(body) }), options);
    return typeof created.document?.path === 'string'
      ? { documentPath: created.document.path, documentId: created.document.id }
      : created;
  },
  moveItem: (api, id, body, options) => moveById(api, id, body, options),
  deleteItem: (api, id, body, options) => deleteById(api, id, body, options),
  createFolder: (api, id, body, options) => createFolderById(api, id, body, options),
  duplicateItem: (api, id, body, options) => duplicateById(api, id, body, options),
  restoreVersion: async (api, id, body, options) => {
    const { documentPath, ...restore } = fields(body);
    const documentId = await documentIdOf(api, id, documentPath, options);
    return api.documents.versions.restore(ref(id, { ...restore, documentId }), options);
  },
} satisfies Record<string, Operation>;

const FILE_CHANGE_OPERATIONS = [
  'createFolder',
  'createPage',
  'moveItem',
  'deleteItem',
  'duplicateItem',
] as const satisfies readonly BrainFileOperation[];

export type FileChangeOperation = (typeof FILE_CHANGE_OPERATIONS)[number];

function fileChangeUnconfirmed(operationKey: string, refusal: Refusal): boolean {
  if (!FILE_CHANGE_OPERATIONS.some((operation) => operation === operationKey)) return false;
  return (
    writeOutcomeUnknown(refusal) ||
    (operationKey !== 'deleteItem' && appliedBeforeFailing(refusal.data))
  );
}

function problemResponse(
  { status, message, type, data }: Refusal,
  retryAfter: string | null = null,
): Response {
  const { reason: _reason, type: _type, ...extensions } = data;
  return Response.json(
    {
      ...extensions,
      type: `urn:openknowledge:error:${type}`,
      title: message,
      status,
    },
    {
      status,
      headers: {
        'Content-Type': 'application/problem+json',
        ...(retryAfter === null ? {} : { 'Retry-After': retryAfter }),
      },
    },
  );
}

export type BrainFileOperation = keyof typeof BRAIN_FILE_OPERATIONS;

export function callBrainFiles(
  operation: BrainFileOperation,
  {
    body,
    signal,
    scope,
  }: {
    readonly body: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | null;
    readonly scope?: BrainRequestScope;
  },
): Promise<Response> {
  return runOperation(operation, BRAIN_FILE_OPERATIONS[operation], { ...body }, signal, scope);
}

function runOperation(
  operationKey: string,
  operation: Operation,
  body: Body,
  signal: AbortSignal | null | undefined,
  scope?: BrainRequestScope,
): Promise<Response> {
  if (presentedPendingBrain() !== null)
    return Promise.resolve(
      problemResponse({
        status: 501,
        message: brainSetupUnavailableCopy(),
        type: 'feature-disabled',
        data: {},
      }),
    );
  return (async () => {
    let retryAfter: string | null = null;
    const observe = (response: Response) => {
      retryAfter = response.headers.get('Retry-After');
    };
    try {
      const { brainId, api } = await orReconnect(() =>
        connectBrainApi('except-outputs', {
          observe,
          ...(scope === undefined ? {} : { scope }),
        }),
      );
      const options = signal ? { signal } : {};
      const result = await operation(api.brains, brainId, body, options);
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal === undefined) throw error;
      if (!fileChangeUnconfirmed(operationKey, refusal))
        return problemResponse(refusal, retryAfter);
      emitDocumentsChanged(['files', 'backlinks', 'graph']);
      return problemResponse({ ...refusal, message: unconfirmedFileChangeGuidance() }, retryAfter);
    }
  })();
}
