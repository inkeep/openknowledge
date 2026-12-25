import type { FileTreeSortEntry } from '@pierre/trees';
import { expect, test } from 'vitest';
import { createSkillSortComparator } from '@/lib/skill-sort';

const compare = createSkillSortComparator(
  new Map([
    ['Project', 'project'],
    ['Global', 'global'],
  ]),
  new Set(['Project/alpha']),
  new Set(['Project/eng', 'Project/ponytail']),
  new Set([
    'Project/skill-2',
    'Project/skill-10',
    'Project/eng/browser',
    'Project/ponytail/audit',
    'Global/build',
  ]),
);

function entry(path: string): FileTreeSortEntry {
  const isDirectory = path.endsWith('/');
  const segments = (isDirectory ? path.slice(0, -1) : path).split('/');
  return { basename: segments.at(-1) ?? '', depth: segments.length, isDirectory, path, segments };
}

test.each([
  ['the brain comes before what is deep inside Global', ['Project/', 'Global/build/SKILL.md']],
  ['what is deep inside the brain comes before Global', ['Project/skill-2/SKILL.md', 'Global/']],
  [
    'your own skills come by number, then those found in a tool',
    ['Project/skill-2/', 'Project/skill-10/', 'Project/alpha/'],
  ],
  [
    'groups come after your own skills, by name',
    ['Project/skill-2/SKILL.md', 'Project/eng/browser/SKILL.md', 'Project/ponytail/audit/SKILL.md'],
  ],
  [
    'inside a skill SKILL.md leads, then folders, then files',
    ['Project/skill-2/SKILL.md', 'Project/skill-2/refs/', 'Project/skill-2/aaa.md'],
  ],
  [
    'a SKILL.md deeper in a skill is a file like any other',
    ['Project/skill-2/sub/aaa.md', 'Project/skill-2/sub/SKILL.md'],
  ],
])('%s', (_rule, order) => {
  for (const [index, first] of order.entries())
    for (const later of order.slice(index + 1))
      expect(
        [compare(entry(first), entry(later)), compare(entry(later), entry(first))].map(Math.sign),
        `${first} before ${later}`,
      ).toEqual([-1, 1]);
});
