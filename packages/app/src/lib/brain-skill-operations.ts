import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import {
  classifyPublicApiError,
  type PublicApiClient,
  type PublicApiOutputs,
  readBrainSkill,
} from '@inkeep/openknowledge-core/public-api';
import {
  locateServedSkillPath,
  SKILL_COMPANION_TEXT_MAX_BYTES,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { runUpload } from '@inkeep/openknowledge-core/uploads';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { t } from '@lingui/core/macro';
import { cloudUploadClient } from '@/editor/image-upload/cloud-upload-queue';
import { linkedAsset } from '@/lib/asset-read';
import { lookupNotSent, notFound, PageRefusal, refusalOf } from '@/lib/brain-call-failure';
import { listedIdAt } from '@/lib/brain-files';
import { skillFolder, storedSkillsList } from '@/lib/brain-skill-answers';
import { fetchWithinScope } from '@/lib/client-fetch';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { folderSyncPausedReason } from '@/lib/folder-sync-refusal';
import { nextPageQuery } from '@/lib/list-pages';
import { isOkDesktopHost } from '@/lib/ok-desktop-host';
import {
  type BrainRequestScope,
  endedScopeInFlight,
  sendWithinScope,
} from '@/lib/public-api-client';
import { publicApiWriteDidNotApply } from '@/lib/public-api-failure';
import { readEverySkill, skillFileChanged, skillFileExists } from '@/lib/skill-operation-shared';
import type {
  MovedSkillFile,
  SayingWhichCopy,
  SkillCopy,
  SkillFileAttempt,
  SkillFileMove,
  SkillFileRef,
  SkillFileSave,
  SkillFileText,
  SkillOperations,
} from '@/lib/skill-operations';

type Api = PublicApiClient['brains'];
type BrainSkill = PublicApiOutputs['brains']['skills']['get'];

interface BrainSkillCalls {
  readonly api: Api;
  readonly brainId: string;
  readonly options: { readonly signal?: AbortSignal };
  readonly scope: BrainRequestScope | undefined;
}

type SkillSaveTarget = NonNullable<SkillFileAttempt['save']>;

function skillCopyGone(): PageRefusal {
  return new PageRefusal(
    409,
    'invalid-request',
    t`That copy changed or is gone, so nothing was changed. Refresh and try again.`,
  );
}

function shownCopyPath(skill: BrainSkill, host: string | undefined): string {
  if (host === undefined || locateServedSkillPath(skill.path)?.host === host) return skill.path;
  const fork = skill.forks.find((copy) => copy.host === host);
  if (fork === undefined) throw skillCopyGone();
  return fork.path;
}

function refuseAnotherCopy(skill: BrainSkill, host: string | undefined): void {
  if (shownCopyPath(skill, host) === skill.path) return;
  const folder = skill.path.split('/').slice(0, -2).join('/');
  throw new PageRefusal(
    409,
    'invalid-request',
    t`This skill has a different copy in ${folder}. Rename or delete that copy first.`,
  );
}

async function folderAt({ api, brainId, options }: BrainSkillCalls, path: string) {
  try {
    const folder = await api.folders.lookup({ brainId, path }, options);
    return folder.path === path ? folder : null;
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal?.status === 404 && refusal.data.resource === 'folder') return null;
    throw error;
  }
}

async function shownCopyFolderId(
  calls: BrainSkillCalls,
  { name, host }: SkillCopy,
): Promise<string | undefined> {
  if (host === undefined) return undefined;
  const { api, brainId, options } = calls;
  let skill: BrainSkill;
  try {
    skill = await readBrainSkill(api.skills, { brainId, name }, options);
  } catch (error) {
    if (notFound(error)) return undefined;
    throw error;
  }
  const folder = await folderAt(calls, skillFolder(shownCopyPath(skill, host)));
  if (folder === null) throw skillCopyGone();
  return folder.id;
}

async function deleteSkillCopy(calls: BrainSkillCalls, { name, path }: SkillFileRef) {
  const folder = await lookupNotSent(folderAt(calls, skillFolder(path)));
  if (folder === null) return { existed: false };
  const { api, brainId, options } = calls;
  return api.skills.delete({ params: { brainId, name }, query: { folderId: folder.id } }, options);
}

