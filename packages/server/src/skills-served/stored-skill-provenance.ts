import { Buffer } from 'node:buffer';
import { SKILL_SERVE_MAX_BYTES, type SkillLockEntry } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  byRelPath,
  skillBundleContentHash,
  startSkillBundleHash,
} from '@inkeep/openknowledge-core/skills-catalog/bundle-hash';
import { sourceWithoutCredentials } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { patchSkillMd } from '../content/skill-content.ts';
import { getLogger } from '../runtime-logger.ts';
import {
  contentHashOf,
  differsFromImport,
  renamedSkillEntry,
  type SkillContentRead,
  type SkillRenameHashes,
  withRecordedFolder,
  withStoredHash,
} from '../skill-reimport-plan.ts';
import type {
  SkillBaselineHistory,
  SkillImportRecordStore,
  SkillImportRecords,
} from '../storage/providers.ts';
import { exceedsServingLimits, type ServedSkill, type SkillCatalog } from './catalog.ts';
import type {
  StoredSkillRead,
  StudioSkillProvenanceHost,
  StudioSkillReads,
} from './studio-provenance.ts';

async function servedSkillBundle(
  catalog: SkillCatalog,
  folder: string,
  store?: StudioSkillReads,
  companionPaths?: ReadonlySet<string>,
  renameTo?: string,
): Promise<StoredSkillRead & { renamedHash?: string }> {
  const opening = await catalog.openServedSkill(folder, companionPaths);
  if (opening.kind === 'oversized') return { kind: 'oversized' };
  if (opening.kind !== 'opened') return { kind: 'unreadable' };
  const { pages, assets } = opening;
  const skillMd = pages.find((page) => page.path === `${folder}/SKILL.md`);
  if (!skillMd) return { kind: 'unreadable' };
  const text = async (page: { readonly path: DocumentPath; readonly text: string }) => {
    if (!store) return page.text;
    const head = await store.readStoredHead(page.path);
    return head.ok ? head.content : renameTo === undefined ? page.text : undefined;
  };
  const relPath = (path: string) => path.slice(folder.length + 1);
  const companions = [
    ...pages
      .filter((page) => page !== skillMd)
      .map((page) => ({ relPath: relPath(page.path), read: () => text(page) })),
    ...assets.map((asset) => ({ relPath: relPath(asset.path), read: asset.read })),
  ];
  const manifest = await text(skillMd);
  if (manifest === undefined) return { kind: 'unreadable' };
  const hash = startSkillBundleHash(manifest);
  const patched = renameTo === undefined ? undefined : patchSkillMd(manifest, { name: renameTo });
  const renamed = patched?.ok ? startSkillBundleHash(patched.text) : undefined;
  let bytes = Buffer.byteLength(manifest);
  for (const file of companions.toSorted(byRelPath)) {
    const content = await file.read();
    if (content === undefined) return { kind: 'unreadable' };
    bytes += Buffer.byteLength(content);
    if (bytes > SKILL_SERVE_MAX_BYTES) return { kind: 'oversized' };
    hash.add(file.relPath, content);
    renamed?.add(file.relPath, content);
  }
  return {
    kind: 'read',
    skillMd: manifest,
    files: companions.map((file) => file.relPath),
    contentHash: hash.digest(),
    ...(renamed && { renamedHash: renamed.digest() }),
  };
}

export async function servedSkillContent(
  catalog: SkillCatalog,
  skill: ServedSkill,
): Promise<SkillContentRead> {
  if (exceedsServingLimits(skill)) return { kind: 'oversized' };
  return servedSkillBundle(catalog, skill.path);
}

export function storedSkillBundle(
  store: StudioSkillReads,
  folder: string,
  companionPaths?: ReadonlySet<string>,
): Promise<StoredSkillRead> {
  return servedSkillBundle(store.catalog, folder, store, companionPaths);
}

export async function skillRenameHashes(
  store: StudioSkillReads,
  folder: string,
  toName: string,
): Promise<SkillRenameHashes | undefined> {
  try {
    const skill = await servedSkillBundle(store.catalog, folder, store, undefined, toName);
    if (skill.kind === 'read' && skill.renamedHash !== undefined)
      return { before: skill.contentHash, after: skill.renamedHash, files: skill.files };
  } catch (err) {
    getLogger('skills').warn(
      { event: 'skill-provenance.local-hash-failed', operation: 'rename', folder, err },
      'could not hash the stored skill before its rename; its recorded hash stays as it is',
    );
  }
  return undefined;
}

