import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { markdownToPlainText } from '@inkeep/openknowledge-core';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../../../test-support/temp-dir.test-helper.ts';
import { migrateCommand } from '../../migrate.ts';
import { makeTree, read } from './mktree.test-helper.ts';

const tempDir = createTempDirFactory(afterAll);
const a = 'a'.repeat(32);
const b = 'b'.repeat(32);
const c = 'c'.repeat(32);
const d = 'd'.repeat(32);
const first = `Project (Project%20${a}.md)`;
const second = `Project (Project%20${b}.md)`;

beforeEach(({ onTestFinished }) => {
  const code = process.exitCode;
  onTestFinished(() => {
    process.exitCode = code;
  });
});

async function apply(root: string, ...flags: string[]) {
  process.exitCode = 0;
  using output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await migrateCommand().parseAsync(['notion', root, '--apply', '--json', ...flags], {
    from: 'user',
  });
  const report: unknown = JSON.parse(output.mock.calls.flat().join(''));
  return { code: process.exitCode, report };
}

async function expectReview(root: string, page = 'Tasks') {
  const table = read(root, `${page}.md`);
  const csv = read(root, `${page}_all.csv`);
  expect(await apply(root, '--remove-csv')).toMatchObject({
    code: 3,
    report: {
      applied: true,
      skippedTables: [join(root, `${page}.md`)],
      csvsRemoved: 0,
      filesChanged: 0,
    },
  });
  expect(read(root, `${page}.md`)).toBe(table);
  expect(read(root, `${page}_all.csv`)).toBe(csv);
}

async function expectCleanup(root: string) {
  const table = read(root, 'Tasks.md');
  expect(existsSync(join(root, 'Tasks_all.csv'))).toBe(true);
  expect(await apply(root, '--remove-csv')).toMatchObject({
    code: 0,
    report: {
      applied: true,
      filesChanged: 0,
      csvsRemoved: 1,
      skippedTables: [],
      unresolvedLinks: [],
    },
  });
  expect(existsSync(join(root, 'Tasks_all.csv'))).toBe(false);
  expect(read(root, 'Tasks.md')).toBe(table);
}

function csv(cell: string) {
  return `Task,Project\nDraft,${cell.includes(',') ? `"${cell}"` : cell}\n`;
}

function tasks(cell: string) {
  return makeTree(tempDir('ok-migrate-'), {
    'Tasks_all.csv': csv(cell),
    'Tasks/Draft.md': '# Draft\n',
    [`Project ${a}.md`]: '# Project\n',
    [`Project ${b}.md`]: '# Project\n',
  });
}

test.each([
  ['a relation moves to another page with the same title', first, second],
  ['a Notion URL identifies another exported page', first, `Project (https://www.notion.so/${b})`],
  [
    'a Notion URL identifies a page outside the export',
    first,
    `Project (https://www.notion.so/${c})`,
  ],
  ['the title and target both change', first, `New (Project%20${b}.md)`],
  ['the target is missing', first, 'Project (Missing.md)'],
  ['the fragment changes', first, `Project (Project%20${a}.md#details)`],
  ['two same-title relations switch places', `${first}, ${second}`, `${second}, ${first}`],
])('keeps the CSV for review when %s', async (_, before, after) => {
  const root = tasks(before);
  expect((await apply(root)).code).toBe(0);
  const original = read(root, 'Tasks.md');
  expect(original).toContain(`[Project](Project%20${a}.md)`);

  writeFileSync(join(root, 'Tasks_all.csv'), csv(after));
  await expectReview(root);
});

test.each(['Project%20', './%50roject%20'])(
  'removes an unchanged CSV and keeps the link spelled %s',
  async (spelling) => {
    const root = tasks(first);
    expect((await apply(root)).code).toBe(0);
    const original = read(root, 'Tasks.md');
    expect(original).toContain(`[Project](Project%20${a}.md)`);
    const edited = original.replace('Project%20', spelling);
    if (edited !== original) writeFileSync(join(root, 'Tasks.md'), edited);
    await expectCleanup(root);
  },
);

