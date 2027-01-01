import type { Document } from '@hocuspocus/server';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  LINK_CANDIDATE_PAGE_CAP,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import {
  head,
  liveDocument,
  corpusOf as storedCorpusOf,
} from './brain-asset-reference.test-helper.ts';
import {
  AssetRenameTooManyReferencesError,
  collectAssetReferenceRewrites,
  collectNamedAssetReferenceRewrites,
  openAssetReferenceRewrites,
  openNamedAssetReferenceRewrites,
  previewAssetReferenceRewrites,
} from './brain-asset-reference-rewrite.ts';
import { parseDocId } from './storage/doc-id.ts';
import { LinkCandidatesOverCapError } from './storage/document-corpus-read-service.ts';

const mapping = [{ fromPath: 'notes/beach.png', toPath: 'notes/dusk.png' }];

function assetCatalog(paths: readonly string[] = ['notes/beach.png', 'notes/my beach.png']) {
  return {
    folderGraph: () => [
      {
        path: '',
        childFolders: [],
        docs: [],
        assets: paths.map((path) => ({
          path,
          ext: '.png',
          byteLength: 1,
          updatedAt: 0,
          contentModifiedAt: 0,
        })),
      },
    ],
  };
}

function corpusOf(...args: Parameters<typeof storedCorpusOf>) {
  return { ...storedCorpusOf(...args), docRegistry: assetCatalog() };
}

type CollectedRewrite = Awaited<ReturnType<typeof collectAssetReferenceRewrites>>[number];

function rewrittenText({ edit, documentPath }: CollectedRewrite, source: string): string {
  return edit.apply(source, documentPath).markdown;
}

function headsOf(sources: Readonly<Record<string, string>>) {
  return Object.entries(sources).map(([name, content]) => head(name, content));
}

function rewrittenTexts(
  entries: readonly CollectedRewrite[],
  sources: Readonly<Record<string, string>>,
): [string, string][] {
  return entries.map((entry) => [
    entry.documentPath,
    rewrittenText(entry, sources[entry.documentPath]),
  ]);
}

