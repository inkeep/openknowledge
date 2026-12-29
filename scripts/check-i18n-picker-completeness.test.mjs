import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  formatCoverageTable,
  formatShortfalls,
  measureCoverage,
  readPickerLocales,
} from './check-i18n-picker-completeness.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCALES_TS = join(OK_ROOT, 'packages/core/src/i18n/locales.ts');

const catalogOf = (entries) => new Map(Object.entries(entries));

describe('picker enumeration', () => {
  const picker = readPickerLocales(readFileSync(LOCALES_TS, 'utf8'));

  test('reads the offered set out of core rather than restating it', () => {
    expect(picker.length).toBeGreaterThan(0);
    expect(picker).toContain('en');
    expect(picker.filter((tag) => Intl.getCanonicalLocales(tag)[0] !== tag)).toEqual([]);
  });

  test('reads a tuple spread across lines, which is how core writes it', () => {
    expect(
      readPickerLocales(
        ['export const PICKER_LOCALES = [', "  'en',", "  'zh-Hans',", '] as const;'].join('\n'),
      ),
    ).toEqual(['en', 'zh-Hans']);
  });

  test('refuses a source it cannot find the tuple in', () => {
    expect(() => readPickerLocales("export const SUPPORTED_LOCALES = ['en'];")).toThrow(
      /PICKER_LOCALES/,
    );
  });

  test('refuses an empty tuple rather than reporting zero locales to gate', () => {
    expect(() => readPickerLocales('export const PICKER_LOCALES = [] as const;')).toThrow(/empty/);
  });
});

describe('coverage measurement', () => {
  const source = catalogOf({ Save: 'Save', Cancel: 'Cancel', Delete: 'Delete' });

  test('counts a fully translated catalog as complete', () => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: source,
      catalog: catalogOf({ Save: 'Guardar', Cancel: 'Cancelar', Delete: 'Eliminar' }),
    });
    expect(result).toMatchObject({ total: 3, translated: 3, untranslated: [] });
  });

  test('names the untranslated messages rather than only counting them', () => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: source,
      catalog: catalogOf({ Save: 'Guardar', Cancel: '', Delete: '   ' }),
    });
    expect(result.translated).toBe(1);
    expect(result.untranslated).toEqual(['Cancel', 'Delete']);
  });

  test('treats a message absent from the catalog as untranslated', () => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: source,
      catalog: catalogOf({ Save: 'Guardar' }),
    });
    expect(result.untranslated).toEqual(['Cancel', 'Delete']);
  });

  test('reports a missing catalog rather than dividing by an absent one', () => {
    const result = measureCoverage({ locale: 'es', sourceMessages: source, catalog: undefined });
    expect(result).toMatchObject({ missingCatalog: true, translated: 0 });
  });

  test('the source locale is complete without inspecting its msgstr', () => {
    const result = measureCoverage({
      locale: 'en',
      sourceMessages: source,
      catalog: catalogOf({ Save: '', Cancel: '', Delete: '' }),
      isSource: true,
    });
    expect(result).toMatchObject({ total: 3, translated: 3, untranslated: [] });
  });
});

