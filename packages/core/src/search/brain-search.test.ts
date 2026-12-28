import { describe, expect, test } from 'vitest';
import { createBrainSearchDocument, searchBrainDocuments } from './brain-search.ts';

const documents = [
  createBrainSearchDocument({
    kind: 'page',
    path: 'docs/api',
    title: 'API Reference',
    content: 'HTTP endpoint contracts',
    modifiedTs: 10,
  }),
  createBrainSearchDocument({
    kind: 'page',
    path: 'architecture/overview',
    title: 'Architecture Overview',
    content: 'Observer bridge and CRDT topology',
    modifiedTs: 30,
  }),
  createBrainSearchDocument({
    kind: 'folder',
    path: 'architecture',
    modifiedTs: 0,
  }),
  createBrainSearchDocument({
    kind: 'page',
    path: 'notes/graphing',
    title: 'Graphing Notes',
    content: 'Visual explorer notes',
    modifiedTs: 20,
  }),
];

describe('searchBrainDocuments', () => {
  test('normalizes recency within the requested scope, ignoring missing dates', () => {
    const docs = [
      ...[0, 10, 15, 20].map((modifiedTs) =>
        createBrainSearchDocument({ kind: 'page', path: `notes/${modifiedTs}`, modifiedTs }),
      ),
      createBrainSearchDocument({ kind: 'folder', path: 'notes', modifiedTs: 100 }),
    ];
    const hits = searchBrainDocuments(docs, 'notes', { scopes: ['content'] });
    expect(hits.map(({ document, signals }) => [document.path, signals.recency])).toEqual([
      ['notes/20', 50],
      ['notes/15', 25],
      ['notes/0', 0],
      ['notes/10', 0],
    ]);
  });

  test.each([
    ['guide', 550],
    ['docs/gui', 450],
    ['uid', 450],
  ] as const)('keeps segment and multi-segment matches distinct for %s', (query, lexical) => {
    const doc = createBrainSearchDocument({ kind: 'page', path: 'work/docs/guide/note' });
    const [hit] = searchBrainDocuments([doc], query);
    expect(hit.signals.lexical).toBe(lexical);
  });

  test.each([
    { path: 'Cafe\u0301', query: 'Café', lexical: 700 },
    { path: 'Café', query: 'Cafe\u0301', lexical: 700 },
    { path: 'Cafe\u0301', query: 'cafe', lexical: 600 },
    { path: '\u09b8\u09ae\u09df', query: '\u09b8\u09ae\u09df', lexical: 700 },
    { path: 'Re\u0301sume\u0301', query: 'Re\u0301sume', lexical: 600 },
    { path: '\u09b8\u09ae\u09df', query: '\u09b8\u09ae\u09af\u09bc', lexical: 700 },
    {
      path: '\u09a8\u09df \u09b8\u09ae\u09df',
      query: '\u09b8\u09ae\u09df \u09a8\u09df',
      lexical: 0,
    },
    {
      path: '검색 품질',
      query: '품질 검색'.normalize('NFD'),
      lexical: 0,
    },
  ])('finds the name $path for $query without rewriting the path', ({ path, query, lexical }) => {
    const document = createBrainSearchDocument({ kind: 'page', path });
    const [hit] = searchBrainDocuments([document], query);
    expect(hit?.document.path).toBe(path);
    expect(hit?.signals.lexical).toBe(lexical);
  });

  test.each(['harbor', 'harbor.md', 'harbor.mdx'])(
    'an exact page name beats an exact title for %s',
    (query) => {
      const pages = [
        createBrainSearchDocument({
          kind: 'page',
          path: 'arrival.md',
          title: 'Harbor',
          modifiedTs: 10,
        }),
        createBrainSearchDocument({
          kind: 'page',
          path: 'harbor.mdx',
          title: 'Port',
          modifiedTs: 1,
        }),
      ];
      expect(searchBrainDocuments(pages, query).map((hit) => hit.document.path)).toEqual([
        'harbor.mdx',
        'arrival.md',
      ]);
    },
  );

  test('a file name typed with its extension finds the page before a folder of that name', () => {
    const named = [
      createBrainSearchDocument({ kind: 'folder', path: 'harbor', modifiedTs: 2 }),
      createBrainSearchDocument({
        kind: 'page',
        path: 'notes/harbor.md',
        title: 'Port',
        modifiedTs: 1,
      }),
    ];
    const [first] = searchBrainDocuments(named, 'harbor.md', { intent: 'omnibar' });
    expect(first?.document.path).toBe('notes/harbor.md');
  });

  test('searches page and folder entities for omnibar intent', () => {
    const results = searchBrainDocuments(documents, 'arch', { intent: 'omnibar' });

    expect(results.map((result) => result.document.path)).toEqual([
      'architecture/overview',
      'architecture',
    ]);
  });

  test('autocomplete intent searches pages only', () => {
    const results = searchBrainDocuments(documents, 'arch', { intent: 'autocomplete' });

    expect(results.map((result) => result.document.path)).toEqual(['architecture/overview']);
  });

  test('full_text intent can return content-only matches', () => {
    const results = searchBrainDocuments(documents, 'crdt', { intent: 'full_text' });

    expect(results[0]?.document.path).toBe('architecture/overview');
    expect(results[0]?.signals.fullText).toBeGreaterThan(0);
  });

  test('recency breaks otherwise comparable autocomplete matches', () => {
    const localDocuments = [
      createBrainSearchDocument({
        kind: 'page',
        path: 'old/research',
        title: 'Research',
        modifiedTs: 1,
      }),
      createBrainSearchDocument({
        kind: 'page',
        path: 'new/research',
        title: 'Research',
        modifiedTs: 100,
      }),
    ];

    const results = searchBrainDocuments(localDocuments, 'research', {
      intent: 'autocomplete',
    });

    expect(results.map((result) => result.document.path)).toEqual(['new/research', 'old/research']);
  });
});

