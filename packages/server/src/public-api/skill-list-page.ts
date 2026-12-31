import { readLocalListCursor } from '@inkeep/openknowledge-core/local-api';
import { z } from 'zod';
import { keyedCursor } from '../bounded-list-cursor.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { CURSOR_DIGEST_PATTERN, cursorDigest } from '../cursor-digest.ts';

const INVALID_SKILL_CURSOR =
  'This cursor is not a nextCursor the skill list issued for this brain. List again from the first page.';

const Digest = z.string().regex(CURSOR_DIGEST_PATTERN);

const SkillPositionSchema = z.union([
  z.tuple([Digest, z.string().min(1)]),
  z.tuple([Digest, z.string().min(1), Digest]),
]);

type SkillPosition = z.infer<typeof SkillPositionSchema>;

export interface SkillNamePage {
  readonly names: readonly string[];
  readonly nextCursor: string | null;
  readonly totalCount: number;
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function namesAfter(sorted: readonly string[], position: SkillPosition): readonly string[] {
  if (position.length === 2) return sorted.filter((name) => byCodeUnit(name, position[1]) > 0);
  const [, prefix, digest] = position;
  const at = sorted.findIndex((name) => name.startsWith(prefix) && cursorDigest(name) === digest);
  return at === -1
    ? sorted.filter((name) => byCodeUnit(name, prefix) > 0 && !name.startsWith(prefix))
    : sorted.slice(at + 1);
}

export function skillNamePage(
  brainId: string,
  names: Iterable<string>,
  request: { readonly cursor?: string; readonly limit: number },
): SkillNamePage {
  const brain = cursorDigest(brainId);
  const read = readLocalListCursor(request.cursor, SkillPositionSchema);
  if (read.kind === 'malformed' || (read.after !== undefined && read.after[0] !== brain))
    throw operationProblem(400, 'invalid-request', INVALID_SKILL_CURSOR);
  const sorted = [...new Set(names)].sort(byCodeUnit);
  const remaining = read.after === undefined ? sorted : namesAfter(sorted, read.after);
  const page = remaining.slice(0, request.limit);
  const last = page.at(-1);
  return {
    names: page,
    nextCursor:
      remaining.length > page.length && last !== undefined ? keyedCursor([brain], last) : null,
    totalCount: sorted.length,
  };
}
