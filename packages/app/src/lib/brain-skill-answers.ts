import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';

type SkillOutputs = PublicApiOutputs['brains']['skills'];
type ListedSkill = SkillOutputs['list']['items'][number];

function withoutNulls<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null));
}

type StoredScope = 'project' | 'global';

function storedSkill(
  skill: ListedSkill,
  hostAliases: Readonly<Record<string, string>>,
  scope: StoredScope,
) {
  const { description, size, unservableReason, origin, plugin } = skill;
  return {
    name: skill.name,
    ...(description === null ? {} : { description }),
    scope,
    path: skill.path,
    installed: true,
    hosts: skill.hosts,
    hubOffered: true,
    linkMode: true,
    ...(skill.symlinkedHosts.length > 0 ? { symlinkedHosts: skill.symlinkedHosts } : {}),
    ...(Object.keys(hostAliases).length > 0 ? { hostAliases } : {}),
    ...(size === null ? {} : { size }),
    ...(skill.filePaths.length > 0 ? { filePaths: skill.filePaths } : {}),
    ...(skill.forks.length > 0 ? { conflictHosts: skill.forks.map((fork) => fork.host) } : {}),
    ...(unservableReason === null
      ? {}
      : { unservableReason: unservableReason.replaceAll('_', '-') }),
    ...(skill.managed ? { managed: true } : {}),
    ...(origin === null ? {} : { origin: withoutNulls(origin) }),
    ...(skill.modified ? { modified: true } : {}),
    ...(skill.revertable ? { revertable: true } : {}),
    ...(plugin === null ? {} : { plugin: withoutNulls(plugin) }),
  };
}

export function storedSkillsList(
  { items, etag, hostAliases }: SkillOutputs['list'],
  scope: StoredScope,
) {
  return {
    skills: items.flatMap((skill) => [
      storedSkill(skill, hostAliases, scope),
      ...skill.forks.map((fork) => ({
        name: skill.name,
        ...(fork.description === null ? {} : { description: fork.description }),
        scope,
        path: fork.path,
        ...(scope === 'global' ? { hostQualifier: fork.host } : {}),
        installed: true,
        hosts: [fork.host],
        hubOffered: true,
        linkMode: true,
        conflictHosts: skill.hosts,
      })),
    ]),
    truncated: false,
    ...(etag === null ? {} : { revision: etag }),
  };
}

export type StoredSkillsList = ReturnType<typeof storedSkillsList>;

export function skillFolder(skillMdPath: string): string {
  return skillMdPath.replace(/\/SKILL\.md$/u, '');
}