describe('file-kind documents', () => {
  const mixed = [
    createBrainSearchDocument({
      kind: 'page',
      path: 'notes/data',
      title: 'Data Notes',
      content: 'analysis prose about spreadsheets',
      modifiedTs: 10,
    }),
    createBrainSearchDocument({ kind: 'file', path: 'data.csv', modifiedTs: 20 }),
    createBrainSearchDocument({
      kind: 'file',
      path: 'packages/server/src/file-watcher.ts',
      modifiedTs: 30,
    }),
  ];

  test('a file entry is findable by basename under the default omnibar scope', () => {
    const results = searchBrainDocuments(mixed, 'data.csv', { intent: 'omnibar' });
    const hit = results.find((result) => result.document.path === 'data.csv');
    expect(hit).toBeDefined();
    expect(hit?.document.kind).toBe('file');
  });

  test('a file entry is findable by a partial path segment under the default omnibar scope', () => {
    const results = searchBrainDocuments(mixed, 'file-watcher', { intent: 'omnibar' });
    expect(results.map((result) => result.document.path)).toContain(
      'packages/server/src/file-watcher.ts',
    );
  });

  test('the explicit file scope returns only file entries', () => {
    const results = searchBrainDocuments(mixed, 'data', {
      intent: 'omnibar',
      scopes: ['file'],
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.document.kind === 'file')).toBe(true);
    expect(results.map((result) => result.document.path)).toContain('data.csv');
  });

  test('file entries carry no content and never match on body text', () => {
    const fileDoc = mixed.find((document) => document.kind === 'file');
    expect(fileDoc?.content).toBe('');

    const results = searchBrainDocuments(mixed, 'analysis', { intent: 'full_text' });
    expect(results.map((result) => result.document.path)).toContain('notes/data');
    expect(results.map((result) => result.document.path)).not.toContain('data.csv');
  });

  test('autocomplete excludes kind:file rows even when the corpus contains them', () => {
    const corpus = [
      createBrainSearchDocument({
        kind: 'page',
        path: 'notes/data',
        title: 'Data Notes',
        modifiedTs: 10,
      }),
      createBrainSearchDocument({ kind: 'file', path: 'data.csv', modifiedTs: 20 }),
      createBrainSearchDocument({
        kind: 'file',
        path: 'data.json',
        modifiedTs: 30,
      }),
    ];
    const results = searchBrainDocuments(corpus, 'data', { intent: 'autocomplete' });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.document.kind === 'page')).toBe(true);
    expect(results.map((result) => result.document.path)).not.toContain('data.csv');
    expect(results.map((result) => result.document.path)).not.toContain('data.json');
  });
});

