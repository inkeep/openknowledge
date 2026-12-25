import {
  type FrontmatterMap,
  type FrontmatterValue,
  frontmatterValuesEqual,
} from '../frontmatter/schema.ts';

export type FrontmatterPath = ReadonlyArray<string | number>;

export interface FrontmatterPlace {
  readonly path: FrontmatterPath;
  readonly shown: FrontmatterMap;
}

export function outermostListOn(
  map: FrontmatterMap,
  path: FrontmatterPath,
): FrontmatterValue[] | undefined {
  let node: FrontmatterValue = map;
  for (const step of path) {
    if (Array.isArray(node)) return node;
    if (typeof node !== 'object' || !Object.hasOwn(node, step)) return undefined;
    node = node[step];
  }
  return Array.isArray(node) ? node : undefined;
}

export function placeOfSameItem(
  index: number,
  from: readonly FrontmatterValue[],
  to: readonly FrontmatterValue[],
): number | undefined {
  const isSame = (entry: FrontmatterValue) => frontmatterValuesEqual(entry, from[index]);
  if (index < to.length && isSame(to[index])) return index;
  const places = to.flatMap((entry, place) => (isSame(entry) ? [place] : []));
  return places.length === 1 && from.filter(isSame).length === 1 ? places[0] : undefined;
}

export function followPlace(
  path: FrontmatterPath,
  before: FrontmatterValue | undefined,
  after: FrontmatterValue | undefined,
  isOwnChange: boolean,
): FrontmatterPath | null {
  const [step, ...rest] = path;
  if (step === undefined || frontmatterValuesEqual(before, after)) return path;
  if (Array.isArray(before)) {
    if (!Array.isArray(after)) return null;
    const index = Number(step);
    const isOwnEdit =
      isOwnChange &&
      before.length === after.length &&
      before.every((entry, at) => at === index || frontmatterValuesEqual(entry, after[at]));
    const now = isOwnEdit ? index : placeOfSameItem(index, before, after);
    if (now === undefined) return null;
    const inside = followPlace(rest, before[index], after[now], isOwnChange);
    return inside && [now, ...inside];
  }
  if (typeof before !== 'object') return path;
  const next = typeof after === 'object' && !Array.isArray(after) ? after[step] : undefined;
  const inside = followPlace(rest, before[step], next, isOwnChange);
  return inside && [step, ...inside];
}
