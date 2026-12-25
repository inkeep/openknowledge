import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import type { QueryState } from '@tanstack/react-query';
import {
  type DocumentView,
  docNavigationTarget,
  hashFromDocNavigationTarget,
} from '@/components/navigation-targets';
import {
  readSkillList,
  type SkillList,
  shownSkillScopes,
  skillListState,
  watchSkillLists,
} from '@/lib/data/skill-lists';
import { hashFromSkillPreview } from '@/lib/doc-hash';
import { skillEntryLivePath } from '@/lib/managed-artifact-doc-name';

interface SkillNameInfo {
  scope: SkillScope;
  path: string;
  description?: string;
  managed?: boolean;
  absolutePath?: string;
}

function namesIn(skills: readonly SkillsListEntry[]): Map<string, SkillNameInfo> {
  const names = new Map<string, SkillNameInfo>();
  for (const { name, scope, path, description, managed, absolutePath } of skills) {
    if (names.has(name)) continue;
    names.set(name, {
      scope,
      path,
      ...(description !== undefined && description.trim() !== '' ? { description } : {}),
      ...(managed === true ? { managed } : {}),
      ...(absolutePath !== undefined ? { absolutePath } : {}),
    });
  }
  return names;
}

function askForSkillLists(): void {
  for (const scope of shownSkillScopes()) void readSkillList(scope).catch(() => {});
}

function awaitsFirstAnswer({ status, errorUpdateCount }: QueryState<SkillList>): boolean {
  return status === 'pending' && errorUpdateCount === 0;
}

export function subscribeSkillNames(onChange: () => void): () => void {
  const listed = () =>
    shownSkillScopes().map((scope) => {
      const list = skillListState(scope);
      return list?.data?.skills ?? (list === undefined || awaitsFirstAnswer(list));
    });
  let seen = listed();
  return watchSkillLists(() => {
    const next = listed();
    if (next.length === seen.length && next.every((skills, index) => skills === seen[index]))
      return;
    seen = next;
    onChange();
  });
}

export function skillRefNavHashForHit(
  name: string,
  hit: SkillNameInfo,
  view: DocumentView,
): string {
  if (hit.managed === true && hit.absolutePath !== undefined) {
    const cut = Math.max(hit.absolutePath.lastIndexOf('/'), hit.absolutePath.lastIndexOf('\\'));
    return hashFromSkillPreview({
      flavor: 'builtin',
      source: cut > 0 ? hit.absolutePath.slice(0, cut) : hit.absolutePath,
      name,
      subtitle: '',
      level: hit.scope,
    });
  }
  return hashFromDocNavigationTarget(
    docNavigationTarget(skillEntryLivePath({ scope: hit.scope, name, path: hit.path }), view),
  );
}

export function getSkillNameSnapshot(
  readFrom: SkillScope = 'project',
): Map<string, SkillNameInfo> | null {
  const lists = shownSkillScopes()
    .toSorted((a, b) => Number(b === readFrom) - Number(a === readFrom))
    .map((scope) => skillListState(scope));
  if (lists.some((list) => list === undefined || awaitsFirstAnswer(list))) return null;
  return namesIn(lists.flatMap((list) => list?.data?.skills ?? []));
}

export function getSkillNamesForScope(scope: SkillScope): Map<string, SkillNameInfo> | null {
  askForSkillLists();
  const list = skillListState(scope)?.data;
  return list === undefined ? null : namesIn(list.skills);
}