describe('hidden / dot-path ranking — searchable but rank-deprioritized', () => {
  const visible = createBrainSearchDocument({
    kind: 'page',
    path: 'notes/release',
    title: 'Release',
    modifiedTs: 50,
  });
  const hidden = createBrainSearchDocument({
    kind: 'page',
    path: '.changeset/release',
    title: 'Release',
    modifiedTs: 50,
  });

  test('a hidden dot-path document is still returned by search', () => {
    const results = searchBrainDocuments([hidden], 'release', { intent: 'omnibar' });
    expect(results.map((result) => result.document.path)).toContain('.changeset/release');
  });

  test('a hidden dot-path hit carries half the lexical bracket of an equivalent visible hit', () => {
    const results = searchBrainDocuments([visible, hidden], 'release', { intent: 'omnibar' });
    const v = results.find((result) => result.document.path === 'notes/release');
    const h = results.find((result) => result.document.path === '.changeset/release');
    expect(v?.signals.lexical).toBeGreaterThan(0);
    expect(h?.signals.lexical).toBe((v?.signals.lexical ?? 0) * 0.5);
  });

  test('the visible twin outranks the hidden one on an exact-stem collision', () => {
    const results = searchBrainDocuments([visible, hidden], 'release', { intent: 'omnibar' });
    const visibleRank = results.findIndex((result) => result.document.path === 'notes/release');
    const hiddenRank = results.findIndex((result) => result.document.path === '.changeset/release');
    expect(visibleRank).toBeGreaterThanOrEqual(0);
    expect(hiddenRank).toBeGreaterThanOrEqual(0);
    expect(visibleRank).toBeLessThan(hiddenRank);
  });

  const visibleConfigTwin = createBrainSearchDocument({
    kind: 'page',
    path: 'notes/settings',
    title: 'opencode',
    modifiedTs: 50,
  });
  const hiddenConfig = createBrainSearchDocument({
    kind: 'page',
    path: 'opencode.json',
    title: 'opencode',
    modifiedTs: 50,
  });

  test('a non-dotted HIDDEN_CONFIG_BASENAMES path carries half the lexical bracket of its visible twin', () => {
    const results = searchBrainDocuments([visibleConfigTwin, hiddenConfig], 'opencode', {
      intent: 'omnibar',
    });
    const v = results.find((result) => result.document.path === 'notes/settings');
    const h = results.find((result) => result.document.path === 'opencode.json');
    expect(v?.signals.lexical).toBeGreaterThan(0);
    expect(h?.signals.lexical).toBe((v?.signals.lexical ?? 0) * 0.5);
  });

  test("a skill's folder ranks above its side files for its exact name, and takes no ordinary folder's place", () => {
    const folders = [
      '.claude/skills',
      '.claude/skills/report-findings',
      '.agents/skills/report-findings',
      '.cursor/skills/report-findings',
      '.opencode/skills/report-findings',
      'projects/report-findings',
      'report-findings-2025',
      'report-findings-2026',
      'skills-archive',
    ].map((path) => createBrainSearchDocument({ kind: 'folder', path, modifiedTs: 50 }));
    const sideFile = createBrainSearchDocument({
      kind: 'page',
      path: '.claude/skills/report-findings/_changelog',
      title: 'Changelog',
      modifiedTs: 50,
    });

    const search = (query: string) =>
      searchBrainDocuments([sideFile, ...folders], query, { intent: 'omnibar' }).map(
        (result) => result.document.path,
      );

    expect(search('report-findings')).toEqual([
      'projects/report-findings',
      '.agents/skills/report-findings',
      '.claude/skills/report-findings',
      '.cursor/skills/report-findings',
      'report-findings-2025',
      'report-findings-2026',
      '.claude/skills/report-findings/_changelog',
    ]);
    expect(search('report').slice(0, 3).sort()).toEqual([
      'projects/report-findings',
      'report-findings-2025',
      'report-findings-2026',
    ]);
    expect(search('report')).not.toContain('.agents/skills/report-findings');
    expect(search('skills')[0]).toBe('skills-archive');
    expect(search('skills')).toContain('.claude/skills');
  });
});

describe('canonical-kind ranking — markdown outranks a same-stem file (D5)', () => {
  test('a markdown page ranks above a same-stem non-markdown file', () => {
    const docs = [
      createBrainSearchDocument({ kind: 'page', path: 'foo', title: 'foo', modifiedTs: 10 }),
      createBrainSearchDocument({ kind: 'file', path: 'foo.ts', modifiedTs: 10 }),
    ];
    const ranked = searchBrainDocuments(docs, 'foo', { intent: 'omnibar' });
    expect(ranked[0]?.document.path).toBe('foo');
  });

  test('a markdown page outranks a same-stem file at equal recency (kind is the within-tier tiebreaker)', () => {
    const page = createBrainSearchDocument({
      kind: 'page',
      path: 'config',
      title: 'config',
      modifiedTs: 10,
    });
    const file = createBrainSearchDocument({
      kind: 'file',
      path: 'sub/config',
      modifiedTs: 10,
    });
    const ranked = searchBrainDocuments([page, file], 'config', { intent: 'omnibar' });
    const pageRank = ranked.findIndex((r) => r.document.path === 'config');
    const fileRank = ranked.findIndex((r) => r.document.path === 'sub/config');
    expect(pageRank).toBeGreaterThanOrEqual(0);
    expect(fileRank).toBeGreaterThanOrEqual(0);
    expect(pageRank).toBeLessThan(fileRank);
  });
});

describe('alias / symlink handling — inode-dedup + alias paths searchable (D16)', () => {
  test('a file is findable by EITHER its canonical or an alias path segment, once', () => {
    const doc = createBrainSearchDocument({
      kind: 'file',
      path: 'canonical/report.csv',
      aliases: ['linked/report.csv'],
      modifiedTs: 10,
    });
    const byCanonical = searchBrainDocuments([doc], 'canonical', { intent: 'omnibar' });
    expect(byCanonical.map((r) => r.document.path)).toEqual(['canonical/report.csv']);
    const byAlias = searchBrainDocuments([doc], 'linked', { intent: 'omnibar' });
    expect(byAlias.map((r) => r.document.path)).toEqual(['canonical/report.csv']);
  });

  test('no aliases → pathSegments is byte-identical to the canonical-only form', () => {
    expect(createBrainSearchDocument({ kind: 'file', path: 'a/b/c.ts' }).pathSegments).toBe(
      'a b c.ts',
    );
    expect(createBrainSearchDocument({ kind: 'page', path: 'a/x/a' }).pathSegments).toBe('a x a');
  });
});
