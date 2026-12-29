import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { parseDocument } from 'yaml';
import { parseFmRegion } from '../bridge/frontmatter-region.ts';
import {
  applyPatchToDocument,
  getDocumentKeys,
  parseFrontmatterYaml,
  serializeFrontmatterMap,
  withFences,
} from './yaml-codec.ts';

const PBT_NUM_RUNS = process.env.STRESS_FIDELITY === '1' ? 1_000 : 100;

describe('parseFrontmatterYaml', () => {
  test('empty input → empty map + fresh Document', () => {
    const { doc, map } = parseFrontmatterYaml('');
    expect(map).toEqual({});
    expect(doc).toBeDefined();
  });

  test('whitespace-only input → empty map', () => {
    expect(parseFrontmatterYaml('   \n\n   ').map).toEqual({});
  });

  test('parses scalar values across all five widget shapes', () => {
    const yaml = [
      'title: Hello',
      'count: 42',
      'draft: false',
      'date: 2026-04-24',
      'tags:',
      '  - one',
      '  - two',
    ].join('\n');
    const { map } = parseFrontmatterYaml(yaml);
    expect(map).toEqual({
      title: 'Hello',
      count: 42,
      draft: false,
      date: '2026-04-24',
      tags: ['one', 'two'],
    });
  });

  test('reads a whole number as text only where a number would change its digits', () => {
    const { map } = parseFrontmatterYaml(
      'serial: 810624970001120031\npostcode: 01067\nzero: 0\ncount: 42\n',
    );
    expect(map).toEqual({
      serial: '810624970001120031',
      postcode: 1067,
      zero: 0,
      count: 42,
    });
  });

  test('reports a long number and its text as one repeated key', () => {
    const yaml = '9007199254740993: a\n"9007199254740993": b\n';
    expect(parseFrontmatterYaml(yaml).parseError).toMatch(/unique/i);
  });

  test('preserves comments via parseDocument', () => {
    const yaml = '# spec owner\ntitle: Foo\n# end\n';
    const { doc, map } = parseFrontmatterYaml(yaml);
    expect(map).toEqual({ title: 'Foo' });
    const out = doc.toString();
    expect(out).toContain('# spec owner');
    expect(out).toContain('# end');
  });

  test('returns null map on malformed YAML', () => {
    const { map } = parseFrontmatterYaml('title: [unterminated');
    expect(map).toBeNull();
  });

  test.each([
    { yaml: 'x: &x [*x]', place: 'x.0' },
    { yaml: 'x: &x {next: *x}', place: 'x.next' },
  ])('names the place of a cycle and keeps the document for $yaml', ({ yaml, place }) => {
    const { doc, map, parseError } = parseFrontmatterYaml(yaml);
    expect(map).toBeNull();
    expect(parseError).toMatch(/cycl/i);
    expect(parseError).toContain(`"${place}"`);
    expect(doc.toString()).toContain('*x');
  });

  test('normalizes shared lists and mappings at every alias', () => {
    const { map, parseError } = parseFrontmatterYaml(
      'tags: &tags [one, null, two]\nitem: &item {tags: *tags, note: null}\ncopy: *item',
    );
    const tags = ['one', 'two'];
    expect(parseError).toBeUndefined();
    expect(map).toEqual({ tags, item: { tags, note: '' }, copy: { tags, note: '' } });
  });

  test('returns null map when top-level value is not a mapping', () => {
    expect(parseFrontmatterYaml('- one\n- two').map).toBeNull();
    expect(parseFrontmatterYaml('"just a string"').map).toBeNull();
  });

  test("coerces Obsidian's empty-list / bare-key null shapes instead of rejecting the map", () => {
    expect(parseFrontmatterYaml('tags:\n- \n').map).toEqual({ tags: [] });
    expect(parseFrontmatterYaml('tags:\n').map).toEqual({ tags: '' });
    const mixed = parseFrontmatterYaml('plugin-id: dataview\ntags:\n- \npublish: true\n');
    expect(mixed.parseError).toBeUndefined();
    expect(mixed.map).toEqual({ 'plugin-id': 'dataview', tags: [], publish: true });
  });

  test('parses nested objects into a populated map with no parseError', () => {
    const yaml = 'name: skill\nmetadata:\n  version: 1.0.0\n  author: Inkeep\n';
    const { map, parseError } = parseFrontmatterYaml(yaml);
    expect(parseError).toBeUndefined();
    expect(map).toEqual({
      name: 'skill',
      metadata: { version: '1.0.0', author: 'Inkeep' },
    });
  });

  test('parses arbitrarily deep nesting + arrays of objects with no parseError', () => {
    const yaml =
      'name: skill\n' +
      'items:\n' +
      '  - title: a\n' +
      '    nested:\n' +
      '      deep: ok\n' +
      '  - title: b\n';
    const { map, parseError } = parseFrontmatterYaml(yaml);
    expect(parseError).toBeUndefined();
    expect(map).toEqual({
      name: 'skill',
      items: [{ title: 'a', nested: { deep: 'ok' } }, { title: 'b' }],
    });
  });

  test('object array elements are NOT String-coerced (scalar-only coercion)', () => {
    const yaml = 'items:\n  - {a: 1}\n  - tag\n  - 2026\n';
    const { map, parseError } = parseFrontmatterYaml(yaml);
    expect(parseError).toBeUndefined();
    expect(map?.items).toEqual([{ a: 1 }, 'tag', '2026']);
  });

  test('returns null map on genuinely malformed YAML (yaml@2 parse error)', () => {
    const { map, parseError } = parseFrontmatterYaml('title: foo: bar');
    expect(map).toBeNull();
    expect(parseError).toBeDefined();
  });

  test('coerces non-string scalars in array values to strings', () => {
    expect(parseFrontmatterYaml('tags: [1, 2, 3]').map).toEqual({ tags: ['1', '2', '3'] });
  });

  test('preserves user-source key order', () => {
    const { doc } = parseFrontmatterYaml('z: 1\na: 2\nm: 3\n');
    expect(getDocumentKeys(doc)).toEqual(['z', 'a', 'm']);
  });
});

