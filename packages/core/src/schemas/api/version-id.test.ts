import { describe, expect, test } from 'vitest';
import {
  formatDocumentVersion,
  isUrlPathSafeVersionId,
  parseDocumentVersion,
  URL_PATH_SAFE_VERSION_RE,
  VersionIdSchema,
} from '../../index.ts';
import { DocumentVersionSchema } from '../../public-api/version-schemas.ts';

const NON_HEX = 'cloud-v1_2026.08~z';
const GIT_SHA = 'a'.repeat(40);

describe('URL_PATH_SAFE_VERSION_RE / isUrlPathSafeVersionId', () => {
  test('accepts a git SHA', () => {
    expect(isUrlPathSafeVersionId(GIT_SHA)).toBe(true);
  });

  test('accepts a non-hex cloud identifier using the full unreserved set', () => {
    expect(isUrlPathSafeVersionId(NON_HEX)).toBe(true);
    expect(URL_PATH_SAFE_VERSION_RE.test('AZaz09-._~')).toBe(true);
  });

  test('admits a leading hyphen — URL-path safety is not argument-injection hardening', () => {
    expect(isUrlPathSafeVersionId('-cloud-v1')).toBe(true);
  });

  test('rejects the empty string', () => {
    expect(isUrlPathSafeVersionId('')).toBe(false);
  });

  test('rejects characters that are not URL-path-safe', () => {
    for (const bad of ['a/b', 'a b', 'a%00', 'a?b', 'a#b', 'a\tb', 'ünïcode', 'a\nb']) {
      expect(isUrlPathSafeVersionId(bad)).toBe(false);
    }
  });
});

describe('VersionIdSchema', () => {
  test('parses a git SHA and a non-hex cloud identifier', () => {
    expect(VersionIdSchema.safeParse(GIT_SHA).success).toBe(true);
    expect(VersionIdSchema.safeParse(NON_HEX).success).toBe(true);
  });

  test('rejects empty and URL-unsafe values', () => {
    expect(VersionIdSchema.safeParse('').success).toBe(false);
    expect(VersionIdSchema.safeParse('a/b').success).toBe(false);
  });
});

describe('DocumentVersionSchema.version delegates to the shared rule', () => {
  const version = (id: string, content: string) => ({
    brainId: 'brain',
    documentId: 'document',
    version: id,
    previousVersion: null,
    startedAt: '2026-08-04T00:00:00Z',
    endedAt: '2026-08-04T00:00:00Z',
    rename: null,
    contributors: [{ createdBy: null, actor: { name: 'OpenKnowledge' } }],
    summaries: [],
    content,
  });

  test('accepts a non-hex identifier on the way out', () => {
    expect(DocumentVersionSchema.safeParse(version(NON_HEX, '# doc')).success).toBe(true);
  });

  test('rejects an empty version', () => {
    expect(DocumentVersionSchema.safeParse(version('', '')).success).toBe(false);
  });
});

describe('document versions', () => {
  const epoch = '0f8fad5b-d9cb-469f-a165-70867728950e';

  test('are written as <epoch>.<seq>, a URL-path-safe version id', () => {
    expect(formatDocumentVersion(epoch, 7)).toBe(`${epoch}.7`);
    expect(isUrlPathSafeVersionId(formatDocumentVersion(epoch, 7))).toBe(true);
  });

  test('read the dot form and the earlier colon form as the same version', () => {
    expect(parseDocumentVersion(`${epoch}.7`)).toEqual({ epoch, seq: 7 });
    expect(parseDocumentVersion(`${epoch}:7`)).toEqual({ epoch, seq: 7 });
  });

  test.each(['', epoch, `${epoch}.`, `.7`, `${epoch}.x`, `${epoch}.-1`, `v.${epoch}.7`])(
    'refuse %j',
    (token) => {
      expect(parseDocumentVersion(token)).toBeUndefined();
    },
  );
});

describe('a page version that says how far its text was shown', () => {
  const epoch = '2005d7fb-18a9-4947-81a8-0485151779a1';

  test.each([
    { shown: {}, token: `${epoch}.3` },
    { shown: { shownThrough: 1 }, token: `${epoch}~1.3` },
    { shown: { shownThrough: 3, unshown: true }, token: `${epoch}~u3.3` },
  ])('$token reads back as it was written', ({ shown, token }) => {
    expect(formatDocumentVersion(epoch, 3, shown)).toBe(token);
    expect(parseDocumentVersion(token)).toEqual({ epoch, seq: 3, ...shown });
    expect(isUrlPathSafeVersionId(token)).toBe(true);
  });

  test.each([`${epoch}~4.3`, `${epoch}~u4.3`])(
    'refuses %j, whose limit is above the version',
    (token) => {
      expect(parseDocumentVersion(token)).toBeUndefined();
    },
  );

  test('says nothing more once all of it was shown', () => {
    expect(formatDocumentVersion(epoch, 3, { shownThrough: 3 })).toBe(`${epoch}.3`);
  });
});
