import { describe, expect, test } from 'vitest';
import type { Brain } from './brain-paths';
import {
  buildSendToAiInputForActiveTarget,
  resolveActiveTargetAbsPath,
  resolveActiveTargetRelativePath,
} from './file-menu-target-resolvers';

const WORKSPACE: Brain = {
  contentDir: '/Users/test/project',
  pathSeparator: '/',
};

const DOC = { kind: 'doc', target: 'specs/foo.mdx', documentPath: 'specs/foo.mdx' } as const;
const FOLDER_INDEX = {
  kind: 'folder-index',
  target: 'specs',
  folderPath: 'specs',
  documentPath: 'specs/index.md',
  noteKind: 'canonical-index',
} as const;
const FOLDER = { kind: 'folder', target: 'reports', folderPath: 'reports' } as const;
const ASSET = {
  kind: 'asset',
  target: 'media/foo.png',
  assetPath: 'media/foo.png',
  mediaKind: null,
} as const;
const MISSING = { kind: 'missing', target: 'gone' } as const;

test.each([
  ['a document', DOC, 'specs/foo.mdx'],
  ["a folder's own page", FOLDER_INDEX, 'specs/index.md'],
  ['a folder', FOLDER, 'reports'],
  ['an asset', ASSET, 'media/foo.png'],
])('Copy path gives %s its path in the brain and on this computer', (_name, target, path) => {
  expect(resolveActiveTargetRelativePath(target)).toBe(path);
  expect(resolveActiveTargetAbsPath(target, WORKSPACE)).toBe(`/Users/test/project/${path}`);
});

test.each([
  ['nothing', null],
  ['a missing page', MISSING],
])('with %s open, Copy path gives the brain folder', (_name, target) => {
  expect(resolveActiveTargetRelativePath(target)).toBe('');
  expect(resolveActiveTargetAbsPath(target, WORKSPACE)).toBe('/Users/test/project');
});

describe('buildSendToAiInputForActiveTarget', () => {
  test('null scope (brain) returns brain-scoped handoff input', () => {
    const input = buildSendToAiInputForActiveTarget(null, WORKSPACE);
    expect(input).not.toBeNull();
    expect(input?.docContext).toBeNull();
    expect(input?.projectDir).toBe('/Users/test/project');
    expect(input?.docPath).toBe('');
  });

  test('folder scope returns folder-scoped handoff input with contentDir brainDir + relative path', () => {
    const input = buildSendToAiInputForActiveTarget(FOLDER, WORKSPACE);
    expect(input).not.toBeNull();
    expect(input?.docContext).toBeNull();
    expect(input?.folderRelativePath).toBe('reports');
    expect(input?.projectDir).toBe('/Users/test/project');
  });

  test.each([
    ['a document', DOC, 'specs/foo.mdx'],
    ["a folder's own page", FOLDER_INDEX, 'specs/index.md'],
  ])('Open with AI hands off %s as a file', (_name, target, path) => {
    const input = buildSendToAiInputForActiveTarget(target, WORKSPACE);
    expect(input?.docContext?.relativePath).toBe(path);
    expect(input?.docPath).toBe(`/Users/test/project/${path}`);
  });

  test('there is nothing to hand off for an asset or a missing page, or before the brain folder is known', () => {
    expect(buildSendToAiInputForActiveTarget(ASSET, WORKSPACE)).toBeNull();
    expect(buildSendToAiInputForActiveTarget(MISSING, WORKSPACE)).toBeNull();
    expect(buildSendToAiInputForActiveTarget(DOC, null)).toBeNull();
    expect(buildSendToAiInputForActiveTarget(FOLDER, null)).toBeNull();
  });
});

describe('buildSendToAiInputForActiveTarget — skill targets', () => {
  const workspace = { contentDir: '/proj', workspaceRoot: '/proj' } as never;

  test('a skill preview hands off the SKILL, not nothing', () => {
    const input = buildSendToAiInputForActiveTarget(
      {
        kind: 'skill-preview',
        target: 'linked//abs/dir/write-skill',
        flavor: 'linked',
        source: '/abs/dir/write-skill',
        name: 'write-skill',
        subtitle: '',
        level: 'project',
      } as never,
      workspace,
    );
    expect(input?.skill).toEqual({ name: 'write-skill', scope: 'project' });
  });

  test('a skill-file target hands off its skill at the file tab scope', () => {
    const input = buildSendToAiInputForActiveTarget(
      {
        kind: 'skill-file',
        target: 'global/grill-me/references/x.md',
        scope: 'global',
        name: 'grill-me',
        path: 'references/x.md',
      } as never,
      workspace,
    );
    expect(input?.skill).toEqual({ name: 'grill-me', scope: 'global' });
  });
});

test('a skill preview without a level falls back to project scope', () => {
  const input = buildSendToAiInputForActiveTarget(
    {
      kind: 'skill-preview',
      target: 'detected//x/ai-sdk',
      flavor: 'detected',
      source: '/x',
      name: 'ai-sdk',
      subtitle: '',
    } as never,
    { contentDir: '/proj', workspaceRoot: '/proj' } as never,
  );
  expect(input?.skill).toEqual({ name: 'ai-sdk', scope: 'project' });
});
