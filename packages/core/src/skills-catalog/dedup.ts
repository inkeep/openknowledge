import type { EditorId } from '../constants/editors.ts';
import type { SkillScope } from '../schemas/api/tags-search.ts';

export type SkillHostId = EditorId | 'agents';

export const SKILL_CANONICAL_PRECEDENCE: readonly SkillHostId[] = [
  'agents',
  'claude',
  'cursor',
  'codex',
  'opencode',
  'pi',
  'copilot',
];

export interface SkillOccurrence {
  readonly name: string;
  readonly scope: SkillScope;
  readonly editor: SkillHostId;
  readonly contentHash: string;
  readonly identityDiscriminator?: string;
  readonly preferredSource?: boolean;
  readonly viaLink?: boolean;
}

export interface SkillIdentityGroup<T extends SkillOccurrence = SkillOccurrence> {
  readonly name: string;
  readonly scope: SkillScope;
  readonly contentHash: string;
  readonly canonical: T;
  readonly copies: readonly T[];
  readonly isFork: boolean;
}

export function skillHostPrecedenceRank(host: SkillHostId): number {
  const i = SKILL_CANONICAL_PRECEDENCE.indexOf(host);
  return i === -1 ? SKILL_CANONICAL_PRECEDENCE.length : i;
}

export function compareSkillPrecedence(a: SkillOccurrence, b: SkillOccurrence): number {
  return (
    Number(a.viaLink === true) - Number(b.viaLink === true) ||
    Number(b.preferredSource === true) - Number(a.preferredSource === true) ||
    skillHostPrecedenceRank(a.editor) - skillHostPrecedenceRank(b.editor) ||
    a.editor.localeCompare(b.editor)
  );
}

const SEP = '|';

export function groupSkillsByIdentity<T extends SkillOccurrence>(
  occurrences: readonly T[],
): SkillIdentityGroup<T>[] {
  const byKey = new Map<string, T[]>();
  const identitiesPerSkill = new Map<string, Set<string>>();

  for (const occ of occurrences) {
    const skillKey = `${occ.scope}${SEP}${occ.name}`;
    const key = [skillKey, occ.contentHash, occ.identityDiscriminator ?? ''].join(SEP);
    let members = byKey.get(key);
    if (!members) {
      members = [];
      byKey.set(key, members);
    }
    members.push(occ);
    let identities = identitiesPerSkill.get(skillKey);
    if (!identities) {
      identities = new Set();
      identitiesPerSkill.set(skillKey, identities);
    }
    identities.add(key);
  }

  const groups: SkillIdentityGroup<T>[] = [];
  for (const members of byKey.values()) {
    const sorted = [...members].sort(compareSkillPrecedence);
    const canonical = sorted[0];
    if (!canonical) continue;
    groups.push({
      name: canonical.name,
      scope: canonical.scope,
      contentHash: canonical.contentHash,
      canonical,
      copies: sorted.slice(1),
      isFork: (identitiesPerSkill.get(`${canonical.scope}${SEP}${canonical.name}`)?.size ?? 1) > 1,
    });
  }
  return groups.sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.name.localeCompare(b.name) ||
      a.contentHash.localeCompare(b.contentHash) ||
      (a.canonical.identityDiscriminator ?? '').localeCompare(
        b.canonical.identityDiscriminator ?? '',
      ),
  );
}