describe('parseFrontmatterYaml on a repeated key', () => {
  test('names the repeated key by line, column and excerpt', () => {
    expect(parseFrontmatterYaml('title: a\ndraft: true\ntitle: b\n')).toMatchObject({
      map: null,
      parseError: 'Map keys must be unique at line 3, column 1:\n\ndraft: true\ntitle: b\n^\n',
    });
  });

  test.each([
    ['in a nested map', 'x:\n  a: 1\n  a: 2\n'],
    ['in a map inside a list', '- a: 1\n- b: 1\n  c: 2\n  b: 3\n'],
    ['in an inline map', 'x: {a: 1, b: 2, a: 3}\n'],
    ['in an inline map used as a key', '? {a: 1, a: 2}\n: b\n'],
    ['in an ordered map entry', 'x: !!omap\n  - {a: {b: 1, b: 2}}\n'],
    ['after an empty value', 'a:\na: 1\n'],
    ['after an empty value and blank lines', 'a:\n\n\na: 1\n'],
    ['after a comment', 'a: 1\n# note\na: 2\n'],
    ['with an anchor', 'a: 1\n&x a: 2\n'],
    ['with a tag', 'a: 1\n!!str a: 2\n'],
    ['with explicit key markers', '? a\n? a\n'],
    ['after an explicit key without a value', '? a\na: 1\n'],
    ['with empty keys', '? \n? \n'],
    ['with two spellings of null', 'null: 1\n~: 2\n'],
    ['with two spellings of a number', '10: a\n0xA: b\n'],
    ['with quotes on one key', 'a: 1\n"a": 2\n'],
    ['with carriage returns', 'a: 1\r\nb: 2\r\na: 3\r\n'],
    ['far along a long line', `x: {${'k'.repeat(70)}: 1, ${'k'.repeat(70)}: ${'v'.repeat(90)}}\n`],
    ['below a long line', `a: ${'v'.repeat(120)}\na: ${'w'.repeat(120)}\n`],
    ['twice, for two keys', 'a: 1\nb: 2\nb: 3\na: 4\n'],
    ['twice, in a map and in its value', 'a: 1\na:\n  b: 1\n  b: 2\n'],
    ['twice, in an inline map and in its value', '{a: 1, a: {b: 1, b: 2}}\n'],
    ['before another mistake', 'a: 1\na: 2\nb: [\n'],
    ['after another mistake', 'b: "\\q"\na: 1\na: 2\n'],
    ['without a value', 'a: 1\na\n'],
    ['with a mistake inside it', 'a\\q: 1\n"a\\q": 2\n'],
    ['with a line break inside it', 'a b: 1\n"a\n  b": 2\n'],
    ['without a closing quote', 'a: 1\n"ab'],
    ['in an inline map used as a key without a value', 'b: 1\n{a: 1, a: 2}\n'],
  ])('%s reports what yaml reports when it compares keys itself', (_, yaml) => {
    const [first] = parseDocument(yaml, { uniqueKeys: true }).errors;
    expect(first).toBeDefined();
    expect(parseFrontmatterYaml(yaml)).toMatchObject({ map: null, parseError: first?.message });
  });

  test.each([
    ['two values on one line', 'title: foo: bar\n'],
    ['an unclosed list', 'a: 1\ntags: [b, c\n'],
    ['an unclosed quote', 'title: "Route\nday: Monday\n'],
    ['an unknown escape', 'title: "a\\qb"\n'],
    ['a tab as indent', 'a:\n\tb: 1\n'],
    ['a value under a wrong indent', 'a: 1\n  b: 2\n'],
    ['a comma too many, far along a long line', `a: [${'word, '.repeat(30)},]\n`],
    ['a comma too many below a long line', `a: ${'v'.repeat(120)}\nb: [,]\n`],
    ['several mistakes on one line', 'a: [,,,]\n'],
    ['a second document', 'a: 1\n---\nb: 2\n'],
  ])('names %s as yaml does', (_, yaml) => {
    const { errors, warnings } = parseDocument(yaml, { uniqueKeys: true });
    expect(warnings).toEqual([]);
    const parseError = errors[0]?.message;
    expect(parseError).toBeDefined();
    expect(parseFrontmatterYaml(yaml)).toMatchObject({ map: null, parseError });
    expect(parseFmRegion(yaml)).toMatchObject({ map: null, parseError });
  });

  test.each([
    ['the same key in sibling maps', 'a: {k: 1}\nb: {k: 2}\n', { a: { k: 1 }, b: { k: 2 } }],
    ['a number and its text', '1: a\n"1": b\n', { 1: 'b' }],
    ['two keys that are not a number', '.nan: a\n.NaN: b\n', { NaN: 'b' }],
    ['two list keys', '? [a]\n: 1\n? [a]\n: 2\n', { '[ a ]': 2 }],
  ])('accepts %s', (_, yaml, map) => {
    expect(parseDocument(yaml, { uniqueKeys: true }).errors).toEqual([]);
    expect(parseFrontmatterYaml(yaml)).toMatchObject({ map });
  });
});

