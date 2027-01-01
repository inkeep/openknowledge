import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE16_SLOTS } from '@inkeep/openknowledge-core';
import { savedThemeSchemeToSave } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { savedThemesInFolder } from './saved-themes-answers.ts';
import { SAVED_THEME_DIRECTORY_ENTRY_CAP, savedThemesDir } from './saved-themes-store.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-saved-themes-answers-home-'));
  mkdirSync(savedThemesDir(home), { recursive: true });
  const palette = BASE16_SLOTS.map((slot) => `  ${slot}: "#112233"`).join('\n');
  writeFileSync(
    join(savedThemesDir(home), 'ocean.yaml'),
    `name: "Ocean"\nvariant: "dark"\npalette:\n${palette}\n`,
  );
  writeFileSync(join(savedThemesDir(home), 'broken.yaml'), 'name: [unclosed\n');
});

afterEach(() => {
  vi.mocked(openSync).mockReset();
  rmSync(home, { recursive: true, force: true });
});

function failNextOpen(code: string): void {
  vi.mocked(openSync).mockImplementationOnce(() => {
    throw Object.assign(new Error(code), { code });
  });
}

describe('listing the themes in this computer’s themes folder', () => {
  test('answers createdAt as null for each theme and each unusable file, since the folder records no time', () => {
    const listed = savedThemesInFolder({ home }).list({ limit: 50 });
    if (!listed.ok) throw new Error('the folder did not list');

    expect(listed.value.items.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: 'saved-ocean', createdAt: null },
    ]);
    expect(listed.value.unusable).toEqual([
      { id: 'saved-broken', reason: 'invalid', createdAt: null },
    ]);
  });
});

test('deleting a local theme returns the matching record without inventing timestamps', async () => {
  const themes = savedThemesInFolder({ home });
  const before = themes.lookup('saved-ocean');
  if (!before.ok) throw new Error('the theme did not load');

  const deleted = await themes.delete({ themeId: before.value.id, ifMatch: before.value.etag });

  expect(deleted).toEqual({
    ok: true,
    value: { ...before.value, kind: 'theme', updatedAt: null },
  });
  expect(themes.lookup(before.value.id)).toMatchObject({
    ok: false,
    refusal: { code: 'NOT_FOUND' },
  });
});

test('a repeated delete with the etag of a deleted theme leaves an unchanged theme created again in its place', async () => {
  utimesSync(join(savedThemesDir(home), 'ocean.yaml'), 1, 1);
  const themes = savedThemesInFolder({ home });
  const before = themes.lookup('saved-ocean');
  if (!before.ok) throw new Error('the theme did not load');
  const { id, etag, scheme } = before.value;
  const removal = { themeId: id, ifMatch: etag };
  expect(await themes.delete(removal)).toMatchObject({ ok: true });
  const restored = await themes.create({
    schemaVersion: before.value.schemaVersion,
    name: scheme.name,
    scheme: savedThemeSchemeToSave(scheme),
  });
  if (!restored.ok) throw new Error('the theme was not created again');
  expect(restored.value).toMatchObject({ id, scheme });

  const repeated = await themes.delete(removal);

  expect(repeated).toMatchObject({
    ok: false,
    refusal: { code: 'PRECONDITION_FAILED', data: { etag: restored.value.etag } },
  });
  expect(themes.lookup(id)).toEqual(restored);
});

describe('reading one saved theme by its ID', () => {
  test('answers the row the list gives it, with an unusable theme retryable only when its file failed to read with a transient code', () => {
    const themes = savedThemesInFolder({ home });
    const listed = themes.list({ limit: 50 });
    if (!listed.ok) throw new Error('the folder did not list');

    const usable = themes.read('saved-ocean');
    const invalid = themes.read('saved-broken');
    failNextOpen('EBUSY');
    const busy = themes.read('saved-ocean');
    failNextOpen('EIO');
    const failed = themes.read('saved-ocean');

    expect(usable).toEqual({ ok: true, value: { kind: 'item', theme: listed.value.items[0] } });
    expect(invalid).toEqual({
      ok: true,
      value: { kind: 'unusable', unusable: listed.value.unusable[0], retryable: false },
    });
    expect(busy).toEqual({
      ok: true,
      value: {
        kind: 'unusable',
        unusable: { id: 'saved-ocean', reason: 'unreadable', createdAt: null },
        retryable: true,
      },
    });
    expect(failed).toEqual({
      ok: true,
      value: {
        kind: 'unusable',
        unusable: { id: 'saved-ocean', reason: 'unreadable', createdAt: null },
        retryable: false,
      },
    });
  });
});