describe('collectAssetReferenceRewrites', () => {
  test('folder-sync previews preserve the original wiki asset winner and project file-block target', async () => {
    const content =
      '![[pic.png|Hero]]\n<WikiEmbedFile src="../../local/pic.png" target="assets/pic.png" />\n';
    const preview = await previewAssetReferenceRewrites(
      {
        ...corpusOf([
          head('notes/deep/page.md', content),
          head('local/page.md', '![[pic.png|Local]]\n'),
        ]),
        docRegistry: assetCatalog(['assets/pic.png', 'local/pic.png', 'local/final.png']),
      },
      { fromPath: 'assets/pic.png', toPath: 'zarchive/final.png' },
      LINK_CANDIDATE_PAGE_CAP,
    );
    expect(preview.candidates).toEqual(['notes/deep/page.md']);
    expect(preview.rewrite(content, storedDocumentPath('notes/deep/page.md'))).toMatchObject({
      markdown:
        '![[zarchive/final.png|Hero]]\n<WikiEmbedFile src="../../local/pic.png" target="zarchive/final.png" />\n',
      rewrites: 2,
    });
    expect(
      preview.rewrite('![[pic.png|Local]]\n', storedDocumentPath('local/page.md')),
    ).toMatchObject({
      markdown: '![[pic.png|Local]]\n',
      rewrites: 0,
    });
  });

  test.each(['assets/final.png', 'archive/pic.png'])(
    'nested wiki references follow %s using the complete file catalog',
    async (toPath) => {
      const linking =
        '![[pic.png|Hero]]\n![[assets/pic.png]]\n<WikiEmbedFile src="../../assets/pic.png" target="assets/pic.png" />\n';
      const corpus = corpusOf([
        head('notes/deep/page.md', linking),
        head('local/page.md', '![[pic.png|Local]]\n'),
      ]);
      const pending = await collectAssetReferenceRewrites(
        {
          ...corpus,
          docRegistry: {
            folderGraph: () => [
              {
                path: '',
                childFolders: [],
                docs: [],
                assets: ['assets/pic.png', 'local/pic.png'].map((path) => ({
                  path,
                  ext: '.png',
                  byteLength: 1,
                  updatedAt: 0,
                  contentModifiedAt: 0,
                })),
              },
            ],
          },
        },
        [{ fromPath: 'assets/pic.png', toPath }],
      );
      expect(pending.map(({ documentPath }) => documentPath)).toEqual(['notes/deep/page.md']);
      const rewritten = rewrittenText(pending[0], linking);
      expect(rewritten).toContain(`![[${toPath}]]`);
      expect(rewritten).toContain(`target="${toPath}"`);
      expect(rewritten).toContain(`src="../../${toPath}"`);
    },
  );

  test('an embed that names a code file nearer the page stays when a stored file of that name moves', async () => {
    const sources = {
      'local/page.md': '![[data.json]]\n',
      'notes/page.md': '![[assets/data.json]]\n',
    };
    const pending = await collectAssetReferenceRewrites(
      {
        ...storedCorpusOf(headsOf(sources)),
        docRegistry: {
          ...assetCatalog(['assets/data.json']),
          catalogSnapshot: () => [
            {
              id: parseDocId('local-data'),
              path: storedDocumentPath('local/data.json'),
            },
          ],
        },
      },
      [{ fromPath: 'assets/data.json', toPath: 'assets/rows.json' }],
    );
    expect(rewrittenTexts(pending, sources)).toEqual([
      ['notes/page.md', '![[assets/rows.json]]\n'],
    ]);
  });

  test('asks the corpus for the basename so every link form of the path is a candidate', async () => {
    const corpus = corpusOf([
      head('a.md', '![x](/notes/beach.png)'),
      head('notes/b.md', '![x](beach.png)'),
      head('other/c.md', '![x](../notes/beach.png)'),
      head('d.md', 'no links'),
    ]);
    const pending = await collectAssetReferenceRewrites(corpus, mapping);
    expect(corpus.asked).toEqual([['beach.png']]);
    expect(pending.map((entry) => entry.documentPath)).toEqual([
      'a.md',
      'notes/b.md',
      'other/c.md',
    ]);
  });

  test('a candidate the engine does not rewrite is dropped, so over-matching costs nothing', async () => {
    const corpus = corpusOf([
      head('mentions.md', 'the file beach.png is discussed but never linked'),
      head('links.md', '![x](/notes/beach.png)'),
    ]);
    const pending = await collectAssetReferenceRewrites(corpus, mapping);
    expect(pending.map((entry) => entry.documentPath)).toEqual(['links.md']);
  });

  test('refuses above the ceiling with the count and the ceiling attached', async () => {
    const heads = Array.from({ length: ASSET_RENAME_REFERENCE_CEILING + 1 }, (_, index) =>
      head(`doc-${String(index).padStart(4, '0')}.md`, '![x](/notes/beach.png)'),
    );
    await expect(collectAssetReferenceRewrites(corpusOf(heads), mapping)).rejects.toThrow(
      AssetRenameTooManyReferencesError,
    );
    await expect(collectAssetReferenceRewrites(corpusOf(heads), mapping)).rejects.toMatchObject({
      referencingDocs: ASSET_RENAME_REFERENCE_CEILING + 1,
      ceiling: ASSET_RENAME_REFERENCE_CEILING,
    });
  });

  test('exactly at the ceiling is allowed', async () => {
    const heads = Array.from({ length: ASSET_RENAME_REFERENCE_CEILING }, (_, index) =>
      head(`doc-${index}.md`, '![x](/notes/beach.png)'),
    );
    const pending = await collectAssetReferenceRewrites(corpusOf(heads), mapping);
    expect(pending).toHaveLength(ASSET_RENAME_REFERENCE_CEILING);
  });

  test('refuses a move whose stored candidates exceed the cap before consulting resident documents', async () => {
    const corpus = corpusOf([
      head('a.md', '![x](/notes/beach.png)'),
      head('b.md', '![x](/notes/beach.png)'),
      head('c.md', '![x](/notes/beach.png)'),
    ]);
    const overlay = {
      [Symbol.iterator]: () => {
        throw new Error('resident documents were consulted');
      },
    };
    await expect(
      collectAssetReferenceRewrites(
        { ...corpus, hocuspocus: { documents: overlay as never } },
        mapping,
        2,
      ),
    ).rejects.toThrow(LinkCandidatesOverCapError);
  });

  test('a move mentioned in more pages than the default cap is refused with the 5,000-page limit named', async () => {
    const heads = Array.from({ length: LINK_CANDIDATE_PAGE_CAP + 1 }, (_, index) =>
      head(`doc-${index}.md`, 'the file beach.png is discussed'),
    );
    const refused = collectAssetReferenceRewrites(corpusOf(heads), mapping);
    await expect(refused).rejects.toThrow(
      'Nothing was renamed: a rename checks at most 5,000 documents for links to update, and more than 5,000 documents, or documents holding more than 32 MiB of text, mention the moved files.',
    );
    await expect(refused).rejects.toMatchObject({ retryable: false });
  });

  test('a move whose mention count is over the cap only because of pages not yet indexed is refused as retryable', async () => {
    const corpus = {
      hocuspocus: { documents: new Map() },
      documentCorpusReadService: {
        readStoredHeadsMentioning: async () =>
          ({ truncated: true, unindexedCounted: true }) as const,
      },
    };
    const refused = collectAssetReferenceRewrites(corpus as never, mapping);
    await expect(refused).rejects.toThrow(
      'Nothing was renamed: recently changed or imported documents are still being indexed, so not every document that may link to them can be checked yet. Try again once indexing finishes, which takes longer the larger the brain or import.',
    );
    await expect(refused).rejects.toMatchObject({ retryable: true });
  });

  test('an empty mapping list reads nothing', async () => {
    const corpus = corpusOf([head('a.md', '![x](/notes/beach.png)')]);
    expect(await collectAssetReferenceRewrites(corpus, [])).toEqual([]);
    expect(corpus.asked).toEqual([]);
  });

  test('a document whose only reference is its cover is collected with the cover rewritten', async () => {
    const sources = { 'trip.md': '---\ncover: /notes/beach.png\n---\n# Trip\n' };
    const pending = await collectAssetReferenceRewrites(corpusOf(headsOf(sources)), mapping);
    expect(pending.map(({ rewrites }) => rewrites)).toEqual([1]);
    expect(rewrittenTexts(pending, sources)).toEqual([
      ['trip.md', '---\ncover: /notes/dusk.png\n---\n# Trip\n'],
    ]);
  });

  test.each([
    [
      'R&D "plan".png',
      'cover: "/docs/page.assets/R&D \\"plan\\".png"',
      'cover: "/docs/page.assets/renamed.png"',
    ],
    [
      "Bob's.png",
      "cover: '/docs/page.assets/Bob''s.png'",
      "cover: '/docs/page.assets/renamed.png'",
    ],
  ])(
    'moving %s rewrites a stored page whose only reference is the quoted cover %s',
    async (name, cover, moved) => {
      const fromPath = `docs/page.assets/${name}`;
      const sources = { 'docs/page.md': `---\n${cover}\n---\n# Trip\n` };
      const pending = await collectAssetReferenceRewrites(
        {
          ...storedCorpusOf(headsOf(sources)),
          docRegistry: assetCatalog([fromPath]),
        },
        [{ fromPath, toPath: 'docs/page.assets/renamed.png' }],
      );
      expect(rewrittenTexts(pending, sources)).toEqual([
        ['docs/page.md', `---\n${moved}\n---\n# Trip\n`],
      ]);
    },
  );

  test.each([
    ['café.pdf', 'file: "[Map](./caf\\xE9.pdf)"'],
    ['café.pdf', 'file: "[[caf\\u00e9.pdf]]"'],
    ['Łódź 🗺.pdf', 'file: "[[\\u0141\\xF3d\\u017A \\U0001F5FA.pdf]]"'],
    ['Łódź 🗺.pdf', 'file: "[[\\u0141\\u00f3d\\u017a \\ud83d\\uddfa.pdf]]"'],
    ["Hiker's.pdf", "file: '[[Hiker''s.pdf]]'"],
    ['my map.pdf', 'file: "[Map](./my map.pdf)"'],
  ])('moving %s rewrites a stored page whose only link is the property %s', async (name, line) => {
    const sources = { 'trip.md': `---\n${line}\n---\n` };
    const pending = await collectAssetReferenceRewrites(
      { ...storedCorpusOf(headsOf(sources)), docRegistry: assetCatalog([name]) },
      [{ fromPath: name, toPath: 'plan.pdf' }],
    );
    expect(rewrittenTexts(pending, sources)).toEqual([
      ['trip.md', `---\n${line.replace(/(\[\[|\/)[^\]/]*\.pdf/, '$1plan.pdf')}\n---\n`],
    ]);
  });

  test('a body link and a cover in one document are both rewritten', async () => {
    const sources = {
      'notes/trip.md': '---\nbanner: "notes/beach.png"\n---\n![x](beach.png)\n',
    };
    const pending = await collectAssetReferenceRewrites(corpusOf(headsOf(sources)), mapping);
    expect(pending.map(({ rewrites }) => rewrites)).toEqual([2]);
    expect(rewrittenTexts(pending, sources)).toEqual([
      ['notes/trip.md', '---\nbanner: "notes/dusk.png"\n---\n![x](dusk.png)\n'],
    ]);
  });

  test('a page that links the asset only by its percent-encoded name is still rewritten', async () => {
    const sources = {
      'encoded.md': '![x](/notes/my%20beach.png)',
      'raw.md': '![[notes/my beach.png]]',
    };
    const pending = await collectAssetReferenceRewrites(corpusOf(headsOf(sources)), [
      { fromPath: 'notes/my beach.png', toPath: 'notes/dusk.png' },
    ]);
    expect(rewrittenTexts(pending, sources)).toEqual([
      ['encoded.md', '![x](/notes/dusk.png)'],
      ['raw.md', '![[notes/dusk.png]]'],
    ]);
  });

  test.each([
    ['an NFC link to a file stored decomposed', 'Noël.png', '![a](Noël.png)'],
    ['a decomposed link to a file stored NFC', 'Noël.png', '![a](Noël.png)'],
    ['a percent-encoded link', 'Noël famille.png', '![a](No%C3%ABl%20famille.png)'],
    ['a link spelled as a name that mixes both forms', 'Résumé.png', '![a](<Résumé.png>)'],
  ])('finds a stored page whose only link is %s', async (_case, name, link) => {
    const pending = await collectAssetReferenceRewrites(
      corpusOf([head('photos/page.md', `${link}\n`)]),
      [{ fromPath: `photos/${name}`, toPath: 'photos/renamed.png' }],
    );
    expect(pending.map((entry) => [entry.documentPath, entry.rewrites])).toEqual([
      ['photos/page.md', 1],
    ]);
  });

  test.each([
    [
      'R&D plan.png',
      '<img src="/docs/page.assets/R%26D plan.png" />',
      '<img src="/docs/page.assets/renamed.png" />',
    ],
    [
      '50% off.png',
      '<img src="/docs/page.assets/50%25 off.png" />',
      '<img src="/docs/page.assets/renamed.png" />',
    ],
    [
      'Take #2.png',
      '<img src="/docs/page.assets/Take %232.png" />',
      '<img src="/docs/page.assets/renamed.png" />',
    ],
    [
      'Noël & co.png',
      '<img src="/docs/page.assets/Noël %26 co.png" />',
      '<img src="/docs/page.assets/renamed.png" />',
    ],
    ['R&D plan.png', '![x](page.assets/R&D%20plan.png)', '![x](page.assets/renamed.png)'],
    ['café menu.png', '![x](page.assets/café%20menu.png)', '![x](page.assets/renamed.png)'],
    ['Noël & co.png', '![x](page.assets/No%C3%ABl%20&%20co.png)', '![x](page.assets/renamed.png)'],
    ['café (1).png', '![x](page.assets/caf%C3%A9%20(1).png)', '![x](page.assets/renamed.png)'],
    ['R&D (1).png', '![x](page.assets/R%26D%20(1).png)', '![x](page.assets/renamed.png)'],
    [
      'café #1 (draft).png',
      '![x](page.assets/café%20%231%20(draft).png)',
      '![x](page.assets/renamed.png)',
    ],
    ['café plan?.png', '![x](page.assets/café%20plan%3F.png)', '![x](page.assets/renamed.png)'],
    ['café 50%.png', '![x](page.assets/café%2050%25.png)', '![x](page.assets/renamed.png)'],
  ])('moving %s rewrites a stored page whose only link is %s', async (name, link, moved) => {
    const fromPath = `docs/page.assets/${name}`;
    const sources = { 'docs/page.md': `${link}\n` };
    const pending = await collectAssetReferenceRewrites(
      {
        ...storedCorpusOf(headsOf(sources)),
        docRegistry: assetCatalog([fromPath]),
      },
      [{ fromPath, toPath: 'docs/page.assets/renamed.png' }],
    );
    expect(rewrittenTexts(pending, sources)).toEqual([['docs/page.md', `${moved}\n`]]);
  });

  test('moving a file rewrites an open page that links it the way the editor writes its name', async () => {
    const fromPath = 'docs/page.assets/R&D plan.png';
    const open = { 'docs/page.md': '<img src="/docs/page.assets/R%26D plan.png" />\n' };
    const pending = await collectAssetReferenceRewrites(
      { ...storedCorpusOf([], open), docRegistry: assetCatalog([fromPath]) },
      [{ fromPath, toPath: 'docs/page.assets/renamed.png' }],
    );
    expect(rewrittenTexts(pending, open)).toEqual([
      ['docs/page.md', '<img src="/docs/page.assets/renamed.png" />\n'],
    ]);
  });

  test('moving a file rewrites an open page that links it with lowercase percent escapes', async () => {
    const fromPath = 'docs/page.assets/Noël & co.png';
    const open = { 'docs/page.md': '![x](page.assets/No%c3%abl%20&%20co.png)\n' };
    const pending = await collectAssetReferenceRewrites(
      { ...storedCorpusOf([], open), docRegistry: assetCatalog([fromPath]) },
      [{ fromPath, toPath: 'docs/page.assets/renamed.png' }],
    );
    expect(rewrittenTexts(pending, open)).toEqual([
      ['docs/page.md', '![x](page.assets/renamed.png)\n'],
    ]);
  });

  test('a resident document is judged by its live text, not by a mirror that has not caught up', async () => {
    const stored = {
      'stale-link.md': '![x](/notes/beach.png)',
      'mirror-only.md': '![x](/notes/beach.png)',
    };
    const open = {
      'stale-link.md': 'the link was deleted a second ago',
      'fresh-link.md': 'just typed ![x](/notes/beach.png)',
      __system__: '![x](/notes/beach.png)',
    };
    const pending = await collectAssetReferenceRewrites(corpusOf(headsOf(stored), open), mapping);
    expect(rewrittenTexts(pending, { ...stored, ...open })).toEqual([
      ['fresh-link.md', 'just typed ![x](/notes/dusk.png)'],
      ['mirror-only.md', '![x](/notes/dusk.png)'],
    ]);
  });
});