export function bundleHash(
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
) {
  const skillMd = files.find((file) => file.path === 'SKILL.md');
  return skillBundleContentHash(
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(skillMd?.bytes),
    files
      .filter((file) => file !== skillMd)
      .map((file) => ({ relPath: file.path, content: null, bytes: file.bytes })),
  );
}

function recordOf(records: SkillImportRecords, name: string): SkillLockEntry | undefined {
  return Object.hasOwn(records, name) ? records[name] : undefined;
}

export function storedSkillProvenanceHost(options: {
  readonly records: SkillImportRecordStore;
  readonly baselines?: Pick<SkillBaselineHistory, 'revertableSkills'>;
}): StudioSkillProvenanceHost {
  const { records, baselines } = options;
  return {
    forStore: (store) => {
      const change = async (update: (current: SkillImportRecords) => SkillImportRecords) =>
        records.change(update, await store.authority());
      return {
        bundleHash,
        importedByHash: async (contentHash) =>
          Object.entries(await records.read()).find(
            ([, entry]) => entry.contentHash === contentHash,
          )?.[0],
        imported: async (record, folder) => {
          const localHash =
            record.localHash ?? contentHashOf(await storedSkillBundle(store, folder));
          const entry: SkillLockEntry = {
            source: sourceWithoutCredentials(record.source),
            contentHash: record.contentHash,
            files: [...record.files],
            ...(record.ref === undefined ? {} : { ref: record.ref }),
            ...(record.publisher === undefined ? {} : { publisher: record.publisher }),
            ...(record.skill === undefined ? {} : { skill: record.skill }),
            ...(record.subpath === undefined ? {} : { subpath: record.subpath }),
            ...(record.baselineRef === undefined ? {} : { baselineRef: record.baselineRef }),
            importedAt: new Date().toISOString(),
            importedBy: store.importedBy,
            ...(localHash === undefined ? {} : { localHash }),
          };
          await change((current) => ({ ...current, [record.name]: entry }));
        },
        renamed: async (fromName, toName, hashes) => {
          await change((current) => {
            const entry = recordOf(current, fromName);
            if (entry === undefined) return current;
            const { [fromName]: _moved, ...rest } = current;
            return { ...rest, [toName]: renamedSkillEntry(entry, hashes) };
          });
        },
        recordedSource: async (name) => {
          const entry = recordOf(await records.read(), name);
          return entry === undefined ? null : { entry, fetchFrom: entry.source };
        },
        storedSkill: (folder) => storedSkillBundle(store, folder),
        gitTracked: async () => undefined,
        reimported: async (name, entry, record, folder) => {
          const stored = await storedSkillBundle(store, folder);
          await change((current) => {
            const { ref: _ref, ...kept } = withRecordedFolder(
              recordOf(current, name) ?? entry,
              record.folder,
            );
            return {
              ...current,
              [name]: withStoredHash(
                {
                  ...kept,
                  contentHash: record.contentHash,
                  files: [...record.files],
                  ...(record.ref === undefined ? {} : { ref: record.ref }),
                  ...(record.baselineRef === undefined ? {} : { baselineRef: record.baselineRef }),
                  importedAt: new Date().toISOString(),
                  importedBy: store.importedBy,
                },
                stored,
              ),
            };
          });
        },
      };
    },
    forList: (catalog) => {
      let recorded: Promise<SkillImportRecords> | undefined;
      let revertable: Promise<ReadonlySet<string>> | undefined;
      const revertableOf = (all: SkillImportRecords) => {
        revertable ??=
          baselines?.revertableSkills(
            Object.entries(all).map(([name, entry]) =>
              entry.baselineRef === undefined ? { name } : { name, baselineRef: entry.baselineRef },
            ),
          ) ?? Promise.resolve(new Set<string>());
        return revertable;
      };
      return {
        fields: async (skill) => {
          recorded ??= records.read();
          const all = await recorded;
          const entry = recordOf(all, skill.name);
          if (entry === undefined) return {};
          const modified =
            entry.localHash !== undefined &&
            differsFromImport(entry, await servedSkillContent(catalog, skill));
          const reverts =
            entry.baselineRef !== undefined && (await revertableOf(all)).has(skill.name);
          return {
            origin: {
              source: sourceWithoutCredentials(entry.source),
              publisher: entry.publisher ?? null,
              skill: entry.skill ?? null,
              importedAt: entry.importedAt,
              autoUpdate: entry.autoUpdate ?? null,
            },
            ...(modified ? { modified: true } : {}),
            ...(reverts ? { revertable: true } : {}),
          };
        },
        flush: () => {},
      };
    },
  };
}
