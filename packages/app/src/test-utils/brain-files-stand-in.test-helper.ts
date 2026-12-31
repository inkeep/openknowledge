import { extractPageTitle } from '@inkeep/openknowledge-core/page-title';
import { generateResourceId, parseResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import {
  filesOrderOfQuery,
  NO_LINK_CHANGES,
  orderItemOf,
} from '@/components/file-tree-namespace.test-helper';
import { compareFileOrder } from '@/components/file-tree-order';
import { publicApiError } from './brain-api-fetch.test-helper';
import { documentItem, filePage, folderItem } from './file-items.test-helper';

export type StoredItem = Exclude<ListedFile, { readonly kind: 'symlink' }>;

interface TrashedItems {
  readonly entry: ReturnType<typeof trashEntryOf>;
  readonly folderId: string | undefined;
  readonly item: StoredItem;
  readonly items: readonly StoredItem[];
}

const ITEM_ROUTE = /^(document|folder|asset)s\/([^/]+)(?:\/(move|duplicate))?$/;
const RESTORE_ROUTE = /^trash\/([^/]+)\/restore$/;
const TRASH_KEEPS_MS = 30 * 86_400_000;

function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function isIn(path: string, folder: string): boolean {
  return folder === '' || path.startsWith(`${folder}/`);
}

function trashEntryOf(item: StoredItem, fileCount: number) {
  const deletedAt = new Date();
  return {
    id: `${item.kind}:${item.id}:${crypto.randomUUID()}`,
    kind: item.kind,
    path: item.path,
    deletedAt: deletedAt.toISOString(),
    createdAt: deletedAt.toISOString(),
    expiresAt: new Date(deletedAt.getTime() + TRASH_KEEPS_MS).toISOString(),
    bytes: null,
    fileCount,
  };
}

function notFound(resource: string): Response {
  return publicApiError(404, 'NOT_FOUND', `${resource} not found`, { resource });
}

function nameTaken(): Response {
  return publicApiError(409, 'DOCUMENT_ALREADY_EXISTS', 'File already exists.');
}

function movedTo(item: StoredItem, path: string): StoredItem {
  if (item.kind !== 'document') return { ...item, path };
  return { ...item, path, documentType: documentItem(path).documentType };
}

export type BrainFilesStandIn = ReturnType<typeof brainFilesStandIn>;

export function brainFilesStandIn(
  seed: readonly StoredItem[] = [],
  seededText: (path: string) => string = () => '',
) {
  let items: readonly StoredItem[] = [];
  const texts = new Map<string, () => string>();
  const trash = new Map<string, TrashedItems>();
  const answered = new Map<string, Response>();

  const at = (path: string) => items.find((item) => item.path === path);
  const childrenOf = (folder: string) => items.filter((item) => parentOf(item.path) === folder);
  const heldBy = (item: StoredItem) =>
    items.filter((other) => other === item || isIn(other.path, item.path));
  const shown = (item: StoredItem): StoredItem => {
    if (item.kind === 'folder') return { ...item, hasChildren: childrenOf(item.path).length > 0 };
    if (item.kind === 'asset') return item;
    return { ...item, title: extractPageTitle(texts.get(item.id)?.() ?? '', item.path) };
  };
  const revisionOf = (folder: string) =>
    JSON.stringify(
      childrenOf(folder).map((item) => [
        item.id,
        item.path.slice(folder.length),
        childrenOf(item.path).length,
      ]),
    );
  const freePath = (item: StoredItem, suffix: (taken: number) => string): string => {
    const dot = item.kind === 'folder' ? -1 : item.path.lastIndexOf('.');
    const stem = dot < 0 ? item.path : item.path.slice(0, dot);
    for (let taken = 0; ; taken += 1) {
      const path = `${stem}${suffix(taken)}${item.path.slice(stem.length)}`;
      if (at(path) === undefined) return path;
    }
  };

  const put = (item: StoredItem) => {
    const parent = parentOf(item.path);
    if (parent !== '' && at(parent) === undefined) add(folderItem(parent));
    items = [...items, item];
  };
  const add = (item: StoredItem, text = () => seededText(item.path)) => {
    const id = texts.has(item.id) ? generateResourceId(item.kind) : item.id;
    texts.set(id, text);
    const added = { ...item, id };
    put(added);
    return added;
  };
  for (const item of seed) if (at(item.path) === undefined) add(item);

  const list = (query: URLSearchParams): Response => {
    const folderId = query.get('folderId');
    const folder =
      folderId === null
        ? (query.get('folderPath') ?? '')
        : items.find((item) => item.id === folderId)?.path;
    if (folder === undefined || (folder !== '' && at(folder) === undefined))
      return notFound('folder');
    const recursive = query.get('recursive') === 'true';
    const kinds = query.getAll('kind');
    const order = filesOrderOfQuery(query);
    const listed = (recursive ? items.filter(({ path }) => isIn(path, folder)) : childrenOf(folder))
      .filter((item) => kinds.length === 0 || kinds.includes(item.kind))
      .sort((left, right) => compareFileOrder(orderItemOf(left), orderItemOf(right), order));
    const from = Number(query.get('cursor') ?? 0);
    const to = from + Number(query.get('limit') ?? 50);
    return Response.json({
      ...filePage(listed.slice(from, to).map(shown), to < listed.length ? String(to) : null),
      folderRevision: recursive ? null : revisionOf(folder),
    });
  };

  const move = (item: StoredItem, path: string): Response => {
    if (isIn(path, item.path))
      return publicApiError(400, 'BAD_REQUEST', 'Cannot move a folder into its own subtree.', {
        type: 'urn:openknowledge:error:invalid-request',
      });
    if (path !== item.path && at(path) !== undefined) return nameTaken();
    const from = item.path;
    const moving = heldBy(item);
    items = items.filter((other) => !moving.includes(other));
    for (const held of moving) put(movedTo(held, path + held.path.slice(from.length)));
    const moved = items.find((other) => other.id === item.id) ?? item;
    return Response.json({
      [item.kind]: shown(moved),
      links: NO_LINK_CHANGES,
    });
  };

  const duplicate = (item: StoredItem): Response => {
    const path = freePath(item, (taken) => (taken === 0 ? ' copy' : ` copy ${taken + 1}`));
    for (const held of heldBy(item))
      add({ ...held, path: path + held.path.slice(item.path.length) }, texts.get(held.id));
    const copied = shown(at(path) ?? item);
    return Response.json(item.kind === 'folder' ? { folder: copied } : copied, { status: 201 });
  };

  const remove = (item: StoredItem, permanent: boolean): Response => {
    const answered = shown(item);
    const removed = heldBy(item);
    items = items.filter((other) => !removed.includes(other));
    const entry = trashEntryOf(item, removed.filter(({ kind }) => kind !== 'folder').length);
    const folderId = at(parentOf(item.path))?.id;
    if (!permanent) trash.set(entry.id, { entry, folderId, item, items: removed });
    return Response.json({ [item.kind]: answered, trashEntry: permanent ? null : entry });
  };

  const putBack = ({ entry, folderId, item, items: held }: TrashedItems): string => {
    if (at(parentOf(entry.path))?.id !== folderId)
      throw new Error(`Answer this restore in the test: the folder of ${entry.path} has changed`);
    const path = freePath(item, (taken) => (taken === 0 ? '' : `-${taken}`));
    for (const each of held) put({ ...each, path: path + each.path.slice(entry.path.length) });
    return path;
  };

  const restore = (entryId: string): Response => {
    const trashed = trash.get(entryId);
    if (trashed === undefined)
      return publicApiError(404, 'NOT_FOUND', 'Nothing in the trash has this id.', {
        type: 'urn:openknowledge:error:not-found',
      });
    const live = items.find((item) => item.id === trashed.item.id);
    const restoredPath = live?.path ?? putBack(trashed);
    return Response.json({ entry: trashed.entry, restoredPath, filesMissing: false });
  };

  const respond = (url: URL, init: RequestInit): Response | undefined => {
    const route = /^\/v1\/brains\/[^/]+\/(.+)$/.exec(url.pathname)?.[1];
    if (route === undefined) return undefined;
    const method = (init.method ?? 'GET').toUpperCase();
    const body = () => JSON.parse(String(init.body));
    switch (`${method} ${route}`) {
      case 'GET files':
        return list(url.searchParams);
      case 'QUERY folders/revisions':
        return Response.json({
          items: (body().folderIds as string[]).map((folderId) => {
            const folder = items.find((item) => item.id === folderId);
            return { folderId, revision: folder === undefined ? null : revisionOf(folder.path) };
          }),
        });
      case 'GET documents/lookup':
      case 'GET folders/lookup': {
        const kind = route.startsWith('documents') ? 'document' : 'folder';
        const found = at(url.searchParams.get('path') ?? '');
        return found?.kind === kind ? Response.json(shown(found)) : notFound(kind);
      }
      case 'GET documents/content': {
        const found = at(url.searchParams.get('path') ?? '');
        return found?.kind === 'document'
          ? Response.json({ document: shown(found), content: texts.get(found.id)?.() ?? '' })
          : notFound('document');
      }
      case 'POST documents': {
        const { path, content = '' } = body();
        if (at(path) !== undefined) return nameTaken();
        const document = add(documentItem(path), () => content);
        return Response.json({ document: shown(document) }, { status: 201 });
      }
      case 'POST folders': {
        const { path } = body();
        if (at(path) !== undefined) return nameTaken();
        return Response.json(add(folderItem(path)), { status: 201 });
      }
    }
    const entryId = RESTORE_ROUTE.exec(route)?.[1];
    if (method === 'POST' && entryId !== undefined) return restore(decodeURIComponent(entryId));
    const [, kind, id, action] = ITEM_ROUTE.exec(route) ?? [];
    if (id === undefined || parseResourceId(id) !== kind) return undefined;
    const item = items.find((candidate) => candidate.id === id && candidate.kind === kind);
    if (item === undefined) return notFound(kind);
    if (method === 'POST' && action === 'move') return move(item, body().path);
    if (method === 'POST' && action === 'duplicate') return duplicate(item);
    if (method === 'DELETE' && action === undefined)
      return remove(item, url.searchParams.get('permanent') === 'true');
    return method === 'GET' && action === undefined ? Response.json(shown(item)) : undefined;
  };

  return {
    listed: (): readonly StoredItem[] => items.map(shown),
    add: (item: StoredItem): void => {
      add(item);
    },
    idAt: (path: string) => at(path)?.id,
    textOf: (path: string) => texts.get(at(path)?.id ?? '')?.(),
    answer(url: URL, init: RequestInit = {}): Response | undefined {
      const key = typeof init.body === 'string' ? JSON.parse(init.body).idempotencyKey : undefined;
      const answer = answered.get(key)?.clone() ?? respond(url, init);
      if (key !== undefined && answer?.ok === true) answered.set(key, answer.clone());
      return answer;
    },
  };
}
