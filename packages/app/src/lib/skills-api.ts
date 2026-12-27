import { externalSkillLivePath, skillScopeNameOf } from '@inkeep/openknowledge-core/constants/cc1';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core/frontmatter/record';
import {
  classifyPublicApiError,
  type PublicApiClient,
  type PublicApiErrorKind,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import type { SkillMoveFailureOutcome, SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import {
  interpretSkillMoveFailure,
  isSkillMoveRetainedDestinationCode,
  normalizeApiWarnings,
  SkillOriginSchema,
  SkillPluginIdentitySchema,
  SkillsListEntrySchema,
  SkillsListSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { SkillUserTargetEditorSchema } from '@inkeep/openknowledge-core/skill-targets/schema';
import type {
  CatalogSkill,
  SkillDiscover,
  SkillPreview,
  SkillsInstalledSuccess,
  SkillsSearchSuccess,
} from '@inkeep/openknowledge-core/skills-catalog/schema';
import {
  isReservedSkillName,
  type SkillUnservableReason,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { ownerOf } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { z } from 'zod';
import { renderEntityName, renderFilePath, renderShortNameList } from '@/components/entity-name';
import {
  BrainApiUnavailableError,
  callBrainApi,
  connectBrainApi,
  requirePublicApiClient,
} from '@/lib/brain-api-support';
import {
  lookupNotSent,
  orReconnect,
  PageRefusal,
  type Refusal,
  readFailureText,
  refusalOf,
  refusalText,
} from '@/lib/brain-call-failure';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { skillFolder } from '@/lib/brain-skill-answers';
import { cloudActionOfflineCopy, isCloudBrain } from '@/lib/cloud-connection-copy';
import {
  cloudLoadErrorMessage,
  isCloudNetworkError,
  isCloudOutOfReach,
} from '@/lib/cloud-network-error';
import { deviceDetectedSkills, deviceSkills } from '@/lib/device-skills';
import { emitSkillsChanged } from '@/lib/documents-events';
import { resolveErrorMessage } from '@/lib/error-state';
import { nextPageQuery, readEveryPage } from '@/lib/list-pages';
import { connectLocalApi } from '@/lib/local-api-client';
import { messageText, namedMessage } from '@/lib/named-message';
import { appliedBeforeFailing } from '@/lib/parse-api-error';
import {
  type BrainRequestScope,
  connectPublicApi,
  type ScopeCut,
  scopeCutOf,
  sendWithinScope,
  takeBrainRequestScope,
} from '@/lib/public-api-client';
import {
  publicApiCall,
  refusedAfterFailedOpen,
  refusedWhileOpening,
  thrownWriteMayHaveApplied,
  writeOutcomeUnknown,
} from '@/lib/public-api-failure';
import { clientOutdatedGuidance, unconfirmedSkillChangeGuidance } from '@/lib/public-api-guidance';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { statusMayClearByWaiting } from '@/lib/server-info-read';
import { hasServerSkillMoves } from '@/lib/server-skill-moves';
import {
  type MovedSkillFile,
  type SkillFileAttempt,
  type SkillFileMove,
  type SkillFileRef,
  type SkillFileSave,
  type SkillFileText,
  type SkillImport,
  skillsIn,
} from '@/lib/skill-operations';
import { skillScopeLabel } from '@/lib/skill-scope';
import { skillUnservableReasonText } from '@/lib/skill-unservable-reason';
import {
  readSkillUpload,
  type SkillUploadBundle,
  type SkillUploadRefusal,
} from '@/lib/skill-upload-bundle';
import { isNoticeActive, type ToastId, toast, toastId } from '@/lib/toast';

const recordedOrNull = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? null);

export const SkillsListResponseSchema = z.object({
  ...SkillsListSuccessSchema.shape,
  skills: z.array(
    z.object({
      ...SkillsListEntrySchema.shape,
      unservableReason: z
        .custom<SkillUnservableReason>((value) => typeof value === 'string' && value !== '')
        .optional(),
      origin: z
        .object({
          ...SkillOriginSchema.shape,
          publisher: recordedOrNull(z.string()),
          skill: recordedOrNull(z.string()),
          autoUpdate: recordedOrNull(z.boolean()),
        })
        .optional(),
      plugin: z
        .object({ ...SkillPluginIdentitySchema.shape, url: recordedOrNull(z.string()) })
        .optional(),
    }),
  ),
});

function skillLinkRefusalText({ type }: Refusal): string | undefined {
  if (type === 'path-escape') return t`A link can only point to something inside this brain.`;
  if (type === 'symlink-loop') return t`That link would loop back on itself.`;
  return undefined;
}

interface FailedWrite {
  ok: false;
  error: string;
  unconfirmed?: true;
  cut?: ScopeCut;
}

type WriteResult<T> = ({ ok: true } & T) | FailedWrite;

function cutOf(error: unknown): { cut?: ScopeCut } {
  const cut = scopeCutOf(error);
  return cut === null ? {} : { cut };
}

function localServerMissing(): { ok: false; error: string } {
  return { ok: false, error: t`This action is unavailable on this server` };
}

function connectLocalSkills(scope?: BrainRequestScope) {
  return connectLocalApi({
    validation: 'except-outputs',
    ...(scope === undefined ? {} : { scope }),
  });
}

function thrownText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedRead(error: unknown): { ok: false; error: string } {
  return { ok: false, error: readFailureText(error) };
}

function answerLost(error: unknown, refusal = refusalOf(error)): boolean {
  if (scopeCutOf(error) !== null) return false;
  return refusal === undefined ? thrownWriteMayHaveApplied(error) : writeOutcomeUnknown(refusal);
}

export function skillWriteMayHaveApplied(error: unknown): boolean {
  const refusal = refusalOf(error);
  return answerLost(error, refusal) || appliedBeforeFailing(refusal?.data);
}

function failedWrite(error: unknown): FailedWrite {
  const refusal = refusalOf(error);
  if (skillWriteMayHaveApplied(error)) emitSkillsChanged();
  return {
    ok: false,
    error:
      refusal === undefined
        ? resolveErrorMessage(error, String(error))
        : (nameHeldElsewhere(refusal) ?? refusalText(refusal)),
    ...(answerLost(error, refusal) ? { unconfirmed: true } : {}),
    ...cutOf(error),
  };
}

function warningTexts(warnings: readonly { readonly detail: string }[] = []): string[] {
  return warnings.map(({ detail }) => detail);
}

async function readRegistry<T extends object>(
  read: (registry: PublicApiClient['skillRegistry']) => Promise<T>,
): Promise<WriteResult<T>> {
  try {
    const { skillRegistry } = await orReconnect(() =>
      requirePublicApiClient(() => connectPublicApi({ validation: 'except-outputs' })),
    );
    return { ok: true, ...(await read(skillRegistry)) };
  } catch (error) {
    return failedRead(error);
  }
}

export const SKILL_SEARCH_LIMIT = 50;

export async function searchSkills(query: string): Promise<WriteResult<SkillsSearchSuccess>> {
  const q = query.trim();
  if (q.length < 2) return { ok: true, items: [], backend: 'skills.sh', degraded: false };
  return readRegistry(async (registry) => {
    const { items, degraded } = await registry.search({ query: q, limit: SKILL_SEARCH_LIMIT });
    return {
      items: items.map((row) => ({
        ...row,
        id: `${row.source}/${row.name}`,
        description: row.description ?? '',
        publisher: ownerOf(row.source),
      })),
      backend: degraded ? 'github_fallback' : 'skills.sh',
      degraded,
    };
  });
}

export type SkillCard = PublicApiOutputs['skillRegistry']['get'];

export function fetchSkillDetail({
  source,
  name,
}: {
  source: string;
  name: string;
}): Promise<WriteResult<SkillCard>> {
  return readRegistry((registry) => registry.get({ source, name }));
}

export async function fetchSkillPreview(
  input: { source: string; name: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillPreview>> {
  const { source, name } = input;
  if (source.startsWith('/') || /^[A-Za-z]:[\\/]/.test(source))
    return { ok: false, error: t`This action is unavailable on this server` };
  return readRegistry(async (registry) => {
    const skill = await registry.get({ source, name, includeContent: true }, { signal });
    const [skillMd, ...files] = skill.files ?? [];
    const text = skillMd?.text ?? '';
    const frontmatter = parseFrontmatterRecord(text) ?? {};
    return {
      name: typeof frontmatter.name === 'string' ? frontmatter.name : name,
      description:
        typeof frontmatter.description === 'string' ? frontmatter.description : skill.description,
      skillMd: text,
      files: files.map((file) => ({ relPath: file.path, content: file.text })),
    };
  });
}

export async function fetchDetectedSkillPreview(
  input: { scope: SkillScope; source: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillPreview>> {
  try {
    const detected =
      input.scope === 'global'
        ? deviceDetectedSkills()
        : hasServerSkillMoves()
          ? (await connectLocalSkills())?.detectedSkills
          : undefined;
    if (detected == null) return { ok: false, error: t`This action is unavailable on this server` };
    const options = signal ? { signal } : {};
    const { items } = await readEveryPage((cursor) =>
      detected.list(nextPageQuery(cursor), options),
    );
    const item = items.find((skill) => skill.path === input.source);
    if (item === undefined) {
      const device = input.scope === 'global' ? deviceSkills() : null;
      const listed =
        device == null
          ? undefined
          : await readEveryPage((cursor) => device.list(nextPageQuery(cursor), options));
      const copy = listed?.items
        .flatMap((skill) => skill.forks.map((fork) => ({ name: skill.name, fork })))
        .find(({ fork }) => fork.path === input.source);
      if (copy === undefined) return { ok: false, error: t`This skill is no longer detected.` };
      const file = await detected.files.get({ skillPath: input.source, path: 'SKILL.md' }, options);
      return {
        ok: true,
        name: copy.name,
        description: copy.fork.description ?? '',
        skillMd: file.text ?? '',
        files: [],
      };
    }
    const [skillMd, ...files] = await Promise.all(
      ['SKILL.md', ...item.filePaths.filter((path) => path !== 'SKILL.md')].map((path) =>
        detected.files.get({ skillPath: item.path, path }, options),
      ),
    );
    return {
      ok: true,
      name: item.name,
      description: item.description,
      skillMd: skillMd?.text ?? '',
      files: files.map((file) => ({ relPath: file.path, content: file.text })),
      ...(item.plugin === null
        ? {}
        : {
            plugin: {
              provider: item.plugin.provider,
              plugin: item.plugin.name,
              version: null,
              marketplace: item.plugin.marketplace,
              repositoryUrl: item.plugin.url,
            },
          }),
    };
  } catch (err) {
    return { ok: false, error: cloudLoadErrorMessage(err, thrownText(err)) };
  }
}

export async function resolveGlobalSkillFork(input: {
  name: string;
  keep: string;
}): Promise<WriteResult<{ warnings: string[] }>> {
  const device = deviceSkills();
  const editor = SkillUserTargetEditorSchema.safeParse(input.keep);
  if (device === null || (input.keep !== 'agents' && !editor.success))
    return { ok: false, error: t`This action is unavailable on this server` };
  try {
    const { warnings = [] } = await device.resolveFork({
      name: input.name,
      keep: editor.success ? editor.data : 'agents',
    });
    emitSkillsChanged();
    return { ok: true, warnings: warnings.map((warning) => warning.detail) };
  } catch (err) {
    return { ...failedWrite(err), error: resolveErrorMessage(err, String(err)) };
  }
}

export async function fetchInstalledSkillPreview(
  input: { scope: SkillScope; name: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillPreview>> {
  try {
    const skills = await skillsIn(input.scope, { signal });
    const { name, description, files = [] } = await skills.read(input.name);
    return {
      ok: true,
      name,
      description: description || null,
      skillMd: files.find((file) => file.path === 'SKILL.md')?.text ?? '',
      files: files
        .filter((file) => file.path !== 'SKILL.md')
        .map((file) => ({ relPath: file.path, content: file.text })),
    };
  } catch (error) {
    return failedRead(error);
  }
}

export async function resolveSkillRef(
  input: { ref: string; scope: SkillScope },
  signal?: AbortSignal,
): Promise<
  WriteResult<{ kind: 'none' } | { kind: 'local'; scope: SkillScope; name: string; dir: string }>
> {
  const { ref: name } = input;
  const scopes: readonly SkillScope[] =
    input.scope === 'global' ? ['global', 'project'] : ['project'];
  try {
    for (const scope of scopes) {
      const dir = await (await skillsIn(scope, { signal })).folderOf(name);
      if (dir !== null) return { ok: true, kind: 'local', scope, name, dir };
    }
    return { ok: true, kind: 'none' };
  } catch (error) {
    return failedRead(error);
  }
}

export async function discoverSkillsInSource(
  source: string,
  signal?: AbortSignal,
): Promise<WriteResult<SkillDiscover>> {
  return readRegistry(async (registry) => ({
    skills: (await registry.discover({ source }, { signal })).items,
  }));
}

type DetectedSkill = Awaited<
  ReturnType<NonNullable<ReturnType<typeof deviceDetectedSkills>>['list']>
>['items'][number];

function detectedCatalogSkill(item: DetectedSkill, scope: SkillScope): CatalogSkill {
  return {
    name: item.name,
    description: item.description ?? '',
    files: {
      skillMd: `${item.path}/SKILL.md`,
      scripts: [],
      references: item.filePaths
        .filter((file) => file !== 'SKILL.md')
        .map((file) => `${item.path}/${file}`),
    },
    sourceHarness: item.hosts[0] ?? '',
    sourceHarnesses: item.hosts,
    home: item.path,
    provenance: {
      scope: scope === 'global' ? 'user' : 'project',
      ...(item.plugin === null
        ? {}
        : {
            plugin: item.plugin.name,
            marketplace: item.plugin.marketplace,
            pluginProvider: item.plugin.provider,
            ...(item.plugin.url === null ? {} : { repositoryUrl: item.plugin.url }),
          }),
    },
    inert: { commands: false, hooks: false, mcp: false },
    ...(scope === 'project' && item.outsideBrain ? { outsideProject: true } : {}),
  };
}

async function listBrainDetectedSkills(): Promise<CatalogSkill[]> {
  const api = await connectLocalSkills();
  if (api === undefined) return [];
  try {
    const { items } = await readEveryPage((cursor) =>
      api.detectedSkills.list(nextPageQuery(cursor)),
    );
    return items.map((item) => detectedCatalogSkill(item, 'project'));
  } catch (err) {
    console.warn('[skills] the brain detected skills could not be listed:', err);
    return [];
  }
}

export async function listDetectedSkills(): Promise<WriteResult<SkillsInstalledSuccess>> {
  const device = deviceDetectedSkills();
  try {
    const [brain, global] = await Promise.all([
      listBrainDetectedSkills(),
      device === null
        ? { items: [] }
        : readEveryPage((cursor) => device.list(nextPageQuery(cursor))),
    ]);
    return {
      ok: true,
      skills: [...brain, ...global.items.map((item) => detectedCatalogSkill(item, 'global'))],
      packs: [],
    };
  } catch (err) {
    return { ok: false, error: cloudLoadErrorMessage(err, thrownText(err)) };
  }
}

export type EditExternalSkillResult =
  | { ok: true; documentPath: string }
  | { ok: false; error: string; excludedFromProject?: true };

export async function editExternalSkill(input: {
  name: string;
  home: string;
}): Promise<EditExternalSkillResult> {
  try {
    const api = await connectLocalSkills();
    if (api === undefined) return localServerMissing();
    const opened = await api.skills.openExternal({ name: input.name, path: input.home });
    const path = readField(opened, 'path');
    const id = readField(opened, 'id');
    if (typeof path !== 'string' || (id !== null && typeof id !== 'string')) {
      return { ok: false, error: t`Server returned a malformed response.` };
    }
    return {
      ok: true,
      documentPath: id === null ? externalSkillLivePath(input.name) : path,
    };
  } catch (err) {
    const error = resolveErrorMessage(err, String(err));
    return classifyPublicApiError(err).cause === 'EXCLUDED_FROM_BRAIN'
      ? { ok: false, error, excludedFromProject: true }
      : { ok: false, error };
  }
}

export async function createSkill(input: {
  scope: SkillScope;
  name: string;
  description: string;
}): Promise<WriteResult<{ path: string }> & { exists?: true }> {
  try {
    const { path } = await (await skillsIn(input.scope)).create(input);
    emitSkillsChanged();
    return { ok: true, path };
  } catch (error) {
    if (!isNameTaken(error)) return failedWrite(error);
    emitSkillsChanged();
    return { ...failedWrite(error), exists: true };
  }
}

const SEVERAL_SKILLS = /^Source has multiple skills; pass `skill` to choose one\. (.+)$/;

export async function importSkill(
  { scope, ...bundle }: SkillImport & { readonly scope: SkillScope },
  requestScope?: BrainRequestScope,
): Promise<
  | {
      ok: true;
      name: string;
      path?: string;
      alreadyImported: boolean;
      warnings: string[];
    }
  | (FailedWrite & {
      status?: number;
      heldElsewhere?: true;
      choices?: readonly string[];
    })
> {
  try {
    const skills = await skillsIn(scope, { requestScope });
    const { name, path, outcome, warnings } = await skills.import(bundle);
    emitSkillsChanged();
    const alreadyImported = outcome === 'unchanged';
    return {
      ok: true,
      name,
      ...(alreadyImported ? {} : { path }),
      alreadyImported,
      warnings: warningTexts(warnings),
    };
  } catch (error) {
    const failed = failedWrite(error);
    const invalid = /^Invalid skill bundle\. (\S+)$/.exec(failed.error)?.[1];
    const reasonText = invalid === undefined ? undefined : skillUnservableReasonText(invalid);
    const refusal = refusalOf(error);
    const choices = SEVERAL_SKILLS.exec(failed.error)?.[1]?.split(', ');
    return {
      ...failed,
      ...(reasonText === undefined ? {} : { error: t`Invalid skill bundle: ${reasonText}` }),
      ...(refusal === undefined ? {} : { status: refusal.status }),
      ...(refusal !== undefined && nameHeldElsewhere(refusal) !== undefined
        ? { heldElsewhere: true as const }
        : {}),
      ...(choices === undefined ? {} : { choices }),
    };
  }
}

const REQUEST_WIDE_FAILURES: ReadonlySet<PublicApiErrorKind> = new Set([
  'unauthorized',
  'forbidden',
  'rate-limited',
  'unavailable',
  'storage-full',
  'client-outdated',
]);

interface SkillRow<Status extends string> {
  readonly requested: string;
  readonly status: Status | 'failed' | 'unconfirmed';
  readonly error?: string;
  readonly warnings: readonly string[];
}

async function sendEach<Status extends string>(
  names: Iterable<string>,
  send: (name: string) => Promise<Pick<SkillRow<Status>, 'status' | 'warnings'>>,
): Promise<SkillRow<Status>[]> {
  const rows: SkillRow<Status>[] = [];
  let stoppedAt: { readonly skill: string; readonly reason: string | undefined } | undefined;
  for (const requested of names) {
    if (stoppedAt !== undefined) {
      const { skill: failedSkill, reason } = stoppedAt;
      const error =
        reason === undefined
          ? t`Not attempted, because the change to ${failedSkill} couldn't be confirmed.`
          : t`Not attempted after ${failedSkill} failed: ${reason}`;
      rows.push({ requested, status: 'failed', error, warnings: [] });
      continue;
    }
    try {
      rows.push({ requested, ...(await send(requested)) });
    } catch (error) {
      const failed = failedWrite(error);
      const reason = failed.unconfirmed ? undefined : failed.error;
      const status = failed.unconfirmed ? 'unconfirmed' : 'failed';
      rows.push({ requested, status, error: reason, warnings: [] });
      if (
        refusalOf(error) === undefined ||
        REQUEST_WIDE_FAILURES.has(classifyPublicApiError(error).kind)
      )
        stoppedAt = { skill: requested, reason };
    }
  }
  return rows;
}

export async function importSkillsBulk(
  input: { source: string; skills: string[]; scope: SkillScope },
  requestScope?: BrainRequestScope,
) {
  const { source } = input;
  try {
    const skills = await skillsIn(input.scope, { requestScope });
    const results = await sendEach<'imported'>(input.skills, async (skill) => {
      const { warnings } = await skills.import({ source, skill });
      return { status: 'imported', warnings: warningTexts(warnings) };
    });
    emitSkillsChanged();
    const count = (wanted: (typeof results)[number]['status']) =>
      results.filter(({ status }) => status === wanted).length;
    return { ok: true as const, results, imported: count('imported'), failed: count('failed') };
  } catch (error) {
    return failedWrite(error);
  }
}

const UPLOAD_REFUSAL_TEXT = {
  empty: () => t`No files uploaded.`,
  invalid_archive: () => t`Invalid or unsafe archive.`,
  too_large: () => t`The upload exceeds the size limits.`,
  unsafe_path: () => t`Unsafe file path in upload.`,
  no_skill: () => t`No SKILL.md found in the upload.`,
  multiple_skills: () => t`Upload contains multiple skills; upload one at a time.`,
  invalid_name: () => t`Invalid skill name.`,
} satisfies Record<SkillUploadRefusal, () => string>;

export async function uploadSkill(
  files: readonly File[],
  scope: SkillScope,
): Promise<
  WriteResult<{
    name: string;
    path?: string;
    alreadyImported: boolean;
    warnings: string[];
  }>
> {
  let bundle: SkillUploadBundle;
  try {
    bundle = await readSkillUpload(files);
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
  if (!bundle.ok) return { ok: false, error: UPLOAD_REFUSAL_TEXT[bundle.reason]() };
  const { name, label } = bundle;
  const imported = await importSkill({
    source: `upload:${label}`,
    skill: name,
    scope,
    files: bundle.files,
    ...(bundle.companions.length > 0 ? { companions: bundle.companions } : {}),
  });
  if (imported.ok || imported.unconfirmed) return imported;
  return {
    ok: false,
    error:
      imported.status === 409 && scope !== 'global'
        ? t`A skill named ${name} already exists in this brain. Delete it in the Skills sidebar, or rename the skill in the bundle and upload again.`
        : imported.error,
  };
}

function nextCopyName(base: string, existing: ReadonlySet<string>): string {
  const first = `${base}-copy`;
  if (!existing.has(first)) return first;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-copy-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-copy-${existing.size + 1}`;
}

export async function duplicateSkill(input: {
  scope: SkillScope;
  name: string;
  host: string | undefined;
  existingNames: ReadonlySet<string>;
}): Promise<WriteResult<{ name: string; path: string }>> {
  try {
    const { name, host } = input;
    const toName = nextCopyName(name, input.existingNames);
    const copy = await (await skillsIn(input.scope)).duplicate({ name, host, toName });
    emitSkillsChanged();
    return { ok: true, name: copy.name, path: copy.path };
  } catch (error) {
    return failedWrite(error);
  }
}

export type MoveSkillScopeResult =
  | {
      ok: true;
      scope: SkillScope;
      path?: string;
      droppedLocations: string[];
      warnings?: string[];
    }
  | {
      ok: false;
      error: string;
      outcome: SkillMoveFailureOutcome;
      droppedLocations: string[];
      unconfirmed?: true;
      cut?: ScopeCut;
    };

export function skillMoveMayHaveApplied(result: MoveSkillScopeResult): boolean {
  if (result.ok) return false;
  if (result.cut === 'in-flight') return true;
  const { outcome } = result;
  if (outcome.kind === 'coherent' && outcome.moveState === 'partially_applied') return true;
  if (result.cut === 'not-sent') return false;
  return !(outcome.kind === 'coherent' && outcome.moveState === 'nothing_written');
}

function skillMoveRetainedToastId(toScope: SkillScope, name: string): ToastId {
  return toastId(`skill-move-retained:${toScope}:${name}`);
}

function skillMoveRetainedBatchToastId(toScope: SkillScope): ToastId {
  return toastId(`skill-move-retained-batch:${toScope}`);
}

interface RetainedBatch {
  readonly destinations: Map<string, 'redundant' | 'uncertain'>;
  readonly title: ReactElement;
}

const retainedBatches = new Map<SkillScope, RetainedBatch>();

registerBrainScopeReset(() => {
  retainedBatches.delete('project');
});

function clearSkillMoveRetained(scope: SkillScope, name: string): void {
  toast.clear(skillMoveRetainedToastId(scope, name));
  const batch = retainedBatches.get(scope);
  if (!batch?.destinations.delete(name)) return;
  const id = skillMoveRetainedBatchToastId(scope);
  if (batch.destinations.size === 0) {
    retainedBatches.delete(scope);
    toast.clear(id);
  } else if (isNoticeActive(id)) {
    toast.show(retainedBatchNotice(scope, batch));
  }
}

function skillMoveRetentionClass(
  outcome: SkillMoveFailureOutcome,
): 'none' | 'redundant' | 'uncertain' {
  if (outcome.kind === 'unverified') return 'uncertain';
  const retained =
    outcome.moveState !== undefined && isSkillMoveRetainedDestinationCode(outcome.moveState);
  if (!retained && outcome.retentionLedger === undefined) return 'none';
  if (outcome.retentionLedger !== undefined) return 'uncertain';
  return outcome.sourceState === 'intact' ? 'redundant' : 'uncertain';
}

interface RetainedSkillMoveNotice {
  readonly description: ReactElement;
  readonly id: ToastId;
  readonly scope: 'brain' | undefined;
  readonly lifetime: { readonly kind: 'until-closed' };
}

export function skillMoveRetainedCopyToast(input: {
  outcome: SkillMoveFailureOutcome;
  name: string;
  toScope: SkillScope;
}): RetainedSkillMoveNotice | undefined {
  const { outcome, name, toScope } = input;
  const retention = skillMoveRetentionClass(outcome);
  if (retention === 'none') return undefined;
  const id = skillMoveRetainedToastId(toScope, name);
  const scope = toScope === 'project' ? 'brain' : undefined;
  const scopeLabel = renderLocalizedMessage(skillScopeLabel[toScope]);
  const skillName = renderEntityName(name);
  if (outcome.kind === 'unverified') {
    const names = skillName;
    return {
      description: renderLocalizedMessage(
        msg({
          message:
            "A copy may remain in {scopeLabel} for: {names}. Don't delete anything there before comparing it with the original: it may hold the only copy of files a failed move already removed.",
        }),
        { scopeLabel, names },
      ),
      id,
      scope,
      lifetime: { kind: 'until-closed' },
    };
  }
  if (outcome.retentionLedger !== undefined) {
    return {
      description: renderLocalizedMessage(
        msg({
          message:
            "Something named {name} is already in {scopeLabel}, and the server couldn't confirm what it is. An earlier failed move may have kept it there on purpose: compare it with the original before you delete or replace it.",
        }),
        { name: skillName, scopeLabel },
      ),
      id,
      scope,
      lifetime: { kind: 'until-closed' },
    };
  }
  const description =
    retention === 'redundant'
      ? renderLocalizedMessage(
          msg({
            message:
              'The copy of {name} kept in {scopeLabel} is a redundant duplicate: the original was verified unchanged. Remove that copy, then retry the move.',
          }),
          { name: skillName, scopeLabel },
        )
      : renderLocalizedMessage(
          msg({
            message:
              "A copy of {name} was kept in {scopeLabel} on purpose. Don't delete it before comparing it with the original: it may hold the only copy of files the failed move already removed.",
          }),
          { name: skillName, scopeLabel },
        );
  return { description, id, scope, lifetime: { kind: 'until-closed' } };
}

export function skillMoveBatchTitle(moved: number, total: number, toScope: SkillScope) {
  return renderLocalizedMessage(
    msg({ message: 'Moved {moved} of {total} skills to {scopeLabel}' }),
    { moved, total, scopeLabel: renderLocalizedMessage(skillScopeLabel[toScope]) },
  );
}

export function skillMoveRetainedBatchToast(input: {
  failures: readonly { name: string; outcome: SkillMoveFailureOutcome }[];
  moved: number;
  total: number;
  toScope: SkillScope;
}) {
  const { failures, moved, total, toScope } = input;
  const left = failures.flatMap(({ name, outcome }) => {
    const retention = skillMoveRetentionClass(outcome);
    return retention === 'none' ? [] : [[name, retention] as const];
  });
  if (left.length === 0) return undefined;
  const earlier = isNoticeActive(skillMoveRetainedBatchToastId(toScope))
    ? (retainedBatches.get(toScope)?.destinations ?? [])
    : [];
  const destinations: RetainedBatch['destinations'] = new Map();
  for (const [name, retention] of [...left, ...earlier])
    if (destinations.get(name) !== 'uncertain') destinations.set(name, retention);
  const title = skillMoveBatchTitle(moved, total, toScope);
  const batch = { title, destinations };
  retainedBatches.set(toScope, batch);
  return retainedBatchNotice(toScope, batch);
}

function retainedBatchNotice(toScope: SkillScope, { title, destinations }: RetainedBatch) {
  const scopeLabel = renderLocalizedMessage(skillScopeLabel[toScope]);
  const names = renderShortNameList([...destinations.keys()]);
  const description = [...destinations.values()].includes('uncertain')
    ? renderLocalizedMessage(
        msg({
          message:
            "A copy may remain in {scopeLabel} for: {names}. Don't delete anything there before comparing it with the original: it may hold the only copy of files a failed move already removed.",
        }),
        { scopeLabel, names },
      )
    : renderLocalizedMessage(
        msg({
          message:
            'A redundant copy was kept in {scopeLabel} for: {names}. Each original was verified unchanged, so remove those copies and retry the move.',
        }),
        { scopeLabel, names },
      );
  return {
    title,
    description,
    tone: 'warning',
    scope: toScope === 'project' ? 'brain' : undefined,
    id: skillMoveRetainedBatchToastId(toScope),
    lifetime: { kind: 'until-closed' },
  } as const;
}

function readField(body: unknown, key: string): unknown {
  return body === null || typeof body !== 'object'
    ? undefined
    : (body as Record<string, unknown>)[key];
}

function nameHeldElsewhere({ type, data: { path } }: Refusal): string | undefined {
  if (type !== 'document-already-exists') return undefined;
  if (typeof path !== 'string' || !path.startsWith('~/')) return undefined;
  return t`The name is taken by ${path}. That file leads to another place, so it isn't listed in Skills.`;
}

function isNameTaken(error: unknown): boolean {
  const refusal = refusalOf(error);
  return (
    refusal?.status === 409 &&
    nameHeldElsewhere(refusal) === undefined &&
    (refusal.type === 'document-already-exists' || refusal.type === 'name-collision')
  );
}

function writeRefusalDescription(error: unknown, refusal: Refusal): string | undefined {
  const { status, type, message, data } = refusal;
  if (type === 'client-outdated') return clientOutdatedGuidance();
  const held = nameHeldElsewhere(refusal);
  if (held !== undefined) return held;
  if (error instanceof PageRefusal && (type === 'concurrent-operation' || type === 'skill-forked'))
    return message;
  if (status === 403 && type === 'forbidden')
    return t`You don't have permission to change skills here.`;
  if (refusedAfterFailedOpen(error) || refusedWhileOpening(error)) return message;
  if (data.retryable === false) return undefined;
  if (statusMayClearByWaiting(status)) return t`Try again.`;
  return undefined;
}

function unansweredWrite(err: unknown): string {
  if (err instanceof Error && err.cause instanceof BrainApiUnavailableError)
    return cloudActionOfflineCopy();
  return isCloudOutOfReach(err) ? cloudActionOfflineCopy() : t`Try again.`;
}

function firstRenamedFolder({ data }: Refusal): string | undefined {
  const renamed = data.renamedPaths ?? data.renamed;
  const folder = Array.isArray(renamed) ? readField(renamed[0], 'toPath') : undefined;
  return typeof folder === 'string' ? folder : undefined;
}

function parseDroppedLocations(body: unknown): string[] {
  const value = readField(body, 'droppedLocations');
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function moveCopyRemoved(err: unknown): unknown {
  const data = readField(err, 'data');
  const sent = readField(data, 'copyRemoved');
  if (sent !== undefined) return sent;
  if (readField(data, 'committed') === false) return true;
  const failure = classifyPublicApiError(err);
  return failure.source === 'api' && failure.defined && failure.status < 500 ? true : undefined;
}

function scopeMove(name: string, fromScope: SkillScope, toScope: SkillScope) {
  return { name, fromScope: skillScopeNameOf(fromScope), toScope: skillScopeNameOf(toScope) };
}

async function moveDeviceSkillScope(
  name: string,
  fromScope: SkillScope,
  toScope: SkillScope,
  requestScope: BrainRequestScope,
): Promise<MoveSkillScopeResult> {
  const device = deviceSkills();
  const { brain } = requestScope;
  if (device === null || brain === null || brain.kind === 'lone-file')
    return { ...localServerMissing(), outcome: { kind: 'coherent' }, droppedLocations: [] };
  const { brainId } = brain.brain;
  try {
    const { path, warnings = [] } = await sendWithinScope(requestScope, null, (signal) =>
      device.moveScope({ ...scopeMove(name, fromScope, toScope), brainId }, { signal }),
    );
    return {
      ok: true,
      scope: toScope,
      path: path.replace(/\/SKILL\.md$/, ''),
      droppedLocations: [],
      ...(warnings.length > 0 ? { warnings: warnings.map(({ detail }) => detail) } : {}),
    };
  } catch (err) {
    const copyRemoved = moveCopyRemoved(err);
    const displayName = escapeNameForDisplay(name);
    const error = resolveErrorMessage(err, String(err));
    return {
      ...(answerLost(err) ? { unconfirmed: true } : {}),
      ...cutOf(err),
      ok: false,
      error:
        copyRemoved === false
          ? t`The move may be partially applied. Check both places for ${displayName}. ${error}`
          : error,
      outcome: {
        kind: 'coherent',
        ...(typeof copyRemoved === 'boolean'
          ? { moveState: copyRemoved ? 'nothing_written' : 'partially_applied' }
          : {}),
      },
      droppedLocations: [],
    };
  }
}

export async function moveSkillScope(
  input: {
    name: string;
    fromScope: SkillScope;
    toScope: SkillScope;
  },
  requestScope: BrainRequestScope = takeBrainRequestScope(),
): Promise<MoveSkillScopeResult> {
  const { name, fromScope, toScope } = input;
  if (fromScope === toScope) return { ok: true, scope: toScope, droppedLocations: [] };
  if (!hasServerSkillMoves()) {
    try {
      const moved = await moveDeviceSkillScope(name, fromScope, toScope, requestScope);
      if (moved.ok) clearSkillMoveRetained(toScope, name);
      return moved;
    } finally {
      emitSkillsChanged();
    }
  }
  try {
    const api = await connectLocalSkills(requestScope);
    if (api === undefined) {
      return { ...localServerMissing(), outcome: { kind: 'coherent' }, droppedLocations: [] };
    }
    const payload: unknown = await api.skills.moveScope(scopeMove(name, fromScope, toScope));
    const path = readField(payload, 'path');
    const sent = readField(payload, 'warnings');
    const warnings = normalizeApiWarnings(
      Array.isArray(sent) ? sent.map((warning) => readField(warning, 'detail')) : sent,
    );
    clearSkillMoveRetained(toScope, name);
    return {
      ok: true,
      scope: toScope,
      ...(typeof path === 'string' ? { path } : {}),
      droppedLocations: parseDroppedLocations(payload),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    const failure = readField(err, 'data');
    const detail = readField(failure, 'detail');
    const message = resolveErrorMessage(err, String(err));
    return {
      ...(answerLost(err) ? { unconfirmed: true } : {}),
      ...cutOf(err),
      ok: false,
      error:
        typeof detail === 'string' && detail.length > 0 && !/^[A-Z][A-Z0-9_]*$/.test(detail)
          ? `${message} ${detail}`
          : message,
      outcome: interpretSkillMoveFailure(failure),
      droppedLocations: parseDroppedLocations(failure),
    };
  } finally {
    emitSkillsChanged();
  }
}

export async function moveSkill(
  input: {
    scope: SkillScope;
    fromName: string;
    toName: string;
    host: string | undefined;
  },
  requestScope?: BrainRequestScope,
): Promise<
  | { ok: true; outcome: 'renamed'; committed: boolean; warnings: string[]; to?: string }
  | { ok: true; outcome: 'unfinished'; noticeTitle: ReactElement; warnings: string[]; to?: string }
  | { ok: false; unconfirmed: true; error: string }
  | {
      ok: false;
      unconfirmed?: undefined;
      error: string;
      noticeTitle: ReactElement;
      noticeDescription?: string;
    }
> {
  const projectRequestScope = input.scope === 'project' ? requestScope : undefined;
  const reservedDestination =
    (input.scope === 'global' || isCloudBrain()) && isReservedSkillName(input.toName);
  const outcome = (descriptor: MessageDescriptor, description?: string) => {
    const message = namedMessage(descriptor, { oldName: input.fromName, newName: input.toName });
    const title = messageText(message);
    return {
      ok: false as const,
      error: description === undefined ? title : `${title} ${description}`,
      noticeTitle: message.rich,
      ...(description === undefined ? {} : { noticeDescription: description }),
    };
  };
  const refused = (reason?: string) =>
    outcome(msg({ message: "Couldn't rename {oldName} to {newName}." }), reason);
  try {
    const skills = await skillsIn(input.scope, { requestScope: projectRequestScope });
    const { path, warnings } = await skills.rename({
      name: input.fromName,
      host: input.host,
      toName: input.toName,
    });
    if (!projectRequestScope?.signal.aborted) emitSkillsChanged();
    return {
      ok: true,
      outcome: 'renamed',
      committed: true,
      warnings: warningTexts(warnings),
      to: skillFolder(path),
    };
  } catch (err) {
    const refusal = refusalOf(err);
    if (refusal === undefined) console.warn('[skill-rename] the rename request failed', err);
    if (answerLost(err, refusal)) {
      emitSkillsChanged();
      return { ok: false, unconfirmed: true, error: unconfirmedSkillChangeGuidance() };
    }
    if (refusal === undefined) {
      return refused(unansweredWrite(err));
    }
    const { status, type, data } = refusal;
    if (data.committed === true) {
      const kept = data.kept ?? data.stranded;
      if (!projectRequestScope?.signal.aborted) emitSkillsChanged();
      if (Array.isArray(kept) && kept.length > 0)
        return outcome(
          msg({
            message:
              'Only some copies of {oldName} were renamed to {newName}. The others kept the old name.',
          }),
        );
      const to = firstRenamedFolder(refusal);
      return {
        ok: true,
        outcome: 'unfinished',
        warnings: normalizeApiWarnings(data.warnings),
        ...(to === undefined ? {} : { to }),
        noticeTitle: renderLocalizedMessage(
          input.scope === 'global'
            ? msg({ message: "Renamed {oldName} to {newName}. Couldn't update {path}." })
            : msg({
                message: "{oldName} was renamed to {newName}, but a later step didn't finish.",
              }),
          {
            oldName: renderEntityName(input.fromName),
            newName: renderEntityName(input.toName),
            path: renderFilePath('SKILL.md'),
          },
        ),
      };
    }
    if (isNameTaken(err))
      return outcome(
        msg({
          message: 'The name {newName} is already taken, so choose another name for {oldName}.',
        }),
      );
    if (
      type === 'reserved-document-name' ||
      (status === 400 && type === 'invalid-request' && reservedDestination)
    )
      return refused(t`That name is reserved. Choose another.`);
    return refused(writeRefusalDescription(err, refusal));
  }
}

export async function deleteSkill(
  scope: SkillScope,
  name: string,
  copy: { host: string | undefined; path: string },
  requestScope?: BrainRequestScope,
): Promise<WriteResult<{ existed: boolean; warnings: string[] }>> {
  try {
    const skills = await skillsIn(scope, { requestScope });
    const { existed, warnings } = await skills.delete({ name, ...copy });
    emitSkillsChanged();
    if (copy.host === undefined) clearSkillMoveRetained(scope, name);
    return { ok: true, existed, warnings: warningTexts(warnings) };
  } catch (error) {
    return failedWrite(error);
  }
}

function unsentSkillWrite(attempt: SkillFileAttempt | undefined) {
  return attempt !== undefined && attempt.retry === undefined ? { unsent: true as const } : {};
}

function failedFileWrite(error: unknown, attempt: SkillFileAttempt | undefined) {
  const refusal = refusalOf(error);
  return {
    ...failedWrite(error),
    ...(refusal === undefined && classifyPublicApiError(error).source === 'client'
      ? { unsent: true as const }
      : unsentSkillWrite(attempt)),
  };
}

type SkillFileWriteResult<T> =
  | ({ ok: true } & T)
  | (FailedWrite & {
      noticeDescription?: string;
      conflict?: true;
      anotherCopyInUse?: true;
      exists?: true;
      unsent?: true;
    });

export async function writeSkillFile(
  { scope, ...save }: SkillFileSave & { readonly scope: SkillScope },
  requestScope?: BrainRequestScope,
): Promise<SkillFileWriteResult<{ path: string }>> {
  try {
    const { path } = await (await skillsIn(scope, { requestScope })).saveFile(save);
    emitSkillsChanged();
    return { ok: true, path };
  } catch (error) {
    const refusal = refusalOf(error);
    const failed = {
      ...failedFileWrite(error, save.fileAttempt),
      ...(refusal?.status === 409 && refusal.type === 'concurrent-operation'
        ? { conflict: true as const }
        : {}),
      ...(refusal?.type === 'skill-forked' ? { anotherCopyInUse: true as const } : {}),
      ...(refusal?.status === 409 && refusal.type === 'document-already-exists'
        ? { exists: true as const }
        : {}),
    };
    if (save.createOnly !== true) return failed;
    const description =
      refusal === undefined ? unansweredWrite(error) : writeRefusalDescription(error, refusal);
    return { ...failed, ...(description === undefined ? {} : { noticeDescription: description }) };
  }
}

export async function renameSkillFile({
  scope,
  ...move
}: SkillFileMove & { readonly scope: SkillScope }): Promise<SkillFileWriteResult<MovedSkillFile>> {
  try {
    const moved = await (await skillsIn(scope)).moveFile(move);
    emitSkillsChanged();
    return { ok: true, ...moved };
  } catch (error) {
    return failedFileWrite(error, move.fileAttempt);
  }
}

export async function deleteSkillFile({
  scope,
  ...file
}: SkillFileRef & { readonly scope: SkillScope }): Promise<WriteResult<{ existed: boolean }>> {
  try {
    const { existed } = await (await skillsIn(scope)).deleteFile(file);
    emitSkillsChanged();
    return { ok: true, existed };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal !== undefined && appliedBeforeFailing(refusal.data)) {
      emitSkillsChanged();
      return { ok: true, existed: true };
    }
    return failedWrite(error);
  }
}

export type SkillFileCheck =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'changed'; readonly text: string; readonly revision?: string }
  | { readonly kind: 'failed'; readonly status?: number };

export async function checkSkillFileText(
  { scope, ...file }: SkillFileRef & { readonly scope: SkillScope },
  revision: string | undefined,
  signal: AbortSignal,
): Promise<SkillFileCheck> {
  try {
    const { storedFile: _storedFile, ...current } = await (
      await skillsIn(scope, { signal })
    ).readFile(file);
    return revision !== undefined && current.revision === revision
      ? { kind: 'unchanged' }
      : { kind: 'changed', ...current };
  } catch (error) {
    const status = refusalOf(error)?.status;
    return { kind: 'failed', ...(status === undefined ? {} : { status }) };
  }
}

export async function loadSkillFileText(
  { scope, ...file }: SkillFileRef & { readonly scope: SkillScope },
  signal?: AbortSignal,
): Promise<({ ok: true } & SkillFileText) | { ok: false; status?: number; message?: string }> {
  try {
    return { ok: true, ...(await (await skillsIn(scope, { signal })).readFile(file)) };
  } catch (error) {
    const status = refusalOf(error)?.status;
    const { error: message } = failedRead(error);
    return {
      ok: false,
      ...(status === undefined ? {} : { status }),
      ...(isCloudNetworkError(error) ? { message } : {}),
    };
  }
}

export type SkillInstallRefusalReason =
  | 'name-taken'
  | 'folder-linked'
  | 'changed'
  | 'forbidden'
  | 'forked';

function installRefusalReason({ status, type }: Refusal): SkillInstallRefusalReason | undefined {
  if (status === 403) return 'forbidden';
  if (type === 'skill-folder-linked') return 'folder-linked';
  if (type === 'skill-forked') return 'forked';
  if (type === 'document-already-exists') return 'name-taken';
  if (type === 'concurrent-operation' && status === 409) return 'changed';
  return undefined;
}

function installOutcome(
  scope: SkillScope,
  { status, data }: Refusal,
): 'committed' | 'unknown' | undefined {
  if (data.committed === true) return 'committed';
  return status === 500 || (scope === 'global' && status === 503) ? 'unknown' : undefined;
}

export async function installSkill(
  { scope, name }: { scope: SkillScope; name: string },
  requestScope?: BrainRequestScope,
): Promise<
  | { ok: true; hosts: string[] }
  | (FailedWrite & {
      detail?: string;
      reason?: SkillInstallRefusalReason;
      outcome?: 'committed' | 'unknown';
    })
> {
  try {
    const { symlinkedHosts } = await (await skillsIn(scope, { requestScope })).moveToAgents(name);
    emitSkillsChanged();
    return { ok: true, hosts: ['agents', ...symlinkedHosts] };
  } catch (error) {
    const refusal = refusalOf(error);
    const failed = failedWrite(error);
    if (refusal === undefined) return failed;
    const outcome = installOutcome(scope, refusal);
    if (outcome === 'unknown') emitSkillsChanged();
    const { detail } = refusal.data;
    return {
      ...failed,
      error: skillLinkRefusalText(refusal) ?? refusalText(refusal),
      ...(typeof detail === 'string' && detail.includes(' ') ? { detail } : {}),
      reason: installRefusalReason(refusal),
      ...(outcome === undefined ? {} : { outcome }),
    };
  }
}

const REIMPORT_SKILL = publicApiCall((api) => api.brains.skills.reimport);
const SKILL_UPSTREAM = publicApiCall((api) => api.brains.skills.upstream.get);
const REVERT_SKILL = publicApiCall((api) => api.brains.skills.revert);

function refusedOverLocalFile(error: unknown): boolean {
  return classifyPublicApiError(error).cause === 'DOCUMENT_ALREADY_EXISTS';
}

export async function skillUpdateAvailable(name: string): Promise<boolean> {
  const brain = await connectBrainApi('except-outputs');
  try {
    const upstream = await callBrainApi(SKILL_UPSTREAM, brain, (get, brainId) =>
      get({ brainId, name }),
    );
    return upstream.updateAvailable;
  } catch (error) {
    if (refusedOverLocalFile(error)) return true;
    throw error;
  }
}

export function skillUpdateBlockedCopy(error: unknown, name: string) {
  const failure = classifyPublicApiError(error);
  if (failure.cause !== 'DOCUMENT_ALREADY_EXISTS' || failure.data.path === undefined)
    return undefined;
  const { path } = failure.data;
  const message = msg({
    message: "Couldn't update {name} without replacing {path}. Move that file, then update again.",
  });
  return {
    text: {
      ...message,
      values: { name: escapeNameForDisplay(name), path: escapeNameForDisplay(path) },
    },
    rich: renderLocalizedMessage(message, {
      name: renderEntityName(name),
      path: renderFilePath(path),
    }),
  };
}

async function thenReadSkillsAgain<T>(write: Promise<T>): Promise<T> {
  try {
    const result = await write;
    emitSkillsChanged();
    return result;
  } catch (error) {
    if (skillWriteMayHaveApplied(error)) emitSkillsChanged();
    throw error;
  }
}

export async function reimportSkill({ name }: { name: string }) {
  const brain = await connectBrainApi('except-outputs');
  return thenReadSkillsAgain(
    callBrainApi(REIMPORT_SKILL, brain, (reimport, brainId) =>
      reimport({ params: { brainId, name } }),
    ),
  );
}

export async function revertSkill({ name }: { name: string }) {
  const brain = await connectBrainApi('except-outputs');
  return thenReadSkillsAgain(
    callBrainApi(REVERT_SKILL, brain, (revert, brainId) => revert({ params: { brainId, name } })),
  );
}

type ReimportStatus = 'updated' | 'up-to-date' | 'not-found' | 'edited';

export async function reimportSkillsBulk(
  input: { names: string[]; scope: SkillScope },
  requestScope?: BrainRequestScope,
) {
  try {
    const skills = await skillsIn(input.scope, { requestScope });
    const results = await sendEach<ReimportStatus>(new Set(input.names), async (name) => {
      try {
        const { origin, modified } = await lookupNotSent(skills.record(name));
        if (origin === null) return { status: 'not-found', warnings: [] };
        if (modified) return { status: 'edited', warnings: [] };
        const { updated, warnings } = await skills.reimport(name);
        return { status: updated ? 'updated' : 'up-to-date', warnings: warningTexts(warnings) };
      } catch (error) {
        if (refusalOf(error)?.type !== 'not-found') throw error;
        return { status: 'not-found', warnings: [] };
      }
    });
    emitSkillsChanged();
    const count = (wanted: ReimportStatus) =>
      results.filter(({ status }) => status === wanted).length;
    return { ok: true as const, results, updated: count('updated'), upToDate: count('up-to-date') };
  } catch (error) {
    return failedWrite(error);
  }
}
