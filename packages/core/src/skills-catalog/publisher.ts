import { isRetiredPackListing } from '../constants/skills.ts';
import type { SkillSearchResult } from './schema.ts';
import { ownerOf } from './source-fields.ts';

const ROW = /href="\/([^"/]+)\/([^"/]+)\/([^"/?#]+)"([\s\S]*?)<\/a>/g;
const CANONICAL =
  /<link\b[^>]*\brel="canonical"[^>]*\bhref="https:\/\/www\.skills\.sh\/([\w.-]+\/[\w.-]+)"/;
const COUNT = /<span[^>]*font-mono[^>]*>\s*(\d[\d,]*(?:\.\d+)?)([KM]?)\s*<\/span>/;
const COUNT_UNITS: Readonly<Record<string, number>> = { K: 1_000, M: 1_000_000 };

function printedCount(row: string): number | null {
  const [, digits, unit = ''] = COUNT.exec(row) ?? [];
  if (digits === undefined) return null;
  return Math.round(Number(digits.replaceAll(',', '')) * (COUNT_UNITS[unit] ?? 1));
}

export function parseSkillsShPublisherPage(
  html: string,
  requestedSource: string,
): { readonly source: string; readonly skills: SkillSearchResult[] } {
  const source = CANONICAL.exec(html)?.[1] ?? requestedSource;
  const byId = new Map<string, SkillSearchResult>();
  ROW.lastIndex = 0;
  for (let m = ROW.exec(html); m !== null; m = ROW.exec(html)) {
    const [, owner, repo, skillId, rest] = m;
    if (!owner || !repo || !skillId || !rest) continue;
    if (`${owner}/${repo}` !== source) continue;
    if (isRetiredPackListing(skillId, source)) continue;
    const id = `${source}/${skillId}`;
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      name: skillId,
      source,
      description: '',
      installs: printedCount(rest),
      publisher: ownerOf(source),
    });
  }
  return {
    source,
    skills: [...byId.values()].sort((a, b) => (b.installs ?? -1) - (a.installs ?? -1)),
  };
}