describe('serializeFrontmatterMap', () => {
  test('empty map → empty string', () => {
    expect(serializeFrontmatterMap({})).toBe('');
  });

  test('preserves insertion order across runs (deterministic)', () => {
    const map = { z: 1, a: 'two', m: true };
    const yaml1 = serializeFrontmatterMap(map);
    const yaml2 = serializeFrontmatterMap(map);
    expect(yaml1).toBe(yaml2);
    const lines = yaml1.trim().split('\n');
    expect(lines[0]).toMatch(/^z:/);
    expect(lines[1]).toMatch(/^a:/);
    expect(lines[2]).toMatch(/^m:/);
  });

  test('serializes lists in YAML block form', () => {
    const yaml = serializeFrontmatterMap({ tags: ['a', 'b'] });
    expect(yaml).toContain('tags:');
    expect(yaml).toContain('- a');
    expect(yaml).toContain('- b');
  });

  test('does not emit anchors or aliases for repeated values', () => {
    const repeated = 'shared-value';
    const yaml = serializeFrontmatterMap({ a: repeated, b: repeated });
    expect(yaml).not.toContain('&');
    expect(yaml).not.toContain('*');
  });
});

describe('round-trip: parse(serialize(map)) === map', () => {
  test('fixture: five widget shapes', () => {
    const map = {
      title: 'Hello World',
      count: 42,
      draft: true,
      date: '2026-04-24',
      tags: ['docs', 'crdt', 'mcp'],
    };
    const yaml = serializeFrontmatterMap(map);
    const { map: parsed } = parseFrontmatterYaml(yaml);
    expect(parsed).toEqual(map);
  });

  test('fixture: Unicode + non-ASCII strings', () => {
    const map = {
      title: '日本語のタイトル',
      author: 'Renée Zellweger',
      emoji: 'rocket-launching',
    };
    const yaml = serializeFrontmatterMap(map);
    expect(parseFrontmatterYaml(yaml).map).toEqual(map);
  });

  test('fixture: special-character strings (colons, dashes, hashes)', () => {
    const map = {
      url: 'https://example.com/path?q=1',
      note: 'a # not a comment',
      title: '- not a list',
    };
    const yaml = serializeFrontmatterMap(map);
    expect(parseFrontmatterYaml(yaml).map).toEqual(map);
  });

  test('PBT: parse(serialize(map)) === map', () => {
    const safeKey = fc
      .string({ minLength: 1, maxLength: 20 })
      .filter((s) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(s));
    const safeString = fc
      .string({ maxLength: 80 })
      .filter((s) => !s.includes('\n') && !s.includes('\r'));
    const valueArb = fc.oneof(
      safeString,
      fc.integer({ min: -1_000_000, max: 1_000_000 }),
      fc.boolean(),
      fc.array(safeString, { maxLength: 8 }),
    );
    fc.assert(
      fc.property(fc.dictionary(safeKey, valueArb, { maxKeys: 10 }), (map) => {
        const yaml = serializeFrontmatterMap(map);
        const { map: parsed } = parseFrontmatterYaml(yaml);
        expect(parsed).toEqual(map);
      }),
      { numRuns: PBT_NUM_RUNS },
    );
  });
});

