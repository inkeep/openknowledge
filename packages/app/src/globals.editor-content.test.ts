import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, test } from 'vitest';
import {
  blankComments,
  type CssBlock,
  collectBlocks,
  readGlobalsCssRaw,
} from './globals-css.test-helper';

const EDITOR_CONTENT_IMPORT = '@inkeep/openknowledge-core/editor-content.css';
const EDITOR_CONTENT_CSS = readFileSync(
  createRequire(import.meta.url).resolve(EDITOR_CONTENT_IMPORT),
  'utf-8',
);
const GLOBALS_CSS = readGlobalsCssRaw();

function declarationNames(block: CssBlock): string[] {
  return block.declarations
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '' && !statement.startsWith('@'))
    .map((statement) => statement.slice(0, statement.indexOf(':')).trim());
}

function tokensRead(css: string): string[] {
  const declared = new Set(collectBlocks(css).flatMap(declarationNames));
  const read = [...blankComments(css).matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]);
  return [...new Set(read)].filter(
    (name): name is string => name !== undefined && !declared.has(name),
  );
}

describe('the shared editor content stylesheet', () => {
  test('stays plain CSS: no Tailwind syntax, no @import and no url()', () => {
    expect(EDITOR_CONTENT_CSS).not.toMatch(
      /@(?:apply|theme|custom-variant|variant|tailwind|import|source|utility|plugin|layer|reference|config)\b/,
    );
    expect(EDITOR_CONTENT_CSS).not.toContain('url(');
  });

  test('is imported by globals.css before its first rule, where the bundler inlines it', () => {
    const source = blankComments(GLOBALS_CSS);
    const importAt = source.indexOf(`@import "${EDITOR_CONTENT_IMPORT}";`);
    const firstRule = source.search(/^[^@\s][^{;]*\{/m);
    expect(importAt).toBeGreaterThan(-1);
    expect(firstRule).toBeGreaterThan(importAt);
  });

  test('reads only tokens that globals.css declares in :root or a @theme block, so light mode has a value', () => {
    const reads = tokensRead(EDITOR_CONTENT_CSS);
    const declared = new Set(
      collectBlocks(GLOBALS_CSS)
        .filter(
          (block) =>
            block.ancestors.length === 0 &&
            (block.prelude === ':root' || block.prelude.startsWith('@theme')),
        )
        .flatMap(declarationNames),
    );
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((name) => !declared.has(name))).toEqual([]);
  });
});
