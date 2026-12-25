import { describe, expect, test } from 'vitest';
import {
  addPathShimBlock,
  pathShimBinDir,
  pathShimBlockLabel,
  pathShimFishConfFileName,
  pathShimHomeDirName,
  pathShimMadeFile,
  pathShimMarkerPath,
  removePathShimBlocks,
  retiredPathShimBlockLabels,
  retiredPathShimFishConfFileNames,
} from './path-shim-layout.ts';

describe('path shim layout', () => {
  test('Stable lives under ~/.openknowledge and keeps its marker, block and fish file', () => {
    expect(pathShimHomeDirName('stable')).toBe('.openknowledge');
    expect(pathShimBinDir('stable', '/Users/a/')).toBe('/Users/a/.openknowledge/bin');
    expect(pathShimMarkerPath('stable', '/Users/a')).toBe(
      '/Users/a/Library/Application Support/OpenKnowledge/path-install.json',
    );
    expect(pathShimBlockLabel('stable')).toBe('openknowledge cli');
    expect(pathShimFishConfFileName('stable')).toBe('openknowledge.fish');
  });

  test('Beta lives under ~/.openknowledge-beta with its own block and fish file', () => {
    expect(pathShimHomeDirName('beta')).toBe('.openknowledge-beta');
    expect(pathShimBinDir('beta', '/Users/a')).toBe('/Users/a/.openknowledge-beta/bin');
    expect(pathShimMarkerPath('beta', '/Users/a')).toBe(
      '/Users/a/.openknowledge-beta/path-install.json',
    );
    expect(pathShimBlockLabel('beta')).toBe('openknowledge beta cli');
    expect(pathShimFishConfFileName('beta')).toBe('openknowledge-beta.fish');
  });

  test.each([
    ['stable', 'open-knowledge cli', 'open-knowledge.fish'],
    ['beta', 'open-knowledge beta cli', 'open-knowledge-beta.fish'],
    ['cloud', 'open-knowledge cloud cli', 'open-knowledge-cloud.fish'],
    ['dev', 'open-knowledge dev cli', 'open-knowledge-dev.fish'],
  ] as const)(
    '%s still recognizes the block and fish file the open-knowledge command wrote',
    (channel, label, fish) => {
      expect(retiredPathShimBlockLabels(channel)).toEqual([label]);
      expect(retiredPathShimFishConfFileNames(channel)).toEqual([fish]);
    },
  );
});

describe('Stable Linux marker layout', () => {
  test.each([
    [undefined, '/home/a/.config/OpenKnowledge/path-install.json'],
    ['', '/home/a/.config/OpenKnowledge/path-install.json'],
    ['relative', '/home/a/.config/OpenKnowledge/path-install.json'],
    ['../relative', '/home/a/.config/OpenKnowledge/path-install.json'],
    ['/settings', '/settings/OpenKnowledge/path-install.json'],
    ['/settings/', '/settings/OpenKnowledge/path-install.json'],
  ])('uses the Linux config directory for XDG_CONFIG_HOME=%s', (xdg, expected) => {
    expect(pathShimMarkerPath('stable', '/home/a', 'linux', xdg)).toBe(expected);
  });

  test('leaves macOS and isolated channels unchanged', () => {
    expect(pathShimMarkerPath('stable', '/Users/a', 'darwin', '/settings')).toBe(
      '/Users/a/Library/Application Support/OpenKnowledge/path-install.json',
    );
    expect(pathShimMarkerPath('beta', '/home/a', 'linux', '/settings')).toBe(
      '/home/a/.openknowledge-beta/path-install.json',
    );
    expect(pathShimMarkerPath('dev', '/home/a', 'linux', '/settings')).toBe(
      '/home/a/.openknowledge-dev/path-install.json',
    );
  });
});

const BLOCK = '# >>> openknowledge cli >>>\n. env.sh\n# <<< openknowledge cli <<<\n';

test.each([
  ['an empty file', ''],
  ['a file that ends in one line break', 'export A=1\n'],
  ['a file without a last line break', 'export A=1'],
  ['a file that ends in blank lines', 'export A=1\n\n\n'],
])('adding and removing the block leaves %s as it was, however often', (_, text) => {
  let current = text;
  for (let round = 0; round < 3; round++) {
    const added = addPathShimBlock(current, BLOCK);
    expect(added).toContain(BLOCK);
    current = removePathShimBlocks(added, 'stable');
    expect(current).toBe(text);
  }
});

test.each([
  ['a file that adding the block created', addPathShimBlock(null, BLOCK), true],
  ['a block an earlier version put at the start of the file', `${BLOCK}\n`, true],
  ['an empty file of their own', addPathShimBlock('', BLOCK), false],
  [
    'a created file its owner added a line to',
    `${addPathShimBlock(null, BLOCK)}export A=1\n`,
    false,
  ],
  ['a file without the block', '', false],
])('whether adding the block made the file: %s', (_, text, made) => {
  expect(pathShimMadeFile(text, 'stable')).toBe(made);
});

test.each([
  ['lines added after the block', `a\n\n${BLOCK}\nb\n`, 'a\nb\n'],
  [
    'lines added after a block that followed a last line without a break',
    `a\n${BLOCK}\nb\n`,
    'a\nb\n',
  ],
  ['lines moved up to the block', `a\n${BLOCK}b\n`, 'a\nb\n'],
  ['a block without the blank line after it', `a\n\n${BLOCK}`, 'a\n'],
  [
    'a block under the retired label beside the current one',
    `a\n${BLOCK.replaceAll('openknowledge cli', 'open-knowledge cli')}${BLOCK}`,
    'a\n',
  ],
  ['no block', 'a\n\n\nb', 'a\n\n\nb'],
])('removing keeps every line of its owner: %s', (_, text, left) => {
  expect(removePathShimBlocks(text, 'stable')).toBe(left);
});

test('an empty file of their own that two apps added blocks to is empty again after both removals', () => {
  const beta = BLOCK.replaceAll('openknowledge cli', 'openknowledge beta cli');
  const both = addPathShimBlock(addPathShimBlock('', BLOCK), beta);
  expect(removePathShimBlocks(removePathShimBlocks(both, 'stable'), 'beta')).toBe('');
  expect(removePathShimBlocks(removePathShimBlocks(both, 'beta'), 'stable')).toBe('');
});

test('OSS owns a new shim and has no previously installed block or fish file', () => {
  expect(pathShimBinDir('oss', '/home/a')).toBe('/home/a/.openknowledge-oss/bin');
  expect(pathShimMarkerPath('oss', '/home/a')).toBe('/home/a/.openknowledge-oss/path-install.json');
  expect(pathShimBlockLabel('oss')).toBe('openknowledge oss cli');
  expect(pathShimFishConfFileName('oss')).toBe('openknowledge-oss.fish');
  expect(retiredPathShimBlockLabels('oss')).toEqual([]);
  expect(retiredPathShimFishConfFileNames('oss')).toEqual([]);
});