test('accepts a Notion URL for the same exported file', async () => {
  const root = tasks(first);
  expect((await apply(root)).code).toBe(0);
  expect(read(root, 'Tasks.md')).toContain(`[Project](Project%20${a}.md)`);
  writeFileSync(join(root, 'Tasks_all.csv'), csv(`Project (https://www.notion.so/${a}?pvs=21)`));
  await expectCleanup(root);
});

test('keeps the CSV when the same row title now identifies another page', async () => {
  const root = makeTree(tempDir('ok-migrate-'), {
    'Tasks_all.csv': 'Task,Status\nDraft,Open\n',
    'Tasks/A.md': '# Draft\n',
    'Tasks/B.md': '# Other\n',
  });
  expect((await apply(root)).code).toBe(0);
  const original = read(root, 'Tasks.md');
  expect(original).toContain('[Draft](Tasks/A.md)');

  writeFileSync(join(root, 'Tasks/A.md'), '# Other\n');
  writeFileSync(join(root, 'Tasks/B.md'), '# Draft\n');
  await expectReview(root);
});

test('preserves a hand-edited relation link and the CSV', async () => {
  const root = tasks(first);
  expect((await apply(root)).code).toBe(0);
  const edited = read(root, 'Tasks.md').replace(a, b);
  expect(edited).toContain(`[Project](Project%20${b}.md)`);
  writeFileSync(join(root, 'Tasks.md'), edited);
  await expectReview(root);
});

test('keeps both files if a previously unique Notion ID becomes ambiguous', async () => {
  const cell = `Project (https://www.notion.so/${a})`;
  const root = tasks(cell);
  expect((await apply(root)).code).toBe(0);
  const page = read(root, 'Tasks.md');
  expect(page).toContain(`[Project](Project%20${a}.md)`);
  writeFileSync(join(root, `Other ${a}.md`), '# Project\n');
  await expectReview(root);
});

test.each([`Sites/Main%20Hall%20${a}.md`, `https://www.notion.so/${a}?pvs=21`])(
  'keeps the fragment and leaves no migration metadata after stripping IDs from %s',
  async (href) => {
    const cell = (fragment: string) => csv(`Hall (${href}#${fragment})`);
    const root = makeTree(tempDir('ok-migrate-'), {
      'Tasks_all.csv': cell('map'),
      'Tasks/Draft.md': '# Draft\n',
      [`Sites/Main Hall ${a}.md`]: '# Hall\n',
      'Index.md': '[Tasks](Tasks_all.csv)\n',
    });
    expect((await apply(root, '--strip-ids')).code).toBe(0);
    const original = read(root, 'Tasks.md');
    expect(original).toContain('[Hall](Sites/Main%20Hall.md#map)');
    expect(original).not.toContain('[notion:');
    expect(markdownToPlainText(original).trim()).toBe('Tasks\nTask | Project\nDraft | Hall');
    expect(read(root, 'Tasks_all.csv')).toBe(cell('map'));
    expect(read(root, 'Index.md')).toBe('[Tasks](Tasks.md)\n');

    const path = join(root, 'Tasks_all.csv');
    writeFileSync(path, cell('hours'));
    await expectReview(root);

    writeFileSync(path, cell('map'));
    await expectCleanup(root);
    expect(read(root, 'Index.md')).toBe('[Tasks](Tasks.md)\n');
  },
);

test.each([
  {
    kept: 'page IDs after a name conflict',
    href: `Sites%20${c}/Project%20${a}.md`,
    pages: [`Sites ${c}/Project ${a}.md`, `Sites ${c}/Project ${b}.md`],
    link: `Sites/Project%20${a}.md`,
    changed: `Sites%20${c}/Project%20${b}.md`,
  },
  {
    kept: 'folder IDs after a name conflict',
    href: `Sites%20${c}/Project%20${a}.md`,
    pages: [`Sites ${c}/Project ${a}.md`, `Sites ${d}/Plan ${b}.md`],
    link: `Sites%20${c}/Project.md`,
    changed: `Sites%20${d}/Plan%20${b}.md`,
  },
])('compares a retained CSV when stripping kept $kept', async ({ href, pages, link, changed }) => {
  const root = makeTree(tempDir('ok-migrate-'), {
    'Tasks_all.csv': csv(`Project (${href})`),
    'Tasks/Draft.md': '# Draft\n',
    ...Object.fromEntries(pages.map((path) => [path, '# Project\n'])),
  });
  await apply(root, '--strip-ids');
  expect(read(root, 'Tasks.md')).toContain(`[Project](${link})`);

  writeFileSync(join(root, 'Tasks_all.csv'), csv(`Project (${changed})`));
  await expectReview(root);

  writeFileSync(join(root, 'Tasks_all.csv'), csv(`Project (${href})`));
  await expectCleanup(root);
});