describe('round-trip: serialize(parse(yaml)) is canonical and idempotent', () => {
  test('canonical form is byte-stable on subsequent saves', () => {
    const yaml = 'title: Hello\ncount: 42\ntags:\n  - a\n  - b\n';
    const { map } = parseFrontmatterYaml(yaml);
    if (map === null) throw new Error('expected parse to succeed');
    const canonical = serializeFrontmatterMap(map);
    const round2 = serializeFrontmatterMap(parseFrontmatterYaml(canonical).map ?? {});
    expect(round2).toBe(canonical);
  });
});

describe('applyPatchToDocument', () => {
  test('preserves comments on untouched keys', () => {
    const { doc } = parseFrontmatterYaml('# owner\ntitle: Foo\ndraft: true\n');
    const out = applyPatchToDocument(doc, { draft: false });
    expect(out).toContain('# owner');
    expect(out).toContain('title: Foo');
    expect(out).toMatch(/draft:\s*false/);
  });

  test.each([
    ['a long serial number', 'serial: 810624970001120031'],
    ['a postcode', 'postcode: 01067'],
    ['a phone number', 'phone: +4930123456'],
    ['the numbers of a list', 'codes: [007, 0.50, 1e3]\nsizes:\n  - 01\n  - .5\n  - 0x1F'],
  ])('keeps the digits of %s when another key changes', (_what, lines) => {
    const { doc } = parseFrontmatterYaml(`${lines}\npaid: false\n`);

    expect(applyPatchToDocument(doc, { paid: true })).toBe(`${lines}\npaid: true\n`);
  });

  test('writes a new number in place of the old one', () => {
    const { doc } = parseFrontmatterYaml(
      'price: 1.50\nserial: 810624970001120031\ncount: 01\nspare:\n',
    );

    expect(applyPatchToDocument(doc, { price: 2, serial: '0042', count: 2, spare: 0 })).toBe(
      'price: 2.00\nserial: "0042"\ncount: 2\nspare: 0\n',
    );
  });

  test.each([1e16, -1e16, 2 ** 53])('a written %d reads back as that number', (large) => {
    const { doc } = parseFrontmatterYaml('count: 1\n');

    expect(parseFrontmatterYaml(applyPatchToDocument(doc, { count: large })).map).toEqual({
      count: large,
    });
  });

  test('keeps the notes beside the items of a list that gains or loses one', () => {
    const parts = 'parts:\n  - wheel # under warranty\n  - axle\n  - lever # ordered\n';
    const patched = (items: string[]) =>
      applyPatchToDocument(parseFrontmatterYaml(parts).doc, { parts: items });

    expect(patched(['wheel', 'axle', 'lever', 'pedal'])).toBe(`${parts}  - pedal\n`);
    expect(patched(['wheel', 'lever'])).toBe(parts.replace('  - axle\n', ''));
    expect(patched(['lever', 'axle', 'wheel'])).toBe(
      'parts:\n  - lever # ordered\n  - axle\n  - wheel # under warranty\n',
    );
  });

  test('drops the notes of equal items when one of them goes, because nothing tells which', () => {
    const { doc } = parseFrontmatterYaml(
      'parts:\n  - wheel # left\n  - wheel # right\n  - axle # spare\n',
    );

    expect(applyPatchToDocument(doc, { parts: ['wheel', 'axle'] })).toBe(
      'parts:\n  - wheel\n  - axle # spare\n',
    );
  });

  test('counts a number and its text as equal items', () => {
    const { doc } = parseFrontmatterYaml('parts:\n  - 1 # left\n  - "1" # right\n');

    expect(applyPatchToDocument(doc, { parts: ['1'] })).toBe('parts:\n  - "1"\n');
  });

  test('keeps the notes and digits of items that hold numbers', () => {
    const parts = 'parts:\n  - [01, 02] # left\n  - {name: wheel, sizes: [1, 02]} # right\n';
    const { doc, map } = parseFrontmatterYaml(parts);
    const read = map?.parts;
    if (!Array.isArray(read)) throw new Error('parts is not a list');

    expect(applyPatchToDocument(doc, { parts: [...read, 'pedal'] })).toBe(`${parts}  - pedal\n`);
  });

  test('keeps the note above the first item only while that item stays first', () => {
    const parts = 'parts:\n  # under warranty\n  - wheel\n  # ordered\n  - axle\n';
    const patched = (items: string[]) =>
      applyPatchToDocument(parseFrontmatterYaml(parts).doc, { parts: items });

    expect(patched(['wheel', 'axle', 'pedal'])).toBe(`${parts}  - pedal\n`);
    expect(patched(['axle'])).toBe('parts:\n  # ordered\n  - axle\n');
  });

  test.each([
    ['a country code', 'country: DE # ship\n', { country: 'NO' }, 'country: "NO" # ship\n'],
    ['one in a new property', 'title: a\n', { country: 'NO' }, 'title: a\ncountry: "NO"\n'],
    ['a word in a list', 'tags: [a]\n', { tags: ['a', 'on'] }, 'tags: [a, "on"]\n'],
    ['a time', 'starts: noon\n', { starts: '12:30' }, 'starts: "12:30"\n'],
    [
      'a value inside another, and no name',
      'ship: {}\n',
      { ship: { no: 'NO', days: ['on'] } },
      'ship: {no: "NO", days: ["on"]}\n',
    ],
    [
      'nothing in another property',
      'country: NO\nname: a\n',
      { name: 'b' },
      'country: NO\nname: b\n',
    ],
  ])('quotes what older YAML readers take for no text: %s', (_what, yaml, patch, written) => {
    expect(applyPatchToDocument(parseFrontmatterYaml(yaml).doc, patch)).toBe(written);
  });

  test('keeps the note beside a value that becomes a list, and back', () => {
    const list = applyPatchToDocument(
      parseFrontmatterYaml('reviewer: Rita # call on Tuesday\n').doc,
      {
        reviewer: ['Rita'],
      },
    );
    expect(list).toBe('reviewer:\n  - Rita # call on Tuesday\n');
    const text = applyPatchToDocument(parseFrontmatterYaml(list).doc, { reviewer: 'Rita' });
    expect(text).toBe('reviewer: Rita # call on Tuesday\n');
  });

  test.each([
    ['a list on one line', 'tags: [plan] # weekly\n', 'plan', 'tags: plan # weekly\n'],
    [
      'the first of several items',
      'tags:\n  - plan # weekly\n  - team\n',
      'plan, team',
      'tags: plan, team # weekly\n',
    ],
    [
      'several items',
      'tags:\n  - plan # weekly\n  - team # all\n',
      'plan, team',
      'tags: plan, team # weekly, all\n',
    ],
  ])('keeps the notes when a list becomes text: beside %s', (_where, yaml, tags, written) => {
    expect(applyPatchToDocument(parseFrontmatterYaml(yaml).doc, { tags })).toBe(written);
  });

  test('null deletes the key', () => {
    const { doc } = parseFrontmatterYaml('title: Foo\ndraft: true\n');
    const out = applyPatchToDocument(doc, { draft: null });
    expect(out).toContain('title: Foo');
    expect(out).not.toContain('draft');
  });

  test('creates new keys at the end', () => {
    const { doc } = parseFrontmatterYaml('title: Foo\n');
    const out = applyPatchToDocument(doc, { status: 'published' });
    expect(out).toContain('title: Foo');
    expect(out).toContain('status: published');
  });

  test('coerces non-string scalars when patching arrays', () => {
    const { doc } = parseFrontmatterYaml('title: Foo\n');
    const out = applyPatchToDocument(doc, { tags: [1, 2, 3] });
    const reparsed = parseFrontmatterYaml(out).map;
    expect(reparsed?.tags).toEqual(['1', '2', '3']);
  });

  test('preserves flow-style array when patching an existing flow array', () => {
    const { doc } = parseFrontmatterYaml('tags: [a, b, c]\n');
    const out = applyPatchToDocument(doc, { tags: ['a', 'b', 'c', 'd'] });
    expect(out).toContain('tags: [');
  });

  test('keeps untouched flow lists as written when another key changes', () => {
    const { doc } = parseFrontmatterYaml(
      'title: Foo\ntags: [a, b]\naliases: [Foo Bar]\nstatus: draft\n',
    );
    expect(applyPatchToDocument(doc, { status: 'final' })).toBe(
      'title: Foo\ntags: [a, b]\naliases: [Foo Bar]\nstatus: final\n',
    );
  });

  test('keeps padded flow collections padded when another key changes', () => {
    const { doc } = parseFrontmatterYaml('tags: [ a, b ]\nmeta: { owner: ana }\nstatus: draft\n');
    expect(applyPatchToDocument(doc, { status: 'final' })).toBe(
      'tags: [ a, b ]\nmeta: { owner: ana }\nstatus: final\n',
    );
  });

  test('keeps the lists as written when a document mixes flow spacing', () => {
    const { doc } = parseFrontmatterYaml('meta: { owner: ana }\ntags: [a, b]\nstatus: draft\n');
    expect(applyPatchToDocument(doc, { status: 'final' })).toContain('tags: [a, b]\n');
  });

  test('an empty list does not decide the spacing of the rest', () => {
    const { doc } = parseFrontmatterYaml('tags: []\nmeta: { owner: ana }\nstatus: draft\n');
    expect(applyPatchToDocument(doc, { status: 'final' })).toBe(
      'tags: []\nmeta: { owner: ana }\nstatus: final\n',
    );
  });

  test('a deleted list no longer decides the spacing of the rest', () => {
    const { doc } = parseFrontmatterYaml('tags: [ a ]\nmeta: {x: 1}\nstatus: draft\n');
    expect(applyPatchToDocument(doc, { tags: null })).toBe('meta: {x: 1}\nstatus: draft\n');
  });

  test('a replaced inline map keeps its own spacing', () => {
    const { doc } = parseFrontmatterYaml('meta: { owner: ana }\nstatus: draft\n');
    expect(applyPatchToDocument(doc, { meta: { owner: 'bo' } })).toBe(
      'meta: { owner: bo }\nstatus: draft\n',
    );
  });

  test('preserves block-style array when patching an existing block array', () => {
    const { doc } = parseFrontmatterYaml('tags:\n  - a\n  - b\n');
    const out = applyPatchToDocument(doc, { tags: ['a', 'b', 'c'] });
    expect(out).toMatch(/tags:\s*\n\s*-\s/);
  });

  test('nested object patch replaces the subtree, preserving sibling top-level keys', () => {
    const { doc } = parseFrontmatterYaml(
      'name: skill\nmetadata:\n  version: 1.0.0\n  author: Inkeep\ndescription: hello\n',
    );
    const out = applyPatchToDocument(doc, {
      metadata: { version: '2.0.0', author: 'Inkeep' },
    });
    const reparsed = parseFrontmatterYaml(out).map;
    expect(reparsed).toEqual({
      name: 'skill',
      metadata: { version: '2.0.0', author: 'Inkeep' },
      description: 'hello',
    });
  });

  test('null deletes a nested-object subtree key', () => {
    const { doc } = parseFrontmatterYaml(
      'name: skill\nmetadata:\n  version: 1.0.0\ndescription: hello\n',
    );
    const out = applyPatchToDocument(doc, { metadata: null });
    expect(out).not.toContain('metadata');
    expect(out).toContain('name: skill');
    expect(out).toContain('description: hello');
  });

  test('non-object value replaces an existing object subtree', () => {
    const { doc } = parseFrontmatterYaml(
      'name: skill\nmetadata:\n  version: 1.0.0\n  author: Inkeep\n',
    );
    const out = applyPatchToDocument(doc, { metadata: 'inline-value' });
    expect(parseFrontmatterYaml(out).map).toEqual({
      name: 'skill',
      metadata: 'inline-value',
    });
  });

  test('nested object value replaces an existing scalar key', () => {
    const { doc } = parseFrontmatterYaml('name: skill\n');
    const out = applyPatchToDocument(doc, {
      name: { kind: 'skill', detail: 'x' },
    });
    expect(parseFrontmatterYaml(out).map).toEqual({
      name: { kind: 'skill', detail: 'x' },
    });
  });

  test('arbitrarily-deep nested set builds the full subtree', () => {
    const { doc } = parseFrontmatterYaml('name: skill\n');
    const out = applyPatchToDocument(doc, {
      outer: { inner: { leaf: 'ok' } },
    });
    expect(parseFrontmatterYaml(out).map).toEqual({
      name: 'skill',
      outer: { inner: { leaf: 'ok' } },
    });
  });

  test('preserves comments on untouched sibling keys across a nested-subtree edit', () => {
    const yaml =
      '# leading comment\nname: skill\n# metadata block\nmetadata:\n  version: 1.0.0\n# trailing comment on description\ndescription: hello\n';
    const { doc } = parseFrontmatterYaml(yaml);
    const out = applyPatchToDocument(doc, {
      metadata: { version: '2.0.0' },
    });
    expect(out).toContain('# leading comment');
    expect(out).toContain('# trailing comment on description');
    expect(out).toContain('name: skill');
    expect(out).toContain('description: hello');
  });

  test('preserves flow-style nested map when replacing the subtree', () => {
    const { doc } = parseFrontmatterYaml('metadata: {version: 1.0, author: Inkeep}\n');
    const out = applyPatchToDocument(doc, {
      metadata: { version: '2.0', author: 'Inkeep' },
    });
    expect(out).toContain('metadata: {');
  });

  test('preserves block-style nested map when replacing the subtree', () => {
    const { doc } = parseFrontmatterYaml('metadata:\n  version: 1.0\n  author: Inkeep\n');
    const out = applyPatchToDocument(doc, {
      metadata: { version: '2.0', author: 'Inkeep' },
    });
    expect(out).toMatch(/metadata:\s*\n\s+version:/);
  });

  test('round-trip is idempotent: applying the same nested patch twice is byte-stable', () => {
    const baseYaml = 'name: skill\nmetadata:\n  version: 1.0.0\n  author: Inkeep\n';
    const first = applyPatchToDocument(parseFrontmatterYaml(baseYaml).doc, {
      metadata: { version: '2.0.0', author: 'Inkeep' },
    });
    const second = applyPatchToDocument(parseFrontmatterYaml(first).doc, {
      metadata: { version: '2.0.0', author: 'Inkeep' },
    });
    expect(second).toBe(first);
  });
});

describe('withFences', () => {
  test('wraps non-empty body with --- fences', () => {
    expect(withFences('title: Foo\n')).toBe('---\ntitle: Foo\n---\n');
  });

  test('empty body → empty output', () => {
    expect(withFences('')).toBe('');
  });

  test('handles body without trailing newline', () => {
    expect(withFences('title: Foo')).toBe('---\ntitle: Foo\n---\n');
  });
});