describe('plural completeness', () => {
  const source = catalogOf({
    '{n, plural, one {# file} other {# files}}': '{n, plural, one {# file} other {# files}}',
  });
  const counts = catalogOf({
    summary: '{files, plural, one {#} other {#}} {folders, plural, one {#} other {#}}',
  });

  test.each([
    [
      'files',
      1,
      '{files, plural, one {#} other {#}} {folders, plural, one {#} many {#} other {#}}',
    ],
    [
      'folders',
      2,
      '{files, plural, one {#} many {#} other {#}} {folders, plural, one {#} other {#}}',
    ],
  ])('reports the missing Spanish category only for %s', (variable, expression, summary) => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: counts,
      catalog: catalogOf({ summary }),
    });
    expect(result.pluralGaps).toEqual([{ id: 'summary', variable, expression, missing: ['many'] }]);
    expect(formatShortfalls([result])).toContain(`${variable} (plural ${expression})`);
  });

  test('identifies the incomplete occurrence when a variable is used twice', () => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: catalogOf({ summary: '{n, plural, other {#}} {n, plural, other {#}}' }),
      catalog: catalogOf({
        summary: '{n, plural, one {#} many {#} other {#}} {n, plural, one {#} other {#}}',
      }),
    });
    expect(formatShortfalls([result])).toContain('n (plural 2)');
    expect(result.pluralGaps).toHaveLength(1);
  });

  test('accepts reordered plurals with only other in Simplified Chinese', () => {
    const result = measureCoverage({
      locale: 'zh-Hans',
      sourceMessages: counts,
      catalog: catalogOf({ summary: '{folders, plural, other {#}} {files, plural, other {#}}' }),
    });
    expect(result.pluralGaps).toEqual([]);
  });

  test('accepts one complete plural where English nests the variable in two branches', () => {
    const result = measureCoverage({
      locale: 'zh-Hans',
      sourceMessages: catalogOf({
        summary:
          '{books, plural, one {{articles, plural, one {#} other {#}}} other {{articles, plural, one {#} other {#}}}}',
      }),
      catalog: catalogOf({ summary: '{books, plural, other {{articles, plural, other {#}}}}' }),
    });
    expect(result.pluralGaps).toEqual([]);
  });

  test('reports a plural omitted from an otherwise complete translation', () => {
    const result = measureCoverage({
      locale: 'zh-Hans',
      sourceMessages: counts,
      catalog: catalogOf({ summary: '{folders, plural, other {#}}' }),
    });
    expect(result.pluralGaps).toEqual([{ id: 'summary', variable: 'files', missing: ['other'] }]);
  });

  test("accepts a translation carrying its own locale's categories", () => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: source,
      catalog: catalogOf({
        '{n, plural, one {# file} other {# files}}':
          '{n, plural, one {# archivo} many {# archivos} other {# archivos}}',
      }),
    });
    expect(result.pluralGaps).toEqual([]);
  });

  test('flags a translation that reuses the English category set', () => {
    const result = measureCoverage({
      locale: 'es',
      sourceMessages: source,
      catalog: catalogOf({
        '{n, plural, one {# file} other {# files}}':
          '{n, plural, one {# archivo} other {# archivos}}',
      }),
    });
    expect(result.pluralGaps).toEqual([
      {
        id: '{n, plural, one {# file} other {# files}}',
        variable: 'n',
        expression: 1,
        missing: ['many'],
      },
    ]);
  });

  test('accepts a single category for a locale that only has one', () => {
    const result = measureCoverage({
      locale: 'zh-Hans',
      sourceMessages: source,
      catalog: catalogOf({
        '{n, plural, one {# file} other {# files}}': '{n, plural, other {# 个文件}}',
      }),
    });
    expect(result.pluralGaps).toEqual([]);
  });
});

describe('reporting', () => {
  test('the coverage table lists every enumerated locale, not only the offered ones', () => {
    const table = formatCoverageTable([
      { locale: 'en', total: 10, translated: 10, offered: true },
      { locale: 'es', total: 10, translated: 10, offered: true },
      { locale: 'ar', total: 10, translated: 3, offered: false },
    ]);
    expect(table).toMatch(/\ben\b/);
    expect(table).toMatch(/\bes\b/);
    expect(table).toMatch(/\bar\b/);
    expect(table).toMatch(/30%/);
  });

  test('a shortfall names the locale and how much is missing', () => {
    const report = formatShortfalls([
      { locale: 'es', total: 10, translated: 7, untranslated: ['a', 'b', 'c'], pluralGaps: [] },
    ]);
    expect(report).toMatch(/es/);
    expect(report).toMatch(/3 untranslated/);
  });

  test('a plural shortfall names the missing categories', () => {
    const report = formatShortfalls([
      {
        locale: 'es',
        total: 1,
        translated: 1,
        untranslated: [],
        pluralGaps: [{ id: '{n, plural, …}', variable: 'n', expression: 1, missing: ['many'] }],
      },
    ]);
    expect(report).toMatch(/many/);
  });
});

const GATE_FILES = [
  'scripts/check-i18n-picker-completeness.mjs',
  'scripts/check-i18n-new-string-translations.mjs',
  'packages/app/scripts/lingui-message-origins.mjs',
];

function runGateWithArabic(arabic, source = 'msgid "Save"\nmsgstr "Save"\n') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'picker-completeness-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  for (const rel of GATE_FILES) write(rel, readFileSync(join(OK_ROOT, rel), 'utf8'));
  write(
    'packages/core/src/i18n/locales.ts',
    "export const SUPPORTED_LOCALES = ['en', 'ar'] as const;\nexport const PICKER_LOCALES = ['en'] as const;\n",
  );
  write('packages/app/src/locales/en/messages.po', source);
  write(
    'packages/app/src/locales/ar/messages.po',
    `msgid "Save"\nmsgstr ${JSON.stringify(arabic)}\n`,
  );
  return spawnSync(process.execPath, [join(root, GATE_FILES[0])], {
    cwd: root,
    encoding: 'utf8',
    env: {},
    timeout: 20_000,
  });
}

describe('the gate on a tree whose supported locale is not offered in the picker', () => {
  test.each([
    ['leaves a message untranslated', '', undefined],
    [
      'lacks a plural category',
      '{n, plural, other {#}}',
      'msgid "Save"\nmsgstr "{n, plural, one {#} other {#}}"\n',
    ],
  ])('fails and names that locale when it %s', (_, arabic, source) => {
    const result = runGateWithArabic(arabic, source);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^\s+ar:/m);
  });

  test('passes once that message is translated', () => {
    const result = runGateWithArabic('حفظ');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\s+ar\s/m);
  });
});