function openedTexts({
  entries,
  sessions,
}: Awaited<ReturnType<typeof openAssetReferenceRewrites>>): Record<string, string> {
  return Object.fromEntries(
    entries.map(({ documentPath }, index) => [
      documentPath,
      sessions[index].dc.document.getText('source').toString(),
    ]),
  );
}

describe('openAssetReferenceRewrites', () => {
  test('rewrites the opened live document so a lagging mirror cannot revert newer edits', async () => {
    const pending = await collectAssetReferenceRewrites(
      corpusOf([
        head('lagging.md', '![x](/notes/beach.png)'),
        head('unlinked-since.md', '![x](/notes/beach.png)'),
      ]),
      mapping,
    );
    const documents: Record<string, Document> = {
      'lagging.md': liveDocument('![x](/notes/beach.png) and a newer sentence'),
      'unlinked-since.md': liveDocument('no link any more'),
    };
    const opened = await openAssetReferenceRewrites(
      {
        sessionManager: {
          getSession: async (name: string) => ({ dc: { document: documents[name] } }),
        } as never,
      },
      pending,
      'session-key',
    );
    expect(rewrittenTexts(opened.entries, openedTexts(opened))).toEqual([
      ['lagging.md', '![x](/notes/dusk.png) and a newer sentence'],
    ]);
    expect(opened.sessions).toHaveLength(1);
  });
});

