import { describe, expect, test } from 'vitest';

import { isNewItemShortcut, newItemDestination } from './NewItemDialog';

function composeNewItemPath(args: Parameters<typeof newItemDestination>[0]) {
  const destination = newItemDestination(args);
  if (!destination.ok) throw new Error(destination.reason);
  return destination.path;
}

test.each([
  '',
  '   ',
  'foo/../bar.md',
  '..',
  '/abs.md',
  'a\\b.md',
  'a\0b.md',
  'a/ /b',
  'a'.repeat(254),
  'trailing.',
  'folder/',
])('rejects invalid file destination %j', (fileName) => {
  expect(newItemDestination({ kind: 'file', initialDir: '', fileName })).toMatchObject({
    ok: false,
    field: 'file',
  });
});
test('shows the same final destination for equivalent input before checking collisions', () => {
  const create = (fileName: string) =>
    composeNewItemPath({ kind: 'file', initialDir: 'docs', fileName });
  expect(create(' a // b ')).toBe('docs/a/b.md');
  expect(create('a/b.md')).toBe(create(' a // b '));
  expect(create(' .private ')).toBe('docs/.private.md');
  expect(create(' planning .md ')).toBe('docs/planning .md');
});
test('identifies a reserved folder before the first file is created', () => {
  expect(
    newItemDestination({ kind: 'folder', initialDir: '', folderName: 'a//aux', fileName: 'home' }),
  ).toMatchObject({ ok: false, field: 'folder', segment: 'aux' });
});

test.each([
  { fileName: 'note.md', initialDir: '', becomes: 'note.md' },
  { fileName: '  guide  ', initialDir: 'docs', becomes: 'docs/guide.md' },
  { fileName: 'component.mdx', initialDir: 'a/b', becomes: 'a/b/component.mdx' },
  { fileName: 'test.py', initialDir: 'tools', becomes: 'tools/test.py' },
  { fileName: 'src/Makefile', initialDir: 'tools', becomes: 'tools/src/Makefile' },
  { fileName: 'DOCKERFILE', initialDir: '', becomes: 'DOCKERFILE' },
  { fileName: 'config.YAML', initialDir: '', becomes: 'config.YAML' },
  { fileName: 'v2.final', initialDir: '', becomes: 'v2.final.md' },
])('a file named $fileName in "$initialDir" becomes $becomes', ({ becomes, ...typed }) => {
  expect(composeNewItemPath({ kind: 'file', ...typed })).toBe(becomes);
});

test.each([
  { folderName: 'proj', fileName: 'index.md', initialDir: '', becomes: 'proj/index.md' },
  {
    folderName: '  guides  ',
    fileName: ' home ',
    initialDir: 'docs',
    becomes: 'docs/guides/home.md',
  },
])(
  'a folder named $folderName in "$initialDir" with the first file $fileName becomes $becomes',
  ({ becomes, ...typed }) => {
    expect(composeNewItemPath({ kind: 'folder', ...typed })).toBe(becomes);
  },
);

describe('isNewItemShortcut', () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, key: 'n', code: 'KeyN' };

  test('Cmd+N on BODY matches', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          metaKey: true,
          target: { tagName: 'BODY' },
        },
        'mac',
      ),
    ).toBe(true);
  });

  test('Ctrl+N on BODY matches on Windows/Linux', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          ctrlKey: true,
          target: { tagName: 'BODY' },
        },
        'windowsLinux',
      ),
    ).toBe(true);
  });

  test('Ctrl+Alt+N browser fallback still matches', () => {
    expect(
      isNewItemShortcut({
        ...base,
        ctrlKey: true,
        altKey: true,
        target: { tagName: 'DIV' },
      }),
    ).toBe(true);
  });

  test('Cmd+Alt+N browser fallback still matches', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        altKey: true,
        key: 'Dead',
        target: { tagName: 'BODY' },
      }),
    ).toBe(true);
  });

  test('uppercase key value still matches when Shift is not held', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          metaKey: true,
          key: 'N',
          target: { tagName: 'BODY' },
        },
        'mac',
      ),
    ).toBe(true);
  });

  test('does not match Cmd+Shift+N because New Folder owns that shortcut', () => {
    expect(
      isNewItemShortcut(
        {
          ...base,
          metaKey: true,
          shiftKey: true,
          key: 'N',
          target: { tagName: 'BODY' },
        },
        'mac',
      ),
    ).toBe(false);
  });

  test('blocked when target is INPUT', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        target: { tagName: 'INPUT' },
      }),
    ).toBe(false);
  });

  test('blocked when target is TEXTAREA', () => {
    expect(
      isNewItemShortcut({
        ...base,
        ctrlKey: true,
        target: { tagName: 'TEXTAREA' },
      }),
    ).toBe(false);
  });

  test('blocked when target is contenteditable', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        target: { tagName: 'DIV', isContentEditable: true },
      }),
    ).toBe(false);
  });

  test('does not match without Cmd/Ctrl', () => {
    expect(
      isNewItemShortcut({
        ...base,
        altKey: true,
        key: 'n',
        target: { tagName: 'BODY' },
      }),
    ).toBe(false);
  });

  test('does not match other keys', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        altKey: true,
        key: 'm',
        code: 'KeyM',
        target: { tagName: 'BODY' },
      }),
    ).toBe(false);
  });

  test('tolerates null target', () => {
    expect(
      isNewItemShortcut({
        ...base,
        metaKey: true,
        altKey: true,
        target: null,
      }),
    ).toBe(true);
  });
});