describe('listing the saved themes a page at a time', () => {
  test('pages by ID descending, since no theme in the folder has a creation time, with this page’s unusable themes beside its items, and resumes after a listed theme that was deleted', () => {
    const themes = savedThemesInFolder({ home });
    const palette = BASE16_SLOTS.map((slot) => `  ${slot}: "#445566"`).join('\n');
    writeFileSync(
      join(savedThemesDir(home), 'reef.yaml'),
      `name: "Reef"\nvariant: "light"\npalette:\n${palette}\n`,
    );

    const first = themes.list({ limit: 2 });
    if (!first.ok) throw new Error('the folder did not list');
    expect(first.value.unusable).toEqual([]);
    expect(first.value.items.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: 'saved-reef', createdAt: null },
      { id: 'saved-ocean', createdAt: null },
    ]);
    expect(first.value.nextCursor).toEqual(expect.any(String));
    rmSync(join(savedThemesDir(home), 'ocean.yaml'));

    const second = themes.list({ cursor: first.value.nextCursor ?? undefined, limit: 2 });

    expect(second).toEqual({
      ok: true,
      value: {
        items: [],
        unusable: [{ id: 'saved-broken', reason: 'invalid', createdAt: null }],
        nextCursor: null,
      },
    });
  });

  test('refuses a cursor not in the form the list hands out', () => {
    const themes = savedThemesInFolder({ home });

    for (const cursor of [
      'saved-ocean',
      Buffer.from('["Ocean"]').toString('base64url'),
      Buffer.from('["saved-ocean"]').toString('base64url'),
      '!!',
    ])
      expect(themes.list({ cursor, limit: 50 })).toEqual({
        ok: false,
        refusal: { code: 'BAD_REQUEST', message: expect.any(String) },
      });
  });
});

test('creating a theme at the folder entry cap is refused before adding entry 2,001 so existing themes stay listable and readable', async () => {
  const dir = savedThemesDir(home);
  const themes = savedThemesInFolder({ home });
  const ocean = themes.lookup('saved-ocean');
  if (!ocean.ok) throw new Error('the initial theme did not load');
  const scheme = savedThemeSchemeToSave(ocean.value.scheme);
  for (let index = 0; index < SAVED_THEME_DIRECTORY_ENTRY_CAP - 2; index += 1) {
    writeFileSync(join(dir, `note-${index}.txt`), 'x');
  }

  expect(themes.list({ limit: 50 }).ok).toBe(true);
  expect(themes.lookup('saved-ocean').ok).toBe(true);

  const duplicateAtCap = await themes.create({
    schemaVersion: ocean.value.schemaVersion,
    name: 'Ocean',
    scheme,
  });
  expect(duplicateAtCap).toMatchObject({
    ok: false,
    refusal: { code: 'NAME_TAKEN' },
  });

  const atCap = await themes.create({
    schemaVersion: ocean.value.schemaVersion,
    name: 'Dawn',
    scheme,
  });
  expect(atCap).toMatchObject({
    ok: false,
    refusal: { code: 'SETTINGS_UNREADABLE', message: expect.stringMatching(/too many files/i) },
  });
  expect(existsSync(join(dir, 'dawn.yaml'))).toBe(false);
  expect(themes.list({ limit: 50 }).ok).toBe(true);
  expect(themes.lookup('saved-ocean').ok).toBe(true);

  rmSync(join(dir, 'note-0.txt'));
  const afterFreeingSlot = await themes.create({
    schemaVersion: ocean.value.schemaVersion,
    name: 'Dawn',
    scheme,
  });
  expect(afterFreeingSlot).toMatchObject({ ok: true, value: { id: 'saved-dawn' } });

  writeFileSync(join(dir, 'overflow.txt'), 'x');
  const overCap = await themes.create({
    schemaVersion: ocean.value.schemaVersion,
    name: 'Dusk',
    scheme,
  });
  expect(overCap).toMatchObject({
    ok: false,
    refusal: { code: 'SETTINGS_UNREADABLE', message: expect.stringMatching(/too many files/i) },
  });
  expect(existsSync(join(dir, 'dusk.yaml'))).toBe(false);
});
