import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { ownerOf } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { useQuery } from '@tanstack/react-query';
import { useAccountReadRoot } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { discoveredSkillsReadOptions } from '@/lib/data/skill-registry-reads';

export function useOpenKnowledgeSkills(enabled = true): {
  readonly skills: readonly SkillSearchResult[];
  readonly isPending: boolean;
  readonly failed: boolean;
} {
  const listed = useQuery(
    { ...discoveredSkillsReadOptions(useAccountReadRoot()), enabled },
    queryClient,
  );
  const skills = (listed.data?.items ?? [])
    .map((skill) => ({
      id: `${skill.source}/${skill.name}`,
      name: skill.name,
      source: skill.source,
      description: skill.description ?? '',
      installs: skill.installs,
      publisher: ownerOf(skill.source),
    }))
    .sort((a, b) => (b.installs ?? -1) - (a.installs ?? -1));

  return {
    skills,
    isPending: listed.isPending,
    failed: listed.isError,
  };
}
