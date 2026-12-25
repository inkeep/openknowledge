import { type DocumentListEntry, DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  computeAncestors,
  defaultInitialDir,
  filterVisibleEntries,
  hasConfigPathSegment,
  isHiddenByHiddenFilesToggle,
  toFileEntries,
} from './file-tree-utils';

test.each([
  ['.openknowledge', true],
  ['.openknowledge/config.yml', true],
  ['notes/.openknowledge/templates/starter', true],
  ['notes/.Open-Knowledge/templates', true],
  ['notes/.ok/templates', true],
  ['notes/.okay/file', false],
  ['notes/.openknowledge-old/file', false],
  ['ok/file', false],
])('hasConfigPathSegment(%s) is %s', (path, reserved) => {
  expect(hasConfigPathSegment(path)).toBe(reserved);
});

test.each([
  { path: null, ancestors: [], folder: '' },
  { path: '', ancestors: [], folder: '' },
  { path: 'README', ancestors: [], folder: '' },
  { path: 'docs/guide', ancestors: ['docs'], folder: 'docs' },
  { path: 'a/b/c/d', ancestors: ['a', 'a/b', 'a/b/c'], folder: 'a/b/c' },
])('$path lies in the folders $ancestors', ({ path, ancestors, folder }) => {
  expect(computeAncestors(path)).toEqual(ancestors);
  expect(defaultInitialDir(path)).toBe(folder);
});

describe('which entries Files lists', () => {
  const listed = [
    { kind: 'document', documentPath: 'notes/todo' },
    { kind: 'document', documentPath: 'planning .md' },
    { kind: 'document', documentPath: 'notes..v2.md' },
    { kind: 'asset', path: 'src/main.rs' },
    { kind: 'file', path: 'LICENSE' },
    { kind: 'folder', path: 'guides' },
  ];
  const hidden = [
    { kind: 'document', documentPath: '.private.md' },
    { kind: 'document', documentPath: '.claude/agents/foo' },
    { kind: 'document', documentPath: 'brain/.archived/note' },
    { kind: 'folder', path: '.claude' },
    { kind: 'asset', path: 'brain/.private/diagram.svg' },
    { kind: 'asset', path: 'opencode.json' },
    { kind: 'asset', path: 'tools/opencode.json' },
    { kind: 'folder', path: '.agents/skills/consolidate-notes' },
    { kind: 'document', documentPath: '.claude/skills/release-notes/references/x' },
    { kind: 'asset', path: '.codex/skills/release-notes/scripts/run.sh' },
  ];
  const onThisDiskOnly = [
    { kind: 'folder', path: '.git', localOnly: true as const },
    { kind: 'asset', path: '.openknowledge/config.yml', localOnly: true as const },
  ];
  const never = [
    { kind: 'document', documentPath: '' },
    { kind: 'folder', path: '' },
    { kind: 'folder', path: '.openknowledge' },
    { kind: 'asset', path: 'docs/.openknowledge/config.yml' },
    { kind: 'document', documentPath: '.scratch/.openknowledge/wip' },
    { kind: 'document', documentPath: 'docs/.ok/templates/spec' },
    { kind: 'folder', path: '.OPEN-KNOWLEDGE' },
  ];
  const entries: Parameters<typeof filterVisibleEntries>[0] = [
    ...listed,
    ...hidden,
    ...onThisDiskOnly,
    ...never,
  ];

  test('hidden files are left out unless they are shown, and configuration folders always', () => {
    expect(filterVisibleEntries(entries)).toEqual(listed);
    expect(filterVisibleEntries(entries, { showHiddenFiles: false })).toEqual(listed);
    expect(filterVisibleEntries(entries, { showHiddenFiles: true })).toEqual([
      ...listed,
      ...hidden,
      ...onThisDiskOnly,
    ]);
  });

  test('a missing row is put down to the hidden files setting only when that setting would show it', () => {
    const skillsAndTemplates = [
      { documentPath: '__skill__/global/writer' },
      { documentPath: '__template__/.private/meeting-notes' },
    ];
    for (const entry of hidden) expect(isHiddenByHiddenFilesToggle(entry, false)).toBe(true);
    for (const entry of [...listed, ...never, ...skillsAndTemplates])
      expect(isHiddenByHiddenFilesToggle(entry, false)).toBe(false);
    for (const entry of [...listed, ...hidden, ...never])
      expect(isHiddenByHiddenFilesToggle(entry, true)).toBe(false);
  });
});