function readerOf(contents: Readonly<Record<string, string>>) {
  const read: string[] = [];
  return {
    read,
    docRegistry: assetCatalog(),
    documentReadService: {
      readDoc: async (name: string) => {
        read.push(name);
        return Object.hasOwn(contents, name)
          ? { ok: true as const, content: contents[name], docExt: '.md', lifecycle: null }
          : { ok: false as const, reason: 'not-found' as const };
      },
    } as never,
  };
}

describe('collectNamedAssetReferenceRewrites', () => {
  test.each([true, false])(
    'repairs wiki references after an external move, destination indexed: %s',
    async (destinationIndexed) => {
      const sources = {
        'notes/deep/page.md':
          '![[pic.png]]\n![[assets/pic.png]]\n<WikiEmbedFile src="/assets/pic.png" target="assets/pic.png" />\n',
        'local/page.md': '![[pic.png]]\n',
      };
      const reader = {
        ...readerOf(sources),
        docRegistry: assetCatalog([
          ...(destinationIndexed ? ['assets/final.png'] : []),
          'local/pic.png',
        ]),
      };
      const collected = await collectNamedAssetReferenceRewrites(
        reader,
        { fromPath: 'assets/pic.png', toPath: 'assets/final.png' },
        [storedDocumentPath('notes/deep/page.md'), storedDocumentPath('local/page.md')],
      );
      expect(collected.pending.map(({ rewrites }) => rewrites)).toEqual([4]);
      expect(rewrittenTexts(collected.pending, sources)).toEqual([
        [
          'notes/deep/page.md',
          '![[final.png]]\n![[assets/final.png]]\n<WikiEmbedFile src="/assets/final.png" target="assets/final.png" />\n',
        ],
      ]);
      expect(collected.skipped).toEqual([{ path: 'local/page.md', reason: 'not_linked' }]);
    },
  );

  test('reads only the named documents, once each, and says why each one it will not rewrite is skipped', async () => {
    const sources = {
      'trip.md': '---\ncover: /notes/beach.png\n---\n![x](/notes/beach.png)\n',
      'notes/day.md': '![x](beach.png)',
      'other/day.md': '![x](beach.png)',
      'unnamed.md': '![x](/notes/beach.png)',
    };
    const reader = readerOf(sources);
    const collected = await collectNamedAssetReferenceRewrites(reader, mapping[0], [
      storedDocumentPath('trip.md'),
      storedDocumentPath('other/day.md'),
      storedDocumentPath('missing.md'),
      storedDocumentPath('notes/day.md'),
      storedDocumentPath('trip.md'),
    ]);
    expect(reader.read).toEqual(['missing.md', 'notes/day.md', 'other/day.md', 'trip.md']);
    expect(collected.pending.map(({ rewrites }) => rewrites)).toEqual([1, 2]);
    expect(rewrittenTexts(collected.pending, sources)).toEqual([
      ['notes/day.md', '![x](dusk.png)'],
      ['trip.md', '---\ncover: /notes/dusk.png\n---\n![x](/notes/dusk.png)\n'],
    ]);
    expect(collected.skipped).toEqual([
      { path: 'missing.md', reason: 'not_found' },
      { path: 'other/day.md', reason: 'not_linked' },
    ]);
  });

  test('says a named document already links the destination when it links it instead of the source', async () => {
    const reader = readerOf({
      'notes/fixed.md': '![x](dusk.png)',
      'notes/cover.md': '---\ncover: /notes/dusk.png\n---\nbody\n',
      'other/day.md': '![x](dusk.png)',
    });
    const collected = await collectNamedAssetReferenceRewrites(reader, mapping[0], [
      storedDocumentPath('notes/fixed.md'),
      storedDocumentPath('notes/cover.md'),
      storedDocumentPath('other/day.md'),
    ]);
    expect(collected.pending).toEqual([]);
    expect(collected.skipped).toEqual([
      { path: 'notes/cover.md', reason: 'already_linked' },
      { path: 'notes/fixed.md', reason: 'already_linked' },
      { path: 'other/day.md', reason: 'not_linked' },
    ]);
  });
});