test('checks the full stripped path before removing a retained CSV', async () => {
  const existing =
    '# Tasks\n\n| Task | Project |\n| --- | --- |\n| [Draft](Tasks/Draft.md) | [Project](Sites/Project.md) |\n';
  const root = makeTree(tempDir('ok-migrate-'), {
    'Tasks_all.csv': csv(`Project (Other%20${a}/Project%20${b}.md)`),
    'Tasks/Draft.md': '# Draft\n',
    'Sites/Project.md': '# Project\n',
    'Sites/Other.md': '# Other\n',
    'Other/Project.md': '# Project\n',
    'Tasks.md': existing,
  });
  await expectReview(root);

  writeFileSync(join(root, 'Tasks_all.csv'), csv(`Project (Sites%20${a}/Other%20${b}.md)`));
  await expectReview(root);

  writeFileSync(join(root, 'Tasks_all.csv'), csv(`Project (Sites%20${a}/Project%20${b}.md)`));
  await expectCleanup(root);
});

test.each([
  [
    'still has its ID',
    'Tasks',
    'Work/Project.md',
    `Work%20${a}/Project%20${b}.md`,
    `Work/Project ${b}.md`,
  ],
  ['is in the parent folder', 'Work/Tasks', 'Project.md', `../Project%20${b}.md`, 'Project.md'],
  [
    'is missing from the parent folder',
    'Work/Tasks',
    'Project.md',
    `../Project%20${b}.md`,
    'Plan.md',
  ],
])(
  'keeps the CSV after stripping when the same-title page %s',
  async (_, page, saved, href, other) => {
    const root = makeTree(tempDir('ok-migrate-'), {
      [`${page}_all.csv`]: csv(`Project (${href})`),
      [`${page}.md`]: `# Tasks\n\n| Task | Project |\n| --- | --- |\n| [Draft](Tasks/Draft.md) | [Project](${saved}) |\n`,
      [`${page}/Draft.md`]: '# Draft\n',
      'Work/Project.md': '# Project\n',
      [other]: '# Project\n',
    });
    await expectReview(root, page);
  },
);

test('keeps the saved page when a Notion URL has no remaining ID to resolve', async () => {
  const root = makeTree(tempDir('ok-migrate-'), {
    'Tasks_all.csv': csv(`Project (https://www.notion.so/${a})`),
    'Tasks/Draft.md': '# Draft\n',
    [`Project ${a}.md`]: '# Project\n',
  });
  expect((await apply(root, '--strip-ids')).code).toBe(0);
  const original = read(root, 'Tasks.md');
  expect(original).toContain('[Project](Project.md)');
  writeFileSync(join(root, 'Tasks_all.csv'), csv(`Project (https://www.notion.so/${b})`));
  writeFileSync(join(root, 'Tasks.md'), original.replace('Project.md', 'Gone.md'));
  await expectReview(root);

  writeFileSync(join(root, 'Tasks.md'), original);
  await expectCleanup(root);
});

test('keeps the CSV if the saved row page no longer resolves', async () => {
  const root = makeTree(tempDir('ok-migrate-'), {
    'Tasks_all.csv': 'Task,Status\nDraft,Open\n',
    'Tasks.md': '# Tasks\n\n| Task | Status |\n| --- | --- |\n| [Draft](Tasks/Gone.md) | Open |\n',
  });
  await expectReview(root);
});