describe('toFileEntries', () => {
  const modified = '2026-06-12T00:00:00.000Z';

  test('maps schema-parsed wire entries to per-kind FileEntry shapes', () => {
    const wire = [
      {
        kind: 'document',
        documentPath: 'brain/note',
        path: 'brain/note.mdx',
        docExt: '.mdx',
        size: 7,
        modified,
        isSymlink: true,
        targetPath: 'brain/canonical.mdx',
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        referencedBy: ['brain/note'],
        size: 9,
        modified,
      },
      {
        kind: 'asset',
        path: 'images/demo.mp4',
        assetExt: '.mp4',
        mediaKind: 'video',
        referencedBy: [],
        size: 3,
        modified,
      },
      { kind: 'folder', path: 'team', size: 0, modified, hasChildren: true },
      {
        kind: 'folder',
        path: 'alias-A',
        size: 0,
        modified,
        hasChildren: true,
        isSymlink: true,
        targetPath: 'canonical-folder',
      },
    ].map((entry) => DocumentListEntrySchema.parse(entry));

    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'document',
        documentPath: 'brain/note',
        docExt: '.mdx',
        size: 7,
        modified,
        isSymlink: true,
        targetPath: 'brain/canonical.mdx',
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        mediaKind: null,
        size: 9,
        modified,
        referencedBy: ['brain/note'],
      },
      {
        kind: 'asset',
        path: 'images/demo.mp4',
        assetExt: '.mp4',
        mediaKind: 'video',
        size: 3,
        modified,
        referencedBy: [],
      },
      {
        kind: 'folder',
        path: 'team',
        size: 0,
        modified,
        hasChildren: true,
        isSymlink: false,
        targetPath: null,
      },
      {
        kind: 'folder',
        path: 'alias-A',
        size: 0,
        modified,
        hasChildren: true,
        isSymlink: true,
        targetPath: 'canonical-folder',
      },
    ]);
  });

  test('carries the listing upload state onto uploading and unfinished assets only', () => {
    const wire = [
      {
        kind: 'asset',
        path: 'clips/demo.mp4',
        assetExt: '.mp4',
        referencedBy: [],
        state: 'uploading',
        modified,
      },
      {
        kind: 'asset',
        path: 'docs/spec.pdf',
        assetExt: '.pdf',
        referencedBy: ['notes/spec'],
        state: 'incomplete',
        modified,
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        referencedBy: [],
        size: 9,
        modified,
      },
    ].map((entry) => DocumentListEntrySchema.parse(entry));

    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'asset',
        path: 'clips/demo.mp4',
        assetExt: '.mp4',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
      {
        kind: 'asset',
        path: 'docs/spec.pdf',
        assetExt: '.pdf',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: ['notes/spec'],
        uploadState: 'incomplete',
      },
      {
        kind: 'asset',
        path: 'images/logo.png',
        assetExt: '.png',
        mediaKind: null,
        size: 9,
        modified,
        referencedBy: [],
      },
    ]);
    expect(toFileEntries(wire)[2]).not.toHaveProperty('uploadState');
  });

  test('lists an entry of a kind it does not know as a plain file, drops a preview type it does not know, and shows an upload state it does not know as uploading', () => {
    const wire = [
      { kind: 'mount', path: 'shared/drive.bin', size: 4, modified },
      {
        kind: 'asset',
        path: 'models/cube.glb',
        assetExt: '.glb',
        mediaKind: 'model',
        referencedBy: [],
        state: 'scanning',
        modified,
      },
    ].map((entry) => DocumentListEntrySchema.parse(entry));

    expect(toFileEntries(wire)).toEqual([
      {
        kind: 'asset',
        path: 'shared/drive.bin',
        assetExt: 'bin',
        mediaKind: null,
        size: 4,
        modified,
        referencedBy: [],
      },
      {
        kind: 'asset',
        path: 'models/cube.glb',
        assetExt: '.glb',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
    ]);
  });

  test('skips entries the static type admits but the wire refine forbids', () => {
    const malformed: DocumentListEntry[] = [
      {
        kind: 'document',
        path: 'notes/unnamed.md',
        docExt: '.md',
        size: 1,
        modified,
        isSymlink: false,
        targetPath: null,
      },
      {
        kind: 'asset',
        path: 'images/orphan.png',
        docExt: '.md',
        size: 1,
        modified,
        isSymlink: false,
        targetPath: null,
      },
    ];
    expect(toFileEntries(malformed)).toEqual([]);
  });
});