async function skillWritePath(
  { api, brainId, options }: BrainSkillCalls,
  { name, host }: SkillCopy,
  fileAttempt?: SkillFileAttempt,
) {
  const within = (directory: string) => (path: string) => `${directory}/${path}`;
  if (fileAttempt?.retry === 'replay' && fileAttempt.directory !== undefined)
    return within(fileAttempt.directory);
  const skill = await lookupNotSent(readBrainSkill(api.skills, { brainId, name }, options));
  refuseAnotherCopy(skill, host);
  const directory = skillFolder(skill.path);
  if (fileAttempt?.directory !== undefined && fileAttempt.directory !== directory)
    throw skillFileChanged();
  if (fileAttempt !== undefined) fileAttempt.directory = directory;
  return within(directory);
}

async function sendSkillWrite<T>(attempt: SkillFileAttempt | undefined, send: () => Promise<T>) {
  if (attempt === undefined || attempt.retry === 'replay') return send();
  attempt.retry = 'replay';
  try {
    return await send();
  } catch (error) {
    if (publicApiWriteDidNotApply(classifyPublicApiError(error))) attempt.retry = 'revalidate';
    throw error;
  }
}

function keyOf(attempt: SkillFileAttempt | undefined) {
  return attempt === undefined ? {} : { idempotencyKey: attempt.idempotencyKey };
}

function storedFileAddress(full: string): string {
  if (isOkDesktopHost()) return assetHref(full);
  return `/${full.split('/').map(encodeURIComponent).join('/')}`;
}

