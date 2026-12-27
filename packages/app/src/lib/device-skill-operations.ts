import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import { type SkillHostIdArg, SkillHostIdArgSchema } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { lookupNotSent, notFound, PageRefusal, refusalOf } from '@/lib/brain-call-failure';
import { skillFolder, storedSkillsList } from '@/lib/brain-skill-answers';
import { emitSkillsChanged } from '@/lib/documents-events';
import { nextPageQuery } from '@/lib/list-pages';
import {
  ANOTHER_SKILL_COPY_IN_USE,
  readEverySkill,
  skillFileChanged,
  skillFileExists,
} from '@/lib/skill-operation-shared';
import type {
  SayingWhichCopy,
  SkillCopy,
  SkillFileSave,
  SkillOperations,
} from '@/lib/skill-operations';
import { globalSkillPathHost } from '@/lib/skill-scope';

type DeviceSkills = LocalEndpointClient['device']['skills'];
type DeviceSkillCalls = Omit<DeviceSkills, 'rename' | 'duplicate'> & {
  readonly rename: SayingWhichCopy<DeviceSkills['rename'], 'host'>;
  readonly duplicate: SayingWhichCopy<DeviceSkills['duplicate'], 'host'>;
};
type DetectedSkillCalls = LocalEndpointClient['device']['detectedSkills'];
type CallOptions = { readonly signal?: AbortSignal };

function deviceHost(host: string | undefined): SkillHostIdArg | undefined {
  if (host === undefined) return undefined;
  const known = SkillHostIdArgSchema.safeParse(host);
  if (known.success) return known.data;
  throw new PageRefusal(400, 'invalid-request', t`This action is unavailable on this server`);
}

async function refuseUnlessListedCopy(
  skills: DeviceSkillCalls,
  { name, host }: SkillCopy,
  options: CallOptions,
): Promise<void> {
  if (host === undefined) return;
  const { hosts, forks } = await lookupNotSent(skills.get({ name }, options));
  if (hosts.includes(host)) return;
  emitSkillsChanged();
  throw forks.length > 0
    ? new PageRefusal(409, 'skill-forked', t(ANOTHER_SKILL_COPY_IN_USE))
    : new PageRefusal(409, 'concurrent-operation', t`Nothing changed.`);
}

async function saveDeviceSkillFile(
  skills: DeviceSkillCalls,
  { name, host, path, content, base, createOnly }: SkillFileSave,
  options: CallOptions,
) {
  await refuseUnlessListedCopy(skills, { name, host }, options);
  let ifMatch: string | undefined;
  if (createOnly !== true && base !== undefined) {
    const current = await lookupNotSent(skills.files.get({ name, path }, options));
    if (current.text !== base) throw skillFileChanged();
    ifMatch = current.etag;
  }
  try {
    const saved = await skills.files.replace(
      {
        params: { name },
        query: { path },
        body: {
          text: content,
          ...(createOnly === true ? { ifNoneMatch: '*' } : {}),
          ...(ifMatch === undefined ? {} : { ifMatch }),
        },
      },
      options,
    );
    return { path: saved.path };
  } catch (error) {
    if (refusalOf(error)?.status !== 412) throw error;
    throw createOnly === true ? skillFileExists(path) : skillFileChanged();
  }
}

async function differingCopyPath(
  skills: DeviceSkillCalls,
  { name, host }: SkillCopy,
  options: CallOptions,
): Promise<string | undefined> {
  if (host === undefined) return undefined;
  const { hosts, forks } = await skills.get({ name }, options);
  if (hosts.includes(host)) return undefined;
  const named = forks.find((fork) => fork.host === host);
  if (named !== undefined) return named.path;
  const alike = await skills.get({ name, host: deviceHost(host) }, options);
  const copy = forks.find((fork) => alike.hosts.includes(fork.host));
  if (copy === undefined) throw new PageRefusal(404, 'not-found', 'HTTP 404');
  return copy.path;
}

export function deviceSkillOperations(
  skills: DeviceSkillCalls,
  detected: DetectedSkillCalls,
  options: CallOptions,
): SkillOperations {
  return {
    list: async () => {
      const listed = storedSkillsList(
        await readEverySkill((cursor) => skills.list(nextPageQuery(cursor), options)),
        'global',
      );
      const home = globalThis.window?.okDesktop?.config.homeDirectory;
      if (home === undefined) return listed;
      return {
        ...listed,
        skills: listed.skills.map((skill) => ({
          ...skill,
          absolutePath: `${home}/${skill.path}`,
        })),
      };
    },
    read: (name) => skills.get({ name, includeContent: true }, options),
    record: (name) => skills.get({ name }, options),
    folderOf: async (name) => {
      try {
        return skillFolder((await skills.get({ name }, options)).path);
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    create: ({ name, description }) =>
      skills.replace(
        { name, frontmatter: { name, description }, body: '', createOnly: true },
        options,
      ),
    rename: async ({ name, host, toName }) =>
      skills.rename({ name, host: deviceHost(host), toName }, options),
    duplicate: async ({ name, host, toName }) =>
      skills.duplicate({ name, host: deviceHost(host), toName }, options),
    delete: async ({ name, host, path }) => {
      const copy = deviceHost(host ?? globalSkillPathHost(path));
      return skills.delete(
        { params: { name }, query: copy === undefined ? {} : { host: copy } },
        options,
      );
    },
    moveToAgents: (name) => skills.moveToAgents({ name }, options),
    import: (input) => skills.import(input, options),
    reimport: (name) => skills.reimport({ name }, options),
    readFile: async ({ name, host, path }) => {
      const skillPath = await differingCopyPath(skills, { name, host }, options);
      const { text, etag } =
        skillPath === undefined
          ? await skills.files.get({ name, path }, options)
          : await detected.files.get({ skillPath, path }, options);
      if (text === null) throw new PageRefusal(415, 'invalid-request', 'HTTP 415');
      return { text, revision: etag };
    },
    saveFile: (save) => saveDeviceSkillFile(skills, save, options),
    deleteFile: async ({ name, host, path }) => {
      await refuseUnlessListedCopy(skills, { name, host }, options);
      return skills.files.delete({ params: { name }, query: { path } }, options);
    },
    moveFile: async ({ name, host, from, to }) => {
      await refuseUnlessListedCopy(skills, { name, host }, options);
      return { from, to: (await skills.files.move({ name, from, to }, options)).path };
    },
  };
}
