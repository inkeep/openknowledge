import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { ownerOf } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { useQuery } from '@tanstack/react-query';
import { useAccountReadRoot } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { popularSkillsReadOptions } from '@/lib/data/skill-registry-reads';

const POPULAR_SKILLS_LIMIT = 24;

export function usePopularSkills(): {
  readonly skills: readonly SkillSearchResult[];
  readonly isPending: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
} {
  const { data, isPending, isError, refetch } = useQuery(
    popularSkillsReadOptions(useAccountReadRoot(), POPULAR_SKILLS_LIMIT),
    queryClient,
  );

  return {
    skills: (data?.items ?? []).map((row) => ({
      id: `${row.source}/${row.name}`,
      name: row.name,
      source: row.source,
      description: row.description ?? '',
      installs: row.installs,
      publisher: ownerOf(row.source),
    })),
    isPending,
    failed: isError,
    retry: () => void refetch(),
  };
}