async function readStoredBytes(
  { options, scope }: BrainSkillCalls,
  source: { readonly link: string } | { readonly path: string },
): Promise<Uint8Array> {
  const response =
    'link' in source
      ? await fetch(source.link, options)
      : scope === undefined
        ? await fetch(storedFileAddress(source.path), options)
        : await fetchWithinScope(storedFileAddress(source.path), options, scope);
  const { ok, status } = response;
  if (!ok)
    throw new PageRefusal(status, status === 404 ? 'not-found' : 'internal', `HTTP ${status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function readSkillFile(
  calls: BrainSkillCalls,
  { name, host, path }: SkillFileRef,
): Promise<SkillFileText> {
  const { api, brainId, options } = calls;
  const skill = await readBrainSkill(api.skills, { brainId, name }, options);
  const sameAsListed = host !== undefined && skill.hosts.includes(host);
  const copyPath = sameAsListed ? skill.path : shownCopyPath(skill, host);
  const full = `${skillFolder(copyPath)}/${path}`;
  try {
    const { content } = await api.documents.content.lookup({ brainId, path: full }, options);
    return { text: content };
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  const withheld = { text: '', storedFile: { assetPath: full } };
  let source: Parameters<typeof readStoredBytes>[1] = { path: full };
  if (isCloudBrain()) {
    const asset = linkedAsset(
      await api.assets.lookup({ brainId, path: full, includeDownloadLink: true }, options),
    );
    if (asset.size > SKILL_COMPANION_TEXT_MAX_BYTES) return withheld;
    source = asset;
  }
  const bytes = await readStoredBytes(calls, source);
  const text = decodeWholeFileUtf8(bytes) ?? '';
  return text === '' && bytes.byteLength > 0 ? withheld : { text };
}

async function resolveSkillSave(
  calls: BrainSkillCalls,
  full: string,
  base: string | undefined,
): Promise<SkillSaveTarget> {
  const { api, brainId, options } = calls;
  try {
    const current = await api.documents.content.lookup({ brainId, path: full }, options);
    if (base !== undefined && current.content !== base) throw skillFileChanged();
    return {
      kind: 'document',
      id: current.document.id,
      ...(base === undefined ? {} : { ifMatch: current.etag }),
    };
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  const cloud = isCloudBrain();
  const stored = await api.assets.lookup(
    { brainId, path: full, includeDownloadLink: cloud },
    options,
  );
  const { etag } = stored;
  if (etag === null) throw skillFileChanged();
  if (base !== undefined) {
    const current = await readStoredBytes(calls, cloud ? linkedAsset(stored) : { path: full });
    if (decodeWholeFileUtf8(current) !== base) throw skillFileChanged();
  }
  return { kind: 'asset', id: stored.id, ifMatch: etag };
}

async function replaceStoredSkillFile(
  { options, scope }: BrainSkillCalls,
  target: Extract<SkillSaveTarget, { kind: 'asset' }>,
  content: string,
  attempt: SkillFileAttempt | undefined,
): Promise<void> {
  const file = new Blob([content]);
  const replace = (signal?: AbortSignal) =>
    runUpload({
      client: cloudUploadClient,
      ...keyOf(attempt),
      source: {
        size: file.size,
        readPart: async ({ start, end }) =>
          new Uint8Array(await file.slice(start, end).arrayBuffer()),
      },
      request: {
        target: { kind: 'replace', assetId: target.id, ifMatch: target.ifMatch },
        size: file.size,
        contentType: '',
      },
      ...(signal === undefined ? {} : { signal }),
    });
  const replaying = attempt?.retry === 'replay';
  const outcome = await sendSkillWrite(attempt, () =>
    scope === undefined ? replace(options.signal) : sendWithinScope(scope, options.signal, replace),
  );
  if (outcome.kind === 'completed' || outcome.kind === 'deduped') return;
  if (outcome.kind === 'aborted') throw endedScopeInFlight();
  if (
    outcome.kind === 'refused' &&
    outcome.phase === 'complete' &&
    outcome.failure.kind === 'network'
  )
    throw outcome.failure.error;
  const neverCompleted = !replaying && outcome.kind === 'refused' && outcome.phase !== 'complete';
  if (neverCompleted && attempt !== undefined) attempt.retry = 'revalidate';
  if (
    outcome.kind === 'refused' &&
    outcome.failure.kind === 'problem' &&
    outcome.failure.problem.type === 'urn:openknowledge:error:sync-not-active'
  )
    throw new PageRefusal(409, 'sync-not-active', folderSyncPausedReason());
  const status =
    outcome.kind === 'refused' && 'status' in outcome.failure ? outcome.failure.status : 500;
  if (status === 412 || status === 409) throw skillFileChanged();
  const refusal = new PageRefusal(status, 'internal', `HTTP ${status}`);
  if (neverCompleted) return lookupNotSent(Promise.reject(refusal));
  throw refusal;
}

async function saveSkillFile(calls: BrainSkillCalls, save: SkillFileSave) {
  const { path, content, base, createOnly, fileAttempt } = save;
  const { api, brainId, options } = calls;
  const full = (await skillWritePath(calls, save, fileAttempt))(path);
  if (createOnly === true) {
    try {
      await sendSkillWrite(fileAttempt, () =>
        api.documents.create({ brainId, path: full, content, ...keyOf(fileAttempt) }, options),
      );
    } catch (error) {
      if (refusalOf(error)?.status !== 409) throw error;
      throw skillFileExists(path);
    }
    return { path };
  }
  const previous = fileAttempt?.save;
  const target =
    fileAttempt?.retry === 'replay' && previous !== undefined
      ? previous
      : await lookupNotSent(resolveSkillSave(calls, full, base));
  if (
    previous !== undefined &&
    (previous.kind !== target.kind ||
      previous.id !== target.id ||
      previous.ifMatch !== target.ifMatch)
  )
    throw skillFileChanged();
  if (fileAttempt !== undefined) fileAttempt.save = target;
  if (target.kind === 'asset') {
    await replaceStoredSkillFile(calls, target, content, fileAttempt);
    return { path };
  }
  try {
    await sendSkillWrite(fileAttempt, () =>
      api.documents.content.write(
        {
          brainId,
          documentId: target.id,
          content,
          mode: 'replace',
          ...keyOf(fileAttempt),
          ...(target.ifMatch === undefined ? {} : { ifMatch: target.ifMatch }),
        },
        options,
      ),
    );
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal?.status === 412 || (refusal?.status === 409 && refusal.data.reason === 'conflict'))
      throw skillFileChanged();
    throw error;
  }
  return { path };
}

async function storedFileAt(
  { api, brainId, options }: BrainSkillCalls,
  path: string,
): Promise<{ readonly kind: 'document' | 'asset'; readonly id: string } | undefined> {
  try {
    const document = await lookupNotSent(api.documents.lookup({ brainId, path }, options));
    return { kind: 'document', id: document.id };
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  const assetId = await lookupNotSent(listedIdAt(api, brainId, 'asset', path, options));
  return assetId === undefined ? undefined : { kind: 'asset', id: assetId };
}

async function deleteSkillFile(calls: BrainSkillCalls, copy: SkillFileRef) {
  const file = await storedFileAt(calls, (await skillWritePath(calls, copy))(copy.path));
  if (file === undefined) return { existed: false };
  const { api, brainId, options } = calls;
  try {
    if (file.kind === 'document')
      await api.documents.delete({ params: { brainId, documentId: file.id } }, options);
    else await api.assets.delete({ params: { brainId, assetId: file.id } }, options);
    return { existed: true };
  } catch (error) {
    if (!notFound(error)) throw error;
    return { existed: false };
  }
}

const MARKDOWN_REFERENCE = /^references\/.+\.mdx?$/i;

async function moveSkillFile(calls: BrainSkillCalls, move: SkillFileMove): Promise<MovedSkillFile> {
  const { from, to: typed, fileAttempt } = move;
  const within = await skillWritePath(calls, move, fileAttempt);
  let file = fileAttempt?.move;
  if (file === undefined || fileAttempt?.retry !== 'replay') {
    const source = await storedFileAt(calls, within(from));
    if (source === undefined) {
      const path = from;
      throw new PageRefusal(404, 'not-found', t`${path} is no longer in this skill`);
    }
    if (file !== undefined && (file.kind !== source.kind || file.id !== source.id))
      throw skillFileChanged();
    file = { ...source, path: within(typed) };
    if (fileAttempt !== undefined) fileAttempt.move = file;
  }
  const { kind, id, path } = file;
  const { api, brainId, options } = calls;
  const body = { path, ...keyOf(fileAttempt) };
  const stored = await sendSkillWrite(fileAttempt, async () =>
    kind === 'document'
      ? (await api.documents.move({ params: { brainId, documentId: id }, body }, options)).document
      : (await api.assets.move({ params: { brainId, assetId: id }, body }, options)).asset,
  );
  const name = stored.path.slice(stored.path.lastIndexOf('/') + 1);
  const to = `${typed.slice(0, typed.lastIndexOf('/') + 1)}${name}`;
  if (isCloudBrain()) return { from, to };
  return {
    from,
    to,
    ...(MARKDOWN_REFERENCE.test(from) ? { fromDocumentPath: within(from) } : {}),
    ...(MARKDOWN_REFERENCE.test(to) ? { toDocumentPath: within(to) } : {}),
  };
}

export function brainSkillOperations(calls: BrainSkillCalls): SkillOperations {
  const { api, brainId, options } = calls;
  const { skills } = api;
  const rename: SayingWhichCopy<typeof skills.rename, 'folderId'> = skills.rename;
  const duplicate: SayingWhichCopy<typeof skills.duplicate, 'folderId'> = skills.duplicate;
  return {
    list: async () =>
      storedSkillsList(
        await readEverySkill((cursor) =>
          skills.list({ brainId, ...nextPageQuery(cursor) }, options),
        ),
        'project',
      ),
    read: (name) => readBrainSkill(skills, { brainId, name, includeContent: true }, options),
    record: (name) => readBrainSkill(skills, { brainId, name }, options),
    folderOf: async (name) => {
      try {
        return skillFolder((await readBrainSkill(skills, { brainId, name }, options)).path);
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    create: ({ name, description }) =>
      skills.replace(
        { brainId, name, frontmatter: { name, description }, body: '', createOnly: true },
        options,
      ),
    rename: async (copy) => {
      const { name, toName } = copy;
      const folderId = await lookupNotSent(shownCopyFolderId(calls, copy));
      return rename({ brainId, name, toName, folderId }, options);
    },
    duplicate: async (copy) => {
      const { name, toName } = copy;
      const folderId = await lookupNotSent(shownCopyFolderId(calls, copy));
      return duplicate({ brainId, name, toName, folderId }, options);
    },
    delete: (shown) => deleteSkillCopy(calls, shown),
    moveToAgents: (name) => skills.moveToAgents({ brainId, name }, options),
    import: (input) => skills.import({ brainId, ...input }, options),
    reimport: (name) => skills.reimport({ params: { brainId, name } }, options),
    readFile: (file) => readSkillFile(calls, file),
    saveFile: (save) => saveSkillFile(calls, save),
    deleteFile: (file) => deleteSkillFile(calls, file),
    moveFile: (move) => moveSkillFile(calls, move),
  };
}
