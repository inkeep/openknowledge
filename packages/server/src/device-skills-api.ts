import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  catalogRawScopeToOkScope,
  encodeSkillCompanion,
  type FmEditError,
  isProtectedSkillName,
  isReservedForSource,
  isReservedSkillName,
  isSkillInstallTarget,
  isValidAgentSkillName,
  parseFrontmatterRecord,
  parseSource,
  type SkillCompanionBytes,
  skillBundleFingerprint,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import {
  type LocalEndpointHandlerOutputs,
  type LocalEndpointInputs,
  localEndpointContract,
  readLocalListCursor,
} from '@inkeep/openknowledge-core/local-api';
import {
  type CauseData,
  classifyPublicApiError,
  type PublicApiClient,
  publicApiErrorType,
  publicApiRefusalRetryAfterMs,
  replyWarnings,
  SKILL_CONTENT_LIST_MAX_BYTES,
  type WarningCode,
} from '@inkeep/openknowledge-core/public-api';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import {
  readSkillDirMeta,
  type SkillHostId,
  skillBundleContentHash,
} from '@inkeep/openknowledge-core/skills-catalog';
import { SKILL_INLINE_IMPORT_MAX_BODY_BYTES } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import { implement, ORPCError, type ORPCErrorConstructorMap } from '@orpc/server';
import { z } from 'zod';
import { ifMatchSatisfied } from './asset-conditional.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
} from './brain-operation-error.ts';
import {
  keepUpstreamSkillMd,
  patchSkillMd,
  skillAuthoringWarnings,
} from './content/skill-content.ts';
import {
  applySkillBundleFileDelete,
  applySkillBundleFileWrite,
  applySkillWrite,
  composeSkillContent,
  writeSkillManifest,
} from './content/skills-write.ts';
import { extractActorIdentity } from './extract-actor-identity.ts';
import { describeFmEditError, fmEditProblemInWords } from './fm-edit-error.ts';
import { tracedWriteFileSync } from './fs-traced.ts';
import { type InPlaceSkill, linkedOutSkillDirNamed } from './in-place-skills.ts';
import { detectedSkill } from './local-server-api/machine-skill-procedures.ts';
import { getLogger } from './logger.ts';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import {
  backupLocationsAtRemoval,
  createMachineSkillOperations,
  insideRealHome,
  insideRealSkill,
  isAdmittedMachineSkillPath,
  leftOutRecovery,
  type MachineSkillMerge,
  type MachineSkillRefusal,
  type MachineSkillSelection,
  machineSkillForHost,
  readListedSkillFile,
  skillFileEtag,
  sourceRemovalBlocked,
} from './machine-skill-operations.ts';
import { PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from './public-api/boundary.ts';
import {
  answeringCreatedOrExisting,
  createPublicApiPolicyHandler,
  ifMatchFailed,
  ifMatchHeader,
  requiresExistingTarget,
  withRetryAfter,
} from './public-api/handler.ts';
import { createKeyedChanges } from './public-api/keyed-changes.ts';
import { runKeyedChange } from './public-api/keyed-operation.ts';
import { causeDataOf, runOperation } from './public-api/operations.ts';
import { type SkillNamePage, skillNamePage } from './public-api/skill-list-page.ts';
import {
  type BrainSkillRecord,
  skillProperties,
  skillRecords,
} from './public-api/skill-records.ts';
import { createSkillImportService } from './services/skill-import.ts';
import { isInternalBundleSkillName } from './skill-bundles.ts';
import { forgetSkillCopyPlacements, linkInto } from './skill-placements.ts';
import {
  listSkillBundledFilePaths,
  projectInPlaceSkill,
  readSkillBundledFiles,
  skillProjectionRoots,
} from './skill-projection.ts';
import { createSkillProvenance } from './skill-provenance.ts';
import { planReimportDiff, priorUpstreamFiles } from './skill-reimport-plan.ts';
import { createLocalSkillSources, openSkillSource } from './skills-marketplace/local-sources.ts';
import { namedSkillMissing, UNNAMED_SOURCE_SKILL } from './skills-served/local-skill-sources.ts';
import { isSkillRefusalType } from './skills-served/skill-store-refusals.ts';
import { skillSourceProblem } from './skills-served/studio-marketplace.ts';
import { hostOf, type StudioSkillEntry } from './skills-served/studio-reads.ts';
import { studioReplyWarnings } from './skills-served/studio-warnings.ts';
import { readObservedText } from './store-compare.ts';

type Inputs = LocalEndpointInputs['device']['skills'];
type Outputs = LocalEndpointHandlerOutputs['device']['skills'];
type MoveScopeErrors = ORPCErrorConstructorMap<
  (typeof localEndpointContract.device.skills.moveScope)['~orpc']['errorMap']
>;
type MoveRefusal = CauseData<'DEVICE_SKILL_MOVE_REFUSED'>['moveRefusal'];

export type DeviceSkillsBrain =
  | {
      readonly kind: 'brain';
      readonly brainId: string;
      readonly api: PublicApiClient;
      readonly bytes: (path: string) => Promise<Uint8Array>;
    }
  | { readonly kind: 'signed_out' | 'brain_unreachable' | 'not_found' };

export interface DeviceSkillsApiOptions {
  readonly home: string;
  readonly fetch?: typeof fetch;
  readonly websiteFetch?: typeof fetch;
  readonly brain?: (brainId: string) => Promise<DeviceSkillsBrain>;
}

export interface DeviceSkillsApi {
  handle(request: Request): Promise<Response | undefined>;
}

interface SkillBundle {
  readonly files: { readonly path: string; readonly text: string }[];
  readonly companions: SkillCompanionBytes[];
}

interface SkillRead extends SkillBundle {
  readonly leftOut: readonly string[];
  readonly contentHash?: string;
}

interface SkillHolding {
  readonly state: 'absent' | 'intact' | 'changed' | 'unknown';
  readonly leftOut: readonly string[];
}

interface SkillHome {
  read(name: string, forRemoval?: boolean): Promise<SkillRead | undefined>;
  write(name: string, bundle: SkillBundle, source: string): Promise<void>;
  remove(name: string, contentHash?: string): Promise<void>;
  record(name: string): Promise<Outputs['moveScope']>;
  imported(name: string): Promise<boolean>;
}

const STORAGE_CAUSES: ReadonlySet<string> = new Set(['STORAGE_FULL', 'STORAGE_LIMIT_REACHED']);

function brainAnsweredRefusal(error: ORPCError<string, unknown>): boolean {
  const { cause, status } = classifyPublicApiError(error);
  return (
    (status !== undefined && status < 500) ||
    (cause !== undefined && STORAGE_CAUSES.has(cause)) ||
    cause === 'BRAIN_IMPORTING' ||
    isSkillRefusalType(publicApiErrorType(error.code, error.data))
  );
}

function refusedBeforeWriting(error: unknown): boolean {
  if (error instanceof BrainOperationError) return error.problem.status < 500;
  if (!(error instanceof ORPCError) || !brainAnsweredRefusal(error)) return false;
  const { cause } = classifyPublicApiError(error);
  return cause === undefined || !STORAGE_CAUSES.has(cause);
}

class NameTaken extends Error {}

class OriginalNotPutBack extends Error {}

class LeftOutAtRemoval extends Error {
  readonly leftOut: readonly string[];
  readonly restoreFailure?: string;

  constructor(removed: MachineSkillRefusal, leftOut: readonly string[]) {
    super(removed.title, { cause: refusal(removed) });
    this.leftOut = leftOut;
    if (removed.status >= 500) this.restoreFailure = removed.title;
  }
}

function refusal(refused: MachineSkillRefusal): BrainOperationError {
  return new BrainOperationError(
    {
      status: refused.status === 500 ? 503 : refused.status,
      type: refused.urn,
      title: refused.title,
      options: {
        ...(refused.detail === undefined ? {} : { detail: refused.detail }),
        ...(refused.link === undefined ? {} : { extensions: refused.link }),
        ...(refused.path === undefined ? {} : { extensions: { path: refused.path } }),
      },
    },
    { cause: refused.cause },
  );
}

function skillFrontmatterError(name: string, error: FmEditError): BrainOperationError {
  return new BrainOperationError({
    status: 400,
    type: 'urn:openknowledge:error:frontmatter-malformed',
    title: `The frontmatter of "${name}" ${fmEditProblemInWords(error, 'cannot take these changes')}, so the skill was not saved.`,
    options: { detail: describeFmEditError(error) },
  });
}

function carriesSource(origin: { readonly source: string } | null | undefined): boolean {
  return origin != null && !/^(?:global|brain):/.test(origin.source);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createDeviceSkillsApi(options: DeviceSkillsApiOptions): DeviceSkillsApi {
  const log = getLogger('device-skills');
  const keyedChanges = createKeyedChanges();
  const shared = createMachineSkillCatalog(options.home);
  const { home, catalog, changing, synced } = shared;
  const operations = createMachineSkillOperations(shared);
  const { scan, find, findDir } = operations;
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const websiteFetch = options.websiteFetch ?? fetchWebsiteSkill;
  const sources = createLocalSkillSources(fetchImpl, websiteFetch);
  const provenance = createSkillProvenance({
    projectDir: undefined,
    contentDir: home,
    skillsHome: home,
    pluginSkillsByName: catalog.pluginSkillsByName,
    log,
  });
  const importer = createSkillImportService({
    contentDir: home,
    skillsHome: home,
    projectDir: home,
    resolveSkillDirForRead: (_scope, name) => {
      const row = find(name);
      return row ? resolve(home, row.dir) : null;
    },
    parseFrontmatterDoc: (raw) => ({
      frontmatter: parseFrontmatterRecord(raw) ?? {},
      body: stripFrontmatter(raw).body,
    }),
    attributeOkArtifactWrite: () => {},
    commitOkArtifactWrite: async () => undefined,
    shadowHeadSha: async () => undefined,
    artifactWriterId: () => undefined,
    signalFiles: () => catalog.bumpSkillsCatalogGen(),
  });

  const skillFile = async (name: string, path: string) => {
    const read = await operations.readFile(name, path);
    if (!read.ok) throw refusal(read);
    return {
      path,
      text: decodeWholeFileUtf8(read.bytes) ?? null,
      etag: skillFileEtag(read.bytes),
    };
  };

  const entries = async (
    includeContent: boolean,
    selection?: string | { rows: readonly InPlaceSkill[]; names: ReadonlySet<string> },
    host?: string,
  ): Promise<StudioSkillEntry[]> => {
    const page = typeof selection === 'object' ? selection : undefined;
    const pass = provenance.listPass();
    const seen = new Set<string>();
    const listed: StudioSkillEntry[] = [];
    for (const row of page?.rows ?? scan()) {
      if (typeof selection === 'string' && row.name !== selection) continue;
      const selected = host === undefined ? !seen.has(row.name) : row.hosts.includes(host);
      const dir =
        selected && host !== undefined ? machineSkillForHost(home, row, host)?.dir : row.dir;
      if (dir === undefined) continue;
      const absDir = resolve(home, dir);
      const preferred = !seen.has(row.name) && row.dir === dir;
      seen.add(row.name);
      const fields = !preferred
        ? {}
        : await pass.fields({
            scope: 'global',
            name: row.name,
            absDir,
            content: async () => ({ kind: 'read', contentHash: row.contentHash }),
          });
      if (page?.names.has(row.name) === false) continue;
      const filePaths = listSkillBundledFilePaths(absDir);
      const entry: StudioSkillEntry = {
        name: row.name,
        ...(row.description ? { description: row.description } : {}),
        scope: 'global',
        path: `${dir}/SKILL.md`,
        installed: true,
        hosts: [...row.hosts],
        size: row.size,
        ...(filePaths.length > 0 ? { filePaths } : {}),
        ...(row.linkedHosts.length > 0 ? { symlinkedHosts: [...row.linkedHosts] } : {}),
        ...(isInternalBundleSkillName(row.name) && isProtectedSkillName(row.name)
          ? { managed: true }
          : {}),
        ...fields,
        ...(includeContent && selected
          ? {
              files: [
                { path: 'SKILL.md', text: readFileSync(join(absDir, 'SKILL.md'), 'utf-8') },
                ...readSkillBundledFiles(absDir),
              ],
            }
          : {}),
      };
      if (host !== undefined && selected) listed.unshift(entry);
      else listed.push(entry);
    }
    pass.flush();
    if (host !== undefined && !listed[0]?.hosts.includes(host)) return [];
    return listed;
  };
  const detected = () => {
    const global = new Set(scan().map((row) => row.name));
    return catalog
      .enumerateInstalledSkillsCached({ home, scope: 'global' })
      .skills.filter(
        (skill) =>
          catalogRawScopeToOkScope(skill.provenance.scope) === 'global' &&
          !global.has(skill.name) &&
          linkedOutSkillDirNamed(home, skill.name) === undefined,
      )
      .map((skill) => ({ ...detectedSkill(skill), outsideBrain: true }));
  };
  const skillNamed = async (
    name: string,
    host?: string,
    includeContent = false,
  ): Promise<BrainSkillRecord> => {
    const [skill] = skillRecords(await entries(includeContent, name, host));
    if (skill === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
    return skill;
  };
  const renamedSkill = async (name: string, dir: string): Promise<BrainSkillRecord> => {
    const [listed] = skillRecords(await entries(false, name));
    if (listed !== undefined) return listed;
    const row = find(name);
    const [unreadable] = skillRecords([
      {
        name,
        scope: 'global',
        path: `${row?.dir ?? dir}/SKILL.md`,
        installed: true,
        hosts: [...(row?.hosts ?? [hostOf(dir) ?? 'agents'])],
      },
    ]);
    if (unreadable === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
    return unreadable;
  };
  const summaryOf = <T extends { files?: unknown }>({ files: _files, ...summary }: T) => summary;
  const editableDir = (name: string, host?: string): string => {
    if (isProtectedSkillName(name))
      throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
    const dir = operations.select(name, host)?.row.dir;
    if (dir === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
    if (!isAdmittedMachineSkillPath(home, resolve(home, dir), name))
      throw operationProblem(400, 'invalid-request', 'Invalid skill file path.');
    return dir;
  };
  const editableFile = (name: string, path: string, host?: string) => {
    const dir = editableDir(name, host);
    const target = insideRealSkill(home, resolve(home, dir), path, true);
    if (target === null) throw operationProblem(400, 'invalid-request', 'Invalid skill file path.');
    return { dir, abs: join(resolve(home, dir), path), target };
  };
  const editSkill = <T>(
    { name, host }: { name: string; host?: string },
    dir: string | null,
    signal: AbortSignal | undefined,
    write: () => T,
  ) =>
    changing(async () => {
      if (host === undefined) return write();
      const target = operations.select(name, host);
      if (!target || target.row.dir !== dir) {
        if (requiresExistingTarget(signal)) throw ifMatchFailed();
        throw operationProblem(404, 'not-found', 'Skill not found.');
      }
      const result = write();
      if (!target.preferred) await forgetSkillCopyPlacements(home, name, [dir]);
      return result;
    });
  const bundleOf = async (
    skillMd: string,
    files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
  ): Promise<SkillBundle> => ({
    files: [{ path: 'SKILL.md', text: skillMd }],
    companions: await Promise.all(
      files.map((file) => encodeSkillCompanion(file.path, Uint8Array.from(file.bytes))),
    ),
  });
  const writeBundle = async (
    name: string,
    bundle: SkillBundle,
    source: string,
    replace: boolean,
    target?: MachineSkillSelection,
    signal?: AbortSignal,
    merge?: MachineSkillMerge,
  ) => {
    const imported = await operations.importInline(
      {
        scope: 'global',
        source,
        skill: name,
        files: bundle.files,
        ...(bundle.companions.length > 0 ? { companions: bundle.companions } : {}),
        ...(replace ? { replace } : {}),
      },
      bundle.files,
      target,
      signal,
      merge,
    );
    if (!imported.ok) throw refusal(imported);
    return imported.success;
  };

  const upstreamPathsHash = (
    absDir: string,
    upstream: { readonly files: readonly { readonly path: string }[] },
  ) => {
    try {
      const files = [];
      for (const { path } of upstream.files) {
        const abs = join(absDir, path);
        if (lstatSync(abs, { throwIfNoEntry: false })?.isFile() !== true) return null;
        files.push({ relPath: path, bytes: readFileSync(abs), content: null });
      }
      return skillBundleContentHash(readFileSync(join(absDir, 'SKILL.md'), 'utf-8'), files);
    } catch {
      return null;
    }
  };

  const upstreamOf = async (name: string, host?: string) => {
    const target = operations.select(name, host);
    if (target === undefined) throw operationProblem(404, 'not-found', 'Skill is not installed.');
    const { row } = target;
    const absDir = resolve(home, row.dir);
    const entry = await provenance.reimportEntry('global', name, absDir);
    if (entry === null)
      throw operationProblem(
        400,
        'invalid-request',
        'This skill has no recorded import source to update from.',
      );
    const acquired = await sources
      .update(entry.source, [
        {
          name,
          ...(entry.skill === undefined ? {} : { recordedSkill: entry.skill }),
          ...(entry.subpath === undefined ? {} : { recordedFolder: entry.subpath }),
        },
      ])
      .catch((error: unknown) => {
        throw skillSourceProblem(error);
      });
    const result = acquired.results.get(name);
    if (result?.kind === 'failed') throw skillSourceProblem(result.error);
    if (result?.kind !== 'skill')
      throw operationProblem(
        404,
        'not-found',
        'Could not locate this skill in its source anymore.',
      );
    const failure = operations.selectionFailure(target);
    if (failure) throw refusal(failure);
    const upstream = result.skill;
    const kept = keepUpstreamSkillMd(upstream.skillMd, name, upstream.description);
    const skillMd = kept.kind === 'kept' ? kept.text : upstream.skillMd;
    const localHash = skillBundleContentHash(
      skillMd,
      upstream.files.map(({ path, bytes }) => ({ relPath: path, bytes, content: null })),
    );
    const local = { contentHash: row.contentHash, files: listSkillBundledFilePaths(absDir) };
    const plan = target.preferred
      ? planReimportDiff({
          upstreamHash: upstream.contentHash,
          upstreamFiles: upstream.files.map((file) => file.path),
          entry,
          local,
        })
      : { upToDate: false, removedUpstream: [] };
    const recordCurrent = plan.upToDate;
    const upToDate =
      row.contentHash === localHash ||
      recordCurrent ||
      (!target.preferred && upstreamPathsHash(absDir, upstream) === localHash);
    return {
      absDir,
      entry,
      upstream,
      ref: acquired.ref,
      upToDate,
      recordCurrent,
      removedUpstream: plan.removedUpstream,
      installedFiles: target.preferred ? priorUpstreamFiles(entry, local) : undefined,
      localHash,
      target,
      skillMd,
    };
  };

  const globalHome = (signal: AbortSignal | undefined): SkillHome => ({
    read: async (name, forRemoval = false) => {
      const bundle = await operations.readBundle(name, { forRemoval });
      if (!bundle.ok) {
        if (bundle.status === 404) return undefined;
        throw refusal(bundle);
      }
      return {
        ...(await bundleOf(bundle.skillMd, bundle.files)),
        leftOut: bundle.leftOut ?? [],
        ...(bundle.contentHash === undefined ? {} : { contentHash: bundle.contentHash }),
      };
    },
    write: async (name, bundle, source) => {
      if (find(name) !== undefined) throw new NameTaken();
      await writeBundle(name, bundle, source, false, undefined, signal);
    },
    remove: async (name, contentHash) => {
      const removed = await operations.deleteSkill(name, undefined, {
        expectedContentHash: contentHash,
        keepLeftOut: true,
        signal,
      });
      if (removed.ok) return;
      const explained = `${removed.title} ${removed.detail ?? ''}`.trim();
      if (removed.leftOut !== undefined) throw new LeftOutAtRemoval(removed, removed.leftOut);
      if (removed.stranded !== undefined)
        throw new OriginalNotPutBack(explained, { cause: refusal(removed) });
      throw refusal({ ...removed, title: explained });
    },
    record: async (name) => summaryOf(await skillNamed(name)),
    imported: async (name) => carriesSource((await skillNamed(name)).origin),
  });
  const brainHome = (
    brain: Extract<DeviceSkillsBrain, { kind: 'brain' }>,
    signal: AbortSignal | undefined,
  ): SkillHome => {
    const { api, brainId } = brain;
    const record = async (name: string, includeContent = false) => {
      try {
        return await api.brains.skills.get({ brainId, name, includeContent });
      } catch (error) {
        if (error instanceof ORPCError && error.code === 'NOT_FOUND') return undefined;
        throw error;
      }
    };
    return {
      read: async (name) => {
        const skill = await record(name, true);
        const [skillMd, ...files] = skill?.files ?? [];
        if (skill === undefined || skillMd?.text == null) return undefined;
        const folder = skill.path.replace(/\/SKILL\.md$/, '');
        const bundle = await bundleOf(
          skillMd.text,
          await Promise.all(
            files.map(async (file) => ({
              path: file.path,
              bytes:
                file.text === null
                  ? await brain.bytes(`${folder}/${file.path}`)
                  : new TextEncoder().encode(file.text),
            })),
          ),
        );
        return { ...bundle, leftOut: [] };
      },
      write: async (name, bundle, source) => {
        if ((await record(name)) !== undefined) throw new NameTaken();
        signal?.throwIfAborted();
        await api.brains.skills.import({
          brainId,
          source,
          skill: name,
          files: bundle.files,
          ...(bundle.companions.length > 0 ? { companions: bundle.companions } : {}),
        });
      },
      remove: async (name) => {
        const skill = await record(name);
        if (skill === undefined) return;
        const path = skill.path.replace(/\/SKILL\.md$/u, '');
        const folder = await api.brains.folders
          .lookup({ brainId, path })
          .catch((error: unknown) => {
            if (error instanceof ORPCError && error.code === 'NOT_FOUND') return undefined;
            throw error;
          });
        if (folder === undefined || folder.path !== path) return;
        signal?.throwIfAborted();
        await api.brains.skills.delete({
          params: { brainId, name },
          query: { folderId: folder.id },
        });
      },
      record: async (name) => {
        const skill = await record(name);
        if (skill === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
        return summaryOf(skill) as Outputs['moveScope'];
      },
      imported: async (name) => carriesSource((await record(name))?.origin),
    };
  };

  const deviceApi = implement({
    device: {
      skills: localEndpointContract.device.skills,
      detectedSkills: localEndpointContract.device.detectedSkills,
    },
  }).$context<Record<never, never>>().device;
  const api = deviceApi.skills;

  const moveScope = async (
    input: Inputs['moveScope'],
    errors: MoveScopeErrors,
    signal: AbortSignal | undefined,
  ): Promise<Outputs['moveScope']> => {
    const refuse = (
      moveRefusal: MoveRefusal,
      message: string,
      cause?: unknown,
      copyRemoved = true,
    ) => errors.DEVICE_SKILL_MOVE_REFUSED({ message, data: { moveRefusal, copyRemoved }, cause });
    const invalid = (message: string, cause?: unknown) => errors.BAD_REQUEST({ message, cause });
    const missing = (message: string, cause?: unknown) => errors.NOT_FOUND({ message, cause });
    const taken = (message: string, cause?: unknown) =>
      errors.DOCUMENT_ALREADY_EXISTS({ message, data: {}, cause });
    const brain = (await options.brain?.(input.brainId)) ?? { kind: 'not_found' as const };
    signal?.throwIfAborted();
    if (brain.kind !== 'brain') {
      if (brain.kind === 'not_found')
        throw errors.NOT_FOUND({
          message: 'No brain with that ID is known here.',
          data: { resource: 'brain' },
        });
      throw brain.kind === 'signed_out'
        ? refuse(
            'signed_out',
            'No account is signed in on this computer, so the Cloud brain cannot be reached.',
          )
        : refuse('brain_unreachable', 'The brain did not answer.');
    }
    const refusedAfterCopy = (
      answer: (message: string, cause: unknown) => unknown,
      message: string,
      error: unknown,
      copyRemoved: boolean,
    ) => (copyRemoved ? answer(message, error) : refuse('copy_mismatch', message, error, false));
    const brainsOwnRefusal = (
      error: ORPCError<string, unknown>,
    ): ((message: string, cause: unknown) => unknown) | undefined => {
      const { cause } = classifyPublicApiError(error);
      const facts: Readonly<Record<string, unknown>> =
        typeof error.data === 'object' && error.data !== null ? { ...error.data } : {};
      if (cause === 'BRAIN_BUSY' || cause === 'BRAIN_IMPORTING') {
        const waitMs = publicApiRefusalRetryAfterMs(error, Date.now());
        const seconds = String(
          waitMs === undefined
            ? PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS
            : Math.max(1, Math.ceil(waitMs / 1000)),
        );
        return cause === 'BRAIN_BUSY'
          ? (message, from) =>
              withRetryAfter(errors.BRAIN_BUSY({ message, data: {}, cause: from }), seconds)
          : (message, from) =>
              withRetryAfter(
                errors.BRAIN_IMPORTING({ message, data: { committed: false }, cause: from }),
                seconds,
              );
      }
      if (cause === 'STORAGE_FULL')
        return (message, from) =>
          errors.STORAGE_FULL({
            message,
            data: causeDataOf('STORAGE_FULL', { capacity: facts.capacity, committed: false }) ?? {},
            cause: from,
          });
      if (error.code === 'PAYLOAD_TOO_LARGE')
        return (message, from) =>
          errors.PAYLOAD_TOO_LARGE({
            message,
            data: {
              committed: false,
              ...(typeof facts.bytes === 'number' ? { bytes: facts.bytes } : {}),
              ...(typeof facts.maxBytes === 'number' ? { maxBytes: facts.maxBytes } : {}),
              ...(typeof facts.type === 'string' ? { type: facts.type } : {}),
            },
            cause: from,
          });
      return undefined;
    };
    const brainFailed = (error: unknown, copyRemoved = true): unknown => {
      if (error instanceof BrainOperationError) {
        const { status, title } = error.problem;
        if (status >= 500) return error;
        const exists =
          error.problem.type === 'urn:openknowledge:error:document-already-exists' ||
          error.problem.type === 'urn:openknowledge:error:name-collision';
        return refusedAfterCopy(
          status === 404 ? missing : exists ? taken : invalid,
          title,
          error,
          copyRemoved,
        );
      }
      if (error instanceof Error && 'syscall' in error && 'path' in error)
        return refuse(
          'files_unavailable',
          `The skill's files on this computer could not be read or written: ${error.message}`,
          error,
          copyRemoved,
        );
      if (!(error instanceof ORPCError))
        return refuse(
          'brain_unreachable',
          `The brain did not answer: ${messageOf(error)}`,
          error,
          copyRemoved,
        );
      const { code, cause } = classifyPublicApiError(error);
      if (code === 'UNAUTHORIZED') return refuse('signed_out', error.message, error, copyRemoved);
      if (code === 'NOT_FOUND') return refusedAfterCopy(missing, error.message, error, copyRemoved);
      if (cause === 'DOCUMENT_ALREADY_EXISTS' || cause === 'NAME_COLLISION')
        return refusedAfterCopy(taken, error.message, error, copyRemoved);
      const passedOn = brainsOwnRefusal(error);
      if (passedOn !== undefined)
        return refusedAfterCopy(passedOn, error.message, error, copyRemoved);
      if (brainAnsweredRefusal(error))
        return refusedAfterCopy(invalid, error.message, error, copyRemoved);
      return refuse('brain_unreachable', error.message, error, copyRemoved);
    };
    const attempt = async <T>(step: () => Promise<T>): Promise<T> => {
      try {
        return await step();
      } catch (error) {
        if (error instanceof NameTaken) throw error;
        throw brainFailed(error);
      }
    };
    const globalSkills = globalHome(signal);
    const brainSkills = brainHome(brain, signal);
    const [from, to] =
      input.fromScope === 'brain' ? [brainSkills, globalSkills] : [globalSkills, brainSkills];
    const toName = input.toName ?? input.name;
    const source = await attempt(() => from.read(input.name, true));
    if (source === undefined) throw missing(`No skill named ${input.name} is there.`);
    const { leftOut } = source;
    if (leftOut.length > 0)
      throw invalid(
        `${input.name} holds ${leftOut.join(', ')}, which would not move with it and would be deleted with the original, so nothing was moved. ${leftOutRecovery(leftOut, 'move it again')}`,
      );
    const { contentHash } = source;
    const unremovable =
      input.fromScope === 'global' && contentHash !== undefined
        ? await attempt(async () => operations.removalRefusal(input.name, contentHash))
        : undefined;
    if (unremovable !== undefined) throw invalid(sourceRemovalBlocked(input.name, unremovable));
    const [manifest] = source.files;
    const renamed =
      toName === input.name || manifest === undefined
        ? undefined
        : patchSkillMd(manifest.text, { name: toName });
    if (renamed !== undefined && !renamed.ok)
      throw invalid(
        `The frontmatter of ${input.name} ${fmEditProblemInWords(renamed.error, 'cannot take the new name')}, so nothing was moved.`,
      );
    const bundle: SkillBundle =
      renamed === undefined
        ? source
        : { ...source, files: [{ path: 'SKILL.md', text: renamed.text }] };
    const wasImported = await attempt(() => from.imported(input.name));
    const holds = async (
      home: SkillHome,
      name: string,
      expected: SkillBundle,
    ): Promise<SkillHolding> => {
      const found = await home.read(name, home === from);
      if (found === undefined) return { state: 'absent', leftOut: [] };
      return {
        state:
          skillBundleFingerprint(found) === skillBundleFingerprint(expected) ? 'intact' : 'changed',
        leftOut: found.leftOut,
      };
    };
    const held = (home: SkillHome, name: string, expected: SkillBundle) =>
      holds(home, name, expected).catch((error: unknown): SkillHolding => {
        log.error({ err: error, name }, 'a moved skill could not be read after a step failed');
        return { state: 'unknown', leftOut: [] };
      });
    const undo = async (): Promise<boolean> => {
      try {
        const copy = await to.read(toName, to === globalSkills);
        if (copy === undefined || skillBundleFingerprint(copy) !== skillBundleFingerprint(bundle))
          return false;
        signal?.throwIfAborted();
        await to.remove(toName, copy.contentHash);
        return true;
      } catch (error) {
        log.error(
          { err: error, name: toName },
          'a moved skill copy could not be removed after the move failed',
        );
        return false;
      }
    };
    const undoWhileSourceIsWhole = async (cause: unknown) => {
      const whole = await held(from, input.name, source);
      if (cause instanceof LeftOutAtRemoval)
        throw refuse(
          'source_not_removed',
          [
            'Removal stopped and the new copy was kept.',
            cause.restoreFailure,
            backupLocationsAtRemoval(cause.leftOut, whole.leftOut),
          ]
            .filter(Boolean)
            .join(' '),
          cause,
          false,
        );
      if (whole.leftOut.length > 0)
        throw leftOutFound(whole, 'intact', cause, 'source_not_removed');
      return whole.state === 'intact' && (await undo());
    };
    signal?.throwIfAborted();
    try {
      await to.write(toName, bundle, `${input.fromScope}:${input.name}`);
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      if (error instanceof NameTaken)
        throw taken(`A skill named ${toName} is already there, so nothing was moved.`);
      if (refusedBeforeWriting(error)) throw brainFailed(error);
      throw brainFailed(error, (await held(to, toName, bundle)).state === 'absent');
    }
    let copied: SkillHolding;
    let kept: SkillHolding;
    let moved: Outputs['moveScope'];
    const leftOutFound = (
      original: SkillHolding,
      copy: SkillHolding['state'],
      cause?: unknown,
      moveRefusal: MoveRefusal = 'copy_mismatch',
    ) => {
      return refuse(
        moveRefusal,
        `${original.leftOut.join(', ')} appeared in ${input.name} during the move and would not move with it, so the original was left where it was${
          copy === 'intact'
            ? ' and the new copy was kept.'
            : copy === 'changed'
              ? ', and the new copy is still there but could not be confirmed as the version copied.'
              : ', and whether the new copy is still there could not be confirmed.'
        }${original.state === 'changed' ? ' The original also changed during the move.' : ''}${
          cause === undefined
            ? ''
            : ` It stopped on this error: ${messageOf(cause).replace(/\.?$/u, '.')}`
        } ${leftOutRecovery(original.leftOut, 'compare both copies before removing either')}`,
        cause,
        false,
      );
    };
    try {
      [copied, kept, moved] = await Promise.all([
        holds(to, toName, bundle),
        holds(from, input.name, source),
        to.record(toName),
      ]);
    } catch (error) {
      const original = await held(from, input.name, source);
      if (original.leftOut.length > 0) throw leftOutFound(original, 'unknown', error);
      throw brainFailed(error, original.state === 'intact' && (await undo()));
    }
    if (kept.state === 'absent')
      throw refuse(
        'copy_mismatch',
        'The skill was removed from where it was during the move, so the new copy was kept.',
        undefined,
        false,
      );
    if (kept.leftOut.length > 0)
      throw leftOutFound(kept, copied.state === 'absent' ? 'unknown' : copied.state);
    if (copied.state !== 'intact' || kept.state !== 'intact')
      throw refuse(
        'copy_mismatch',
        'The new copy does not match the original, so the skill was left where it was.',
        undefined,
        await undo(),
      );
    try {
      signal?.throwIfAborted();
      await from.remove(input.name, source.contentHash);
    } catch (error) {
      const copyRemoved =
        !(error instanceof OriginalNotPutBack) && (await undoWhileSourceIsWhole(error));
      throw refuse(
        'source_not_removed',
        `${copyRemoved ? 'The skill could not be removed from where it was, so it was left there' : 'The new copy was kept, because removing the skill from where it was did not finish'}: ${messageOf(error)}`,
        error,
        copyRemoved,
      );
    }
    return {
      ...moved,
      ...(wasImported &&
        replyWarnings([
          {
            code: 'skill_import_record_not_moved',
            detail: `${toName} was imported from a source, and that record did not move with it, so it can no longer be updated from its source here.`,
          },
        ])),
    };
  };

  const router = {
    device: {
      skills: {
        list: api.list.handler(({ input, errors }) =>
          runOperation(errors, async () => {
            const rows = scan();
            let page: SkillNamePage;
            try {
              page = skillNamePage(
                'device',
                rows.map(({ name }) => name),
                input,
              );
            } catch (error) {
              await entries(false, { rows, names: new Set() });
              throw error;
            }
            const listed = await entries(input.includeContent === true, {
              rows,
              names: new Set(page.names),
            });
            let bytes = 0;
            for (const entry of listed)
              for (const file of entry.files ?? []) bytes += Buffer.byteLength(file.text ?? '');
            if (bytes > SKILL_CONTENT_LIST_MAX_BYTES)
              throw operationProblem(
                400,
                'payload-too-large',
                `The skills' files add up to more than ${SKILL_CONTENT_LIST_MAX_BYTES / (1024 * 1024)} MiB, so one list cannot carry them. List them without includeContent, then read each with local_device_skills_get and includeContent set to true.`,
              );
            return {
              items: skillRecords(listed).toSorted((a, b) =>
                a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
              ),
              nextCursor: page.nextCursor,
              ...(input.includeTotalCount ? { totalCount: page.totalCount } : {}),
              etag: null,
              hostAliases: {},
            };
          }),
        ),
        get: api.get.handler(({ input, errors }) =>
          runOperation(errors, () =>
            skillNamed(input.name, input.host, input.includeContent === true),
          ),
        ),
        replace: api.replace.handler(
          answeringCreatedOrExisting(({ input, errors, signal }) =>
            runOperation(errors, async () => {
              const { name, host } = input;
              if (isProtectedSkillName(name))
                throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
              const dir = operations.select(name, host)?.row.dir ?? null;
              if (host !== undefined && dir === null) {
                if (requiresExistingTarget(signal)) throw ifMatchFailed();
                throw operationProblem(404, 'not-found', 'Skill not found.');
              }
              if (dir === null && isReservedSkillName(name))
                throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
              const held = dir === null ? operations.heldByLinkedOutCopy(name) : undefined;
              if (held !== undefined) throw refusal(held);
              const rootRel = dir === null ? AGENTS_SKILLS_ROOT : dirname(dir);
              if (!insideRealHome(home, resolve(home, rootRel)))
                throw operationProblem(400, 'invalid-request', 'Invalid skill file path.');
              if (dir !== null) editableFile(name, 'SKILL.md', host);
              const { description, ...properties } = input.frontmatter;
              const { name: _name, ...other } = skillProperties(name, properties);
              const skillsRoot = resolve(home, rootRel);
              const abs = join(skillsRoot, name, 'SKILL.md');
              const write = {
                boundary: home,
                skillsRoot,
                name,
                createOnly: input.createOnly,
                body: input.body,
                frontmatter: { name, description },
              };
              const composed = composeSkillContent(write);
              if (!composed.ok)
                throw operationProblem(400, 'invalid-request', composed.error.message);
              const replacement = patchSkillMd(composed.content, other);
              if (!replacement.ok) throw skillFrontmatterError(name, replacement.error);
              const written = await editSkill(input, dir, signal, () => {
                if (requiresExistingTarget(signal) && (dir === null || !existsSync(abs)))
                  throw ifMatchFailed();
                if (input.createOnly && operations.skillCreationBlocked(name))
                  throw operationProblem(
                    409,
                    'document-already-exists',
                    `A global skill named "${name}" already exists.`,
                  );
                const result = applySkillWrite({ ...write, settledContent: replacement.text });
                if (!result.ok && result.error.code === 'SKILL_EXISTS')
                  throw operationProblem(409, 'document-already-exists', result.error.message);
                if (!result.ok)
                  throw operationProblem(400, 'invalid-request', result.error.message);
                synced.wrote(abs, replacement.text);
                return result;
              });
              return {
                created: written.created,
                answer: {
                  ...(await skillNamed(name, host)),
                  ...studioReplyWarnings(
                    written.warnings,
                    written.warningCodes,
                    'skill_body_too_long',
                  ),
                },
              };
            }),
          ),
        ),
        update: api.update.handler(({ input, errors, signal }) =>
          runOperation(errors, async () => {
            const frontmatter = skillProperties(input.name, input.frontmatter ?? {});
            const { abs, dir, target } = editableFile(input.name, 'SKILL.md', input.host);
            const currentPath = () => insideRealSkill(home, dirname(abs), 'SKILL.md');
            const missing = () =>
              requiresExistingTarget(signal)
                ? ifMatchFailed()
                : operationProblem(404, 'not-found', 'Skill not found.');
            await editSkill(input, dir, signal, () => {
              if (currentPath() !== target) throw missing();
              const current = readObservedText(target);
              if (current.kind === 'absent') throw missing();
              if (current.kind === 'failed') throw current.error;
              const patched = patchSkillMd(current.text, frontmatter, {
                body: input.body,
                listChanges: input.listChanges,
              });
              if (!patched.ok) throw skillFrontmatterError(input.name, patched.error);
              if (!writeSkillManifest(target, patched.text, { currentPath })) throw missing();
              synced.wrote(target, patched.text);
            });
            const { warnings, warningCodes } = skillAuthoringWarnings(input.name, input.body ?? '');
            return {
              ...(await skillNamed(input.name, input.host)),
              ...studioReplyWarnings(warnings, warningCodes, 'skill_body_too_long'),
            };
          }),
        ),
        delete: api.delete.handler(({ input, errors, signal }) =>
          runOperation(errors, async () => {
            const { name } = input.params;
            const { host } = input.query;
            const ifMissing = requiresExistingTarget(signal) ? ifMatchFailed : undefined;
            const [skill] = skillRecords(await entries(false, name, host));
            const rows = scan().filter((row) => row.name === name);
            if (host === undefined && rows.length > 1)
              throw new BrainOperationError({
                status: 409,
                type: 'urn:openknowledge:error:skill-forked',
                title: `${name} has differing copies in ${rows.flatMap((row) => row.hosts).join(', ')}, so nothing was deleted. Name one with host.`,
              });
            const chosen =
              host === undefined ? rows[0] : rows.find((row) => row.hosts.includes(host));
            if (host !== undefined && chosen === undefined) {
              if (ifMissing !== undefined) throw ifMissing();
              return { existed: false, skill: null };
            }
            if (chosen !== undefined && chosen !== rows[0] && host !== undefined) {
              const gone: string[] = [];
              const copies = [...chosen.hosts.filter((h) => h !== host).toReversed(), host].map(
                (copyHost) => ({ copyHost, selected: operations.selectFolder(name, copyHost) }),
              );
              try {
                for (const { copyHost, selected } of copies) {
                  if (find(name, copyHost)?.contentHash !== chosen.contentHash) continue;
                  const removed = await operations.deleteSkill(name, copyHost, { selected });
                  if (removed.ok ? removed.existed : removed.removed === true) gone.push(copyHost);
                  if (!removed.ok && removed.status !== 404) throw refusal(removed);
                }
              } catch (error) {
                if (gone.length === 0) throw error;
                throw new CommittedChangeError(
                  error instanceof BrainOperationError
                    ? new BrainOperationError({
                        ...error.problem,
                        title: `${error.problem.title} The copies in these AI tool folders were already deleted: ${gone.join(', ')}.`,
                      })
                    : operationProblem(
                        503,
                        'internal',
                        `${messageOf(error)} The copies in these AI tool folders were already deleted: ${gone.join(', ')}.`,
                      ),
                  'skill-copy-delete',
                  {},
                );
              }
              if (gone.length === 0 && ifMissing !== undefined) throw ifMissing();
              return { existed: gone.length > 0, skill: gone.length > 0 ? (skill ?? null) : null };
            }
            const deleted = await operations.deleteSkill(name, undefined, { ifMissing });
            if (!deleted.ok) throw refusal(deleted);
            const kept = find(name);
            return {
              existed: deleted.existed,
              skill: deleted.existed ? (skill ?? null) : null,
              ...(kept !== undefined &&
                replyWarnings([
                  {
                    code: 'skill_copy_kept',
                    detail: `A different copy of ${name} in ${kept.dir} was kept.`,
                  },
                ])),
            };
          }),
        ),
        rename: api.rename.handler(({ input, errors }) =>
          runOperation(errors, async () => {
            const renamed = await operations.renameSkill(input.name, input.toName, {}, input.host);
            if (!renamed.ok) throw refusal(renamed);
            const failures: { readonly code: WarningCode; readonly error: unknown }[] =
              renamed.bookkeepingFailures.map(({ records, error }) => ({
                code:
                  records === 'editor copies'
                    ? 'skill_link_not_renamed'
                    : 'skill_import_record_not_moved',
                error,
              }));
            if (renamed.preferred) {
              try {
                await provenance.rekey('global', input.name, input.toName, renamed.hashes);
              } catch (error) {
                failures.push({ code: 'skill_import_record_not_moved', error });
              }
            }
            if (renamed.contentEditError !== undefined)
              failures.push({
                code: 'skill_frontmatter_not_updated',
                error: renamed.contentEditError,
              });
            if (failures.length > 0)
              log.error(
                {
                  failures: failures.map(({ error }) => error),
                  fromName: input.name,
                  toName: input.toName,
                },
                'a Global skill was renamed, but something beside it could not be updated',
              );
            return {
              ...(await renamedSkill(input.toName, renamed.to)),
              ...replyWarnings(
                failures.map(({ code, error }) => ({
                  code,
                  detail: `The skill was renamed to "${input.toName}", but something beside it could not be updated (${error instanceof Error ? error.message : 'its SKILL.md name or a record kept beside it'}).`,
                })),
              ),
            };
          }),
        ),
        duplicate: api.duplicate.handler(({ input, errors }) =>
          runKeyedChange(
            keyedChanges,
            { operation: 'local_device_skills_duplicate', input, caller: 'device' },
            errors,
            () =>
              runOperation(errors, async () => {
                const duplicated = await operations.duplicateSkill(
                  input.name,
                  input.toName,
                  input.host,
                );
                if (!duplicated.ok) throw refusal(duplicated);
                return skillNamed(duplicated.name);
              }),
          ),
        ),
        moveToAgents: api.moveToAgents.handler(({ input, errors }) =>
          runOperation(errors, async () => {
            const before = find(input.name);
            const moved = await operations.moveToAgents(input.name);
            if (!moved.ok) throw refusal(moved);
            const after = find(input.name);
            return { ...(await skillNamed(input.name)), moved: after?.dir !== before?.dir };
          }),
        ),
        resolveFork: api.resolveFork.handler(({ input, errors }) =>
          runOperation(errors, async () => {
            const { name, keep } = input;
            const rows = scan().filter((row) => row.name === name);
            if (rows.length === 0) throw operationProblem(404, 'not-found', 'Skill not found.');
            if (rows.length === 1)
              throw new BrainOperationError({
                status: 409,
                type: 'urn:openknowledge:error:not-forked',
                title: `${name} has no differing copy, so there is nothing to resolve.`,
              });
            const winner = rows.find((row) => row.hosts.includes(keep));
            if (winner === undefined)
              throw operationProblem(
                400,
                'invalid-request',
                `${keep} holds no copy of ${name}, so it cannot be kept.`,
              );
            const losers = rows
              .filter((row) => row !== winner)
              .flatMap((row) =>
                row.hosts.toReversed().map((host) => ({
                  host,
                  expectedContentHash: row.contentHash,
                  selected: operations.selectFolder(name, host),
                })),
              );
            const kept = operations.selectFolder(name, keep);
            const refused = operations.agentsFolderRefusal(
              winner,
              losers.map(({ host }) => host),
            );
            if (refused !== undefined) throw refusal(refused);
            const needed = rows
              .filter((row) => row !== winner)
              .flatMap((row) => [row.dir, ...row.copyDirs])
              .find((dir) => linkInto(resolve(home, dir), resolve(home, winner.dir)) !== undefined);
            if (needed !== undefined)
              throw operationProblem(
                400,
                'invalid-request',
                `The copy of ${name} in ~/${dirname(winner.dir)} has a link to a file in ~/${needed}, so nothing was deleted. Replace that link with the file, then try again.`,
              );
            const gone: string[] = [];
            let keptBefore: { readonly dir: string | undefined } | undefined;
            let linked: { conflicted: readonly string[] } = { conflicted: [] };
            try {
              for (const { host, ...expected } of losers) {
                const removed = await operations.deleteSkill(name, host, { ...expected, kept });
                if (removed.ok) {
                  if (removed.existed) gone.push(host);
                  continue;
                }
                if (removed.removed === true) gone.push(host);
                if (removed.status !== 404) throw refusal(removed);
              }
              keptBefore = { dir: find(name)?.dir };
              const moved = await operations.moveToAgents(name);
              if (!moved.ok) throw refusal(moved);
              const survivor = find(name);
              const targets = losers
                .map(({ host }) => host)
                .filter(
                  (host): host is SkillHostId => host !== 'agents' && isSkillInstallTarget(host),
                );
              if (survivor !== undefined)
                linked = await changing(() =>
                  projectInPlaceSkill({
                    canonicalAbs: resolve(home, survivor.dir),
                    canonicalHash: survivor.contentHash,
                    canonicalRootRel: dirname(survivor.dir),
                    name,
                    cwd: home,
                    targets,
                    mode: 'link',
                    roots: skillProjectionRoots('global'),
                  }),
                );
            } catch (error) {
              const keptNow = find(name)?.dir;
              const keptMoved =
                keptBefore !== undefined &&
                keptNow !== undefined &&
                keptNow !== keptBefore.dir &&
                dirname(keptNow) === AGENTS_SKILLS_ROOT;
              if (gone.length === 0 && !keptMoved) throw error;
              const deleted = [
                ...(gone.length === 0
                  ? []
                  : [
                      `The copies in these AI tool folders were already deleted: ${gone.join(', ')}.`,
                    ]),
                ...(keptMoved ? ['The kept copy was already moved into .agents/skills.'] : []),
              ].join(' ');
              throw new CommittedChangeError(
                error instanceof BrainOperationError
                  ? new BrainOperationError({
                      ...error.problem,
                      title: `${error.problem.title} ${deleted}`,
                    })
                  : operationProblem(503, 'internal', `${messageOf(error)} ${deleted}`),
                'skill-fork-move',
                {},
              );
            }
            return {
              ...(await skillNamed(name)),
              ...replyWarnings(
                linked.conflicted.map((host) => ({
                  code: 'skill_name_conflict',
                  detail: `The link for ${name} in ${host} could not be made.`,
                })),
              ),
            };
          }),
        ),
        import: api.import.handler(
          answeringCreatedOrExisting(({ input, errors }) =>
            runOperation(errors, async () => {
              if (input.files !== undefined) {
                const written = await writeBundle(
                  input.skill ?? '',
                  { files: input.files, companions: input.companions ?? [] },
                  input.source,
                  input.replace === true,
                );
                return {
                  created: written.created,
                  answer: {
                    ...(await skillNamed(written.name)),
                    outcome: written.created ? ('created' as const) : ('replaced' as const),
                    ...studioReplyWarnings(
                      written.warnings,
                      written.warningCodes,
                      'skill_source_not_recorded',
                    ),
                  },
                };
              }
              if (parseSource(input.source)?.kind === 'local')
                throw operationProblem(
                  400,
                  'invalid-request',
                  'A folder path on this computer is not a source. Upload the folder instead.',
                );
              if (input.replace === true)
                throw operationProblem(
                  400,
                  'invalid-request',
                  'Only an inline bundle can replace a Global skill.',
                );
              const requested = input.skill ?? UNNAMED_SOURCE_SKILL;
              const opened = await openSkillSource(
                input.source,
                input.skill === undefined ? [] : [input.skill],
                fetchImpl,
                'only',
                websiteFetch,
              ).catch((error: unknown) => {
                throw skillSourceProblem(error);
              });
              try {
                const picked = opened.picked.get(requested);
                if (picked === undefined || picked.kind === 'not-found')
                  throw namedSkillMissing(picked?.name ?? requested, picked?.available);
                if (picked.kind === 'failed') throw skillSourceProblem(picked.error);
                const { pick } = picked;
                const name = readSkillDirMeta(pick.dir)?.name ?? pick.upstreamSkill;
                if (!isValidAgentSkillName(name) || isReservedForSource(name, input.source))
                  throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
                const held = operations.heldByLinkedOutCopy(name);
                if (held !== undefined) throw refusal(held);
                const imported = await changing(() =>
                  importer.runSkillImport({
                    acquiredDir: pick.dir,
                    scope: 'global',
                    sourceLabel: input.source,
                    ...(opened.ref === undefined ? {} : { ref: opened.ref }),
                    ...(opened.publisher === undefined ? {} : { publisher: opened.publisher }),
                    upstreamSkill: pick.upstreamSkill,
                    ...(pick.subpath === undefined ? {} : { subpath: pick.subpath }),
                    actor: extractActorIdentity({}, undefined),
                  }),
                );
                if (!imported.ok)
                  throw new BrainOperationError(
                    {
                      status: imported.status,
                      type: imported.urn,
                      title: imported.title,
                      ...(imported.detail === undefined
                        ? {}
                        : { options: { detail: imported.detail } }),
                    },
                    { cause: imported.cause },
                  );
                const { body } = imported;
                if (!body.alreadyImported) {
                  const dir = findDir(body.name);
                  if (dir !== null) synced.wroteSkill(resolve(home, dir));
                }
                return {
                  created: body.created,
                  answer: {
                    ...(await skillNamed(body.name)),
                    outcome: body.created
                      ? ('created' as const)
                      : body.alreadyImported
                        ? ('unchanged' as const)
                        : ('replaced' as const),
                    ...studioReplyWarnings(
                      body.warnings,
                      body.warningCodes,
                      'skill_source_not_recorded',
                    ),
                  },
                };
              } finally {
                opened.close();
              }
            }),
          ),
        ),
        reimport: api.reimport.handler(({ input, errors }) =>
          runOperation(errors, async () => {
            const { name, host } = input;
            const {
              entry,
              upstream,
              ref,
              upToDate,
              recordCurrent,
              removedUpstream,
              installedFiles,
              localHash,
              target,
              skillMd,
            } = await upstreamOf(name, host);
            const updated = !upToDate;
            if (updated) {
              editableDir(name, host);
              await writeBundle(
                name,
                await bundleOf(skillMd, upstream.files),
                entry.source,
                true,
                target,
                undefined,
                { removed: removedUpstream, installed: installedFiles },
              );
            }
            if (!target.preferred || recordCurrent)
              return { ...(await skillNamed(name, host)), updated, source: entry.source };
            try {
              await provenance.recordReimport(
                'global',
                name,
                entry,
                {
                  contentHash: upstream.contentHash,
                  files: upstream.files.map((file) => file.path),
                  ...(ref === undefined ? {} : { ref }),
                  ...(upstream.folder === undefined ? {} : { folder: upstream.folder }),
                },
                { kind: 'read', contentHash: localHash },
              );
            } catch (error) {
              return {
                ...(await skillNamed(name, host)),
                updated,
                source: entry.source,
                ...replyWarnings([
                  {
                    code: 'skill_update_not_recorded',
                    detail: `The current version of ${name} could not be recorded (${messageOf(error)}). Retry the reimport to record it.`,
                  },
                ]),
              };
            }
            return { ...(await skillNamed(name, host)), updated, source: entry.source };
          }),
        ),
        upstream: {
          get: api.upstream.get.handler(({ input, errors }) =>
            runOperation(errors, async () => {
              const { absDir, entry, upstream, upToDate } = await upstreamOf(
                input.name,
                input.host,
              );
              return {
                updateAvailable: !upToDate,
                source: entry.source,
                localBody: upToDate
                  ? null
                  : stripFrontmatter(readFileSync(join(absDir, 'SKILL.md'), 'utf-8')).body,
                upstreamBody: upToDate ? null : upstream.body,
              };
            }),
          ),
        },
        files: {
          get: api.files.get.handler(({ input, errors }) =>
            runOperation(errors, () => skillFile(input.name, input.path)),
          ),
          replace: api.files.replace.handler(
            answeringCreatedOrExisting(({ input, errors, signal }) =>
              runOperation(errors, async () => {
                const { name } = input.params;
                const { path } = input.query;
                const { text, ifMatch, ifNoneMatch } = input.body;
                const { dir, abs } = editableFile(name, path);
                return changing(() => {
                  const current = existsSync(abs) ? readFileSync(abs) : undefined;
                  const tag = current === undefined ? undefined : skillFileEtag(current);
                  if (
                    !ifMatchSatisfied(ifMatchHeader(signal), tag, current !== undefined) ||
                    (ifNoneMatch !== undefined && tag !== undefined) ||
                    (ifMatch !== undefined && tag !== ifMatch)
                  )
                    throw errors.PRECONDITION_FAILED({
                      message:
                        tag === undefined
                          ? 'The file no longer exists, so nothing was written.'
                          : ifNoneMatch === undefined
                            ? 'The file changed since it was read, so nothing was written.'
                            : 'A file already exists at that path, so nothing was written.',
                      ...(tag === undefined ? {} : { data: { etag: tag } }),
                    });
                  if (path === 'SKILL.md') tracedWriteFileSync(abs, text);
                  else {
                    const written = applySkillBundleFileWrite({
                      boundary: home,
                      skillsRoot: resolve(home, dirname(dir)),
                      name,
                      relPath: path,
                      content: text,
                    });
                    if (!written.ok) {
                      if (written.error.code === 'WRITE_ERROR')
                        throw new Error(written.error.message);
                      throw operationProblem(400, 'invalid-request', written.error.message);
                    }
                  }
                  synced.wrote(abs, text);
                  return {
                    created: current === undefined,
                    answer: { path, text, etag: skillFileEtag(Buffer.from(text)) },
                  };
                });
              }),
            ),
          ),
          delete: api.files.delete.handler(({ input, errors, signal }) =>
            runOperation(errors, async () => {
              const { name } = input.params;
              const { path } = input.query;
              const { dir, abs } = editableFile(name, path);
              const forget = synced.forgetting(abs);
              const condition = ifMatchHeader(signal);
              const deleted = await changing(() => {
                const removed = applySkillBundleFileDelete({
                  boundary: home,
                  skillsRoot: resolve(home, dirname(dir)),
                  name,
                  relPath: path,
                  assertTarget: (target) => {
                    if (condition === null) return;
                    if (target === undefined) throw ifMatchFailed();
                    if (condition === '*') return;
                    if (!statSync(target).isFile()) throw ifMatchFailed();
                    const etag = skillFileEtag(readFileSync(target));
                    if (!ifMatchSatisfied(condition, etag, true))
                      throw errors.PRECONDITION_FAILED({
                        message: 'The file changed since it was read, so nothing was deleted.',
                        data: { etag },
                      });
                  },
                });
                if (removed.ok) forget();
                return removed;
              });
              if (!deleted.ok) {
                if (deleted.error.code === 'UNLINK_FAILED') throw new Error(deleted.error.message);
                throw operationProblem(400, 'invalid-request', deleted.error.message);
              }
              return { path, existed: deleted.existed };
            }),
          ),
          move: api.files.move.handler(({ input, errors }) =>
            runOperation(errors, async () => {
              const from = input.from.replace(/\\/g, '/');
              const to = input.to.replace(/\\/g, '/');
              const renamed = await operations.renameSkillFile(input.name, from, to);
              if (!renamed.ok) throw refusal(renamed);
              return {
                path: to,
                text: decodeWholeFileUtf8(renamed.bytes) ?? null,
                etag: skillFileEtag(renamed.bytes),
              };
            }),
          ),
        },
        moveScope: api.moveScope.handler(({ input, errors, signal }) =>
          moveScope(input, errors, signal),
        ),
      },
      detectedSkills: {
        list: deviceApi.detectedSkills.list.handler(({ input, errors }) =>
          runOperation(errors, async () => {
            const byPath = new Map(detected().map((skill) => [skill.path, skill]));
            const paths = [...byPath.keys()];
            const releasedCursor = readLocalListCursor(input.cursor, z.string());
            const releasedAfter = releasedCursor.kind === 'read' ? releasedCursor.after : undefined;
            const { names, nextCursor } =
              releasedAfter === undefined
                ? skillNamePage('device-detected', paths, input)
                : skillNamePage(
                    'device-detected',
                    paths.filter((path) => path > releasedAfter),
                    { limit: input.limit },
                  );
            return {
              items: names.flatMap((path) => byPath.get(path) ?? []),
              nextCursor,
              ...(input.includeTotalCount ? { totalCount: byPath.size } : {}),
            };
          }),
        ),
        files: {
          get: deviceApi.detectedSkills.files.get.handler(({ input, errors }) =>
            runOperation(errors, async () => {
              const item = detected().find((skill) => skill.path === input.skillPath);
              const fork =
                item === undefined
                  ? skillRecords(await entries(false))
                      .flatMap((skill) => skill.forks)
                      .find((copy) => copy.path === input.skillPath)
                  : undefined;
              const forkDir = fork && resolve(home, dirname(fork.path));
              const file = await readListedSkillFile(
                item
                  ? { dir: item.path, filePaths: item.filePaths }
                  : forkDir
                    ? {
                        dir: forkDir,
                        filePaths: ['SKILL.md', ...listSkillBundledFilePaths(forkDir)],
                      }
                    : undefined,
                input.path,
              );
              if (file === undefined)
                throw operationProblem(404, 'not-found', 'Skill file not found.');
              return file;
            }),
          ),
        },
      },
    },
  };

  const handler = createPublicApiPolicyHandler(router, {
    maxBodyBytes: SKILL_INLINE_IMPORT_MAX_BODY_BYTES,
  });
  return { handle: (request) => handler.handle(request, {}) };
}