describe('openNamedAssetReferenceRewrites', () => {
  test('skips a document unlinked since collection and opens the rest', async () => {
    const reader = readerOf({
      'fine.md': '![x](/notes/beach.png)',
      'unlinked-since.md': '![x](/notes/beach.png)',
      'fixed-since.md': '![x](/notes/beach.png)',
    });
    const { pending } = await collectNamedAssetReferenceRewrites(reader, mapping[0], [
      storedDocumentPath('fine.md'),
      storedDocumentPath('unlinked-since.md'),
      storedDocumentPath('fixed-since.md'),
    ]);
    const documents: Record<string, Document> = {
      'fine.md': liveDocument('![x](/notes/beach.png) edited'),
      'unlinked-since.md': liveDocument('no link any more'),
      'fixed-since.md': liveDocument('![x](/notes/dusk.png)'),
    };
    const opened = await openNamedAssetReferenceRewrites(
      {
        sessionManager: {
          getSession: async (name: string) => ({ dc: { document: documents[name] } }),
        } as never,
      },
      pending,
      'session-key',
    );
    expect(rewrittenTexts(opened.entries, openedTexts(opened))).toEqual([
      ['fine.md', '![x](/notes/dusk.png) edited'],
    ]);
    expect(opened.sessions).toHaveLength(1);
    expect(opened.skipped).toEqual([
      { path: 'fixed-since.md', reason: 'already_linked' },
      { path: 'unlinked-since.md', reason: 'not_linked' },
    ]);
  });
});
