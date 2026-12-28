import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { SearchProjection, searchAdmitted, searchAdmittedDocuments } from './search-projection.ts';
import { admittedPathSql, buildSearchQuery, catalogPaths } from './search-query.ts';

let db: NodeBrainDb;
beforeEach(() => {
  db = openNodeSqliteDb(':memory:');
});
afterEach(() => {
  db.close();
});

test.each([
  ['Markdown', 'handbook.md', 'notes/handbook.md'],
  ['MDX', 'handbook.mdx', 'notes/handbook.mdx'],
  ['text document', 'handbook.txt', 'notes/handbook.txt'],
  ['upper-case Markdown', 'handbook.MD', 'notes/handbook.MD'],
  ['mixed-case Markdown', 'handbook.Md', 'notes/handbook.Md'],
])('search returns the filename for %s hits', async (_format, name, filename) => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('notes','p','notes')");
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES('d','p','notes',?,'e')",
    [name],
  );

  const answer = await new SearchProjection(db, 'p').buildSearchResponse({
    query: 'handbook',
    intent: 'omnibar',
    ranking: undefined,
    scopes: ['document'],
    limit: 3,
  });

  expect(answer.items).toEqual([
    expect.objectContaining({ id: 'd', kind: 'document', path: filename }),
  ]);
});

async function brainWith(content: {
  pages: readonly (readonly [id: string, name: string, text?: string])[];
  folder?: string;
  asset?: string;
}) {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  for (const [id, name, text] of content.pages) {
    await db.query("INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES(?,'p',?,'e')", [
      id,
      name,
    ]);
    if (text === undefined) continue;
    await db.query(
      "INSERT INTO doc_md_heads(doc_id,epoch,seq,total_bytes,chunk_count) VALUES(?,'e',1,?,1)",
      [id, Buffer.byteLength(text)],
    );
    await db.query(
      "INSERT INTO doc_md_chunks(doc_id,chunk_index,md_text,overlap) VALUES(?,0,?,'')",
      [id, text],
    );
  }
  if (content.folder !== undefined)
    await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('folder','p',?)", [
      content.folder,
    ]);
  if (content.asset !== undefined)
    await db.query(
      `INSERT INTO assets (asset_id,brain_id,name,name_fold,ext,sha256,byte_length,content_type,uploaded_by)
       VALUES ('image','p',?,?,'png',?,3,'image/png','u')`,
      [content.asset, content.asset.toLowerCase(), 'a'.repeat(64)],
    );
  const projection = new SearchProjection(db, 'p');
  return async (query: string) => {
    const answer = await projection.buildSearchResponse({
      query,
      intent: 'full_text',
      ranking: 'navigation',
      scopes: ['document', 'folder', 'asset', 'content'],
      limit: 10,
    });
    return answer.items.map(({ id, path }) => ({ id, path }));
  };
}

async function listed(query: string, ranking: 'navigation' | 'relevance', limit: number) {
  const { items, truncated } = await new SearchProjection(db, 'p').buildSearchResponse({
    query,
    intent: 'full_text',
    ranking,
    scopes: ['document', 'folder', 'content'],
    limit,
  });
  return { ids: items.map((item) => item.id), truncated };
}

async function addFolders(folders: readonly (readonly [id: string, name: string])[]) {
  for (const [id, name] of folders)
    await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES(?,'p',?)", [id, name]);
}

test.each(['✅', '🔴', '→', '€', '🏳️‍🌈', '❤️'])(
  'finds %s in names and page text with or without emoji presentation',
  async (sign) => {
    const plain = sign.replaceAll('\ufe0f', '');
    const find = await brainWith({
      pages: [
        ['named', `Route ${plain}.md`],
        ['named-as-typed', `Walk ${sign}.md`],
        ['body', 'Log.md', `Arrival ${sign}`],
        ['other', 'Notes.md', 'Arrival'],
        ['deleted', 'Old.md', sign],
        ['stale', 'Previous.md', sign],
      ],
    });
    await db.query("UPDATE docs SET deleted_at=1 WHERE doc_id='deleted'");
    await db.query("UPDATE docs SET current_epoch='next' WHERE doc_id='stale'");
    for (const query of new Set([plain, sign])) {
      expect((await find(query)).map((hit) => hit.id)).toEqual(['named', 'named-as-typed', 'body']);
    }
  },
);

test('a sign shows the words around it, however the page stores it', async () => {
  const opening = 'Pack the tent and the stove. '.repeat(30);
  await brainWith({
    pages: [
      ['typed', 'Typed.md', `${opening}March \u{1f3f3}\ufe0f\u200d\u{1f308} at noon`],
      ['plain', 'Plain.md', `${opening}March \u{1f3f3}\u200d\u{1f308} at noon`],
    ],
  });
  const { items } = await new SearchProjection(db, 'p').buildSearchResponse({
    query: '\u{1f3f3}\ufe0f\u200d\u{1f308}',
    intent: 'full_text',
    ranking: 'navigation',
    scopes: ['document', 'content'],
    limit: 10,
  });
  expect(items).toHaveLength(2);
  for (const { snippet } of items) expect(snippet).toMatch(/March .+ at noon$/);
});

test.each([
  ['เดินทาง', 'เขาเดินทางกลับบ้าน', 'เด นทาง', ['sentence', 'fragments']],
  ['ไป', 'เขาไปโรงเรียน', 'ไ ป', ['sentence']],
  ['มี', 'วันนี้มีฝน', 'มา', ['sentence', 'fragments']],
  ['ເດີນທາງ', 'ເຮົາເດີນທາງກັບບ້ານ', 'ເດ ນທາງ', ['sentence', 'fragments']],
  ['ដំណើរ', 'យើងធ្វើដំណើរទៅសាលា', 'ដ ណ រ', ['sentence', 'fragments']],
  ['ခရီး', 'ကျွန်တော်ခရီးထွက်တယ်', 'ခရ', ['sentence', 'fragments']],
])(
  'search finds %s inside a sentence, and a page with only its parts below, if at all',
  async (query, sentence, fragments, ids) => {
    const find = await brainWith({
      pages: [
        ['sentence', 'Notes.md', sentence],
        ['fragments', 'Other.md', fragments],
      ],
    });
    expect((await find(query)).map((item) => item.id)).toEqual(ids);
  },
);

test('a name finds the page whose text has an invisible space between its parts', async () => {
  const find = await brainWith({
    pages: [
      ['copied', 'Copied.md', 'ภาพ\u200bโดย\u200bทิพย์\u200bวัลย์\u200bใน\u200bเมือง'],
      ['other', 'Other.md', 'เมืองใหม่'],
      ['car', 'Road.md', 'car'],
    ],
  });
  expect.soft((await find('ทิพย์วัลย์')).map((item) => item.id)).toEqual(['copied']);
  expect.soft((await find('ทิพย์วัลย์ OR car')).map((item) => item.id)).toEqual(['car', 'copied']);
});

test('a page with an invisible space in the word stands below the pages that hold it whole', async () => {
  const find = await brainWith({
    pages: [
      ['copied', 'Copied.md', 'โดย\u200bทิพย์\u200bวัลย์\u200bใน'],
      ['whole', 'Whole.md', 'ภาพโดยทิพย์วัลย์ในเมือง'],
    ],
  });
  expect.soft((await find('ทิพย์วัลย์')).map((item) => item.id)).toEqual(['whole', 'copied']);
  const upTo = (limit: number) => listed('ทิพย์วัลย์', 'relevance', limit);
  expect.soft(await upTo(1)).toEqual({ ids: ['whole'], truncated: true });
  expect.soft(await upTo(2)).toEqual({ ids: ['whole', 'copied'], truncated: false });
});

test.each([
  { kind: 'pages', whole: 4, parts: 2, count: 6, truncated: false },
  { kind: 'pages', whole: 4, parts: 3, count: 6, truncated: true },
  { kind: 'folders', whole: 3, parts: 3, count: 3, truncated: true },
])(
  'below $whole $kind with the whole word, $parts with its parts fill only the places left free',
  async ({ kind, whole, parts, count, truncated }) => {
    const texts = [
      ...Array.from({ length: parts }, (_, index) => [`a-parts-${index}`, 'car เด นทาง'] as const),
      ...Array.from(
        { length: whole },
        (_, index) => [`b-whole-${index}`, 'car เขาเดินทาง'] as const,
      ),
    ];
    await brainWith({
      pages: kind === 'pages' ? texts.map(([id, text]) => [id, `${id}.md`, text]) : [],
    });
    if (kind === 'folders') await addFolders(texts.map(([id, text]) => [id, `${id} ${text}`]));
    expect(await listed('เดินทาง car', 'navigation', 50)).toEqual({
      ids: [
        ...texts.slice(parts).map(([id]) => id),
        ...texts.slice(0, count - whole).map(([id]) => id),
      ],
      truncated,
    });
  },
);

test('a full list of names leaves the places for page text to a page with the parts of the word', async () => {
  await brainWith({
    pages: [
      ...Array.from({ length: 6 }, (_, page) => [`name-${page}`, `${page} ทิพย์วัลย์.md`] as const),
      ['copied', 'Copied.md', 'โดย\u200bทิพย์\u200bวัลย์\u200bใน'],
    ],
  });
  await addFolders([0, 1, 2, 3].map((folder) => [`folder-${folder}`, `ทิพย์วัลย์ ${folder}`]));
  const answer = await listed('ทิพย์วัลย์', 'navigation', 50);
  expect.soft(answer.ids).toHaveLength(10);
  expect.soft(answer.ids.at(-1)).toBe('copied');
  expect.soft(answer.truncated).toBe(true);
});

test('no typo matches are listed below the only page with the whole word', async () => {
  const find = await brainWith({
    pages: [
      ['trip', 'A.md', 'station เขาเดินทาง'],
      ['typo', 'B.md', 'statien เขาเดินทาง'],
    ],
  });
  expect((await find('เดินทาง station')).map((item) => item.id)).toEqual(['trip']);
});

test.each([
  ['เดินทาง', 'travel เขาเดินทางกลับบ้าน'],
  ['ก็', 'travel เขาก็ไป'],
])('a page that holds %s behind NOT stays out when no other page is left', async (word, text) => {
  const find = await brainWith({ pages: [['excluded', 'Trip.md', text]] });
  expect.soft((await find('travel')).map((item) => item.id)).toEqual(['excluded']);
  expect.soft(await find(`travel NOT ${word}`)).toEqual([]);
});

test('a phrase with too many parts to look for is not refused, and its answer says that more may match', async () => {
  const phrase = 'ที่นี่มีปีที่ดีกี่ปีที่นี่มีปีที่ดีกี่ปีที่นี่';
  await brainWith({ pages: [['whole', 'Whole.md', `เขา${phrase}`]] });
  expect.soft(await listed(phrase, 'navigation', 10)).toEqual({ ids: ['whole'], truncated: true });
  expect.soft(await listed(`${phrase}มี`, 'navigation', 10)).toEqual({ ids: [], truncated: true });
});

test('a word on more pages than one search may check is found, and excluded, inside their sentences', async () => {
  const find = await brainWith({
    pages: [
      ['fragments', 'A.md', 'เด นทาง'],
      ['parked', 'B.md', 'car'],
      ['driven', 'C.md', 'car เขาเดินทาง'],
    ],
  });
  const pages =
    'WITH RECURSIVE pages(i) AS (SELECT 10000 UNION ALL SELECT i+1 FROM pages WHERE i<18192)';
  await db.query(
    `${pages} INSERT INTO docs(doc_id,brain_id,name,current_epoch) SELECT 'trip-'||i,'p','Trip'||i||'.md','e' FROM pages`,
  );
  await db.query(
    `${pages} INSERT INTO doc_md_heads(doc_id,epoch,seq,total_bytes,chunk_count) SELECT 'trip-'||i,'e',1,51,1 FROM pages`,
  );
  await db.query(
    `${pages} INSERT INTO doc_md_chunks(doc_id,chunk_index,md_text,overlap) SELECT 'trip-'||i,0,'เขาเดินทางกลับบ้าน','' FROM pages`,
  );
  await expect(find('✅')).rejects.toMatchObject({
    reason: 'work_cap',
    cost: { bodies: 'planned', chunkChecks: 8193 },
  });
  expect
    .soft((await find('เดินทาง')).map((item) => item.id))
    .toEqual(['driven', ...Array.from({ length: 5 }, (_, page) => `trip-${10000 + page}`)]);
  expect.soft((await find('car NOT เดินทาง')).map((item) => item.id)).toEqual(['parked']);
});

test('marked words still match and exclude at the scan and work limits', async () => {
  const find = await brainWith({
    pages: [
      ['start', 'A.md', 'ปี มี ก็ travel'],
      ['other', 'B.md', 'travel'],
      ['bulk', 'C.md', 'station'],
    ],
  });
  const add = async (from: number, to: number) => {
    await db.query(
      `WITH RECURSIVE chunks(i) AS (SELECT ? UNION ALL SELECT i+1 FROM chunks WHERE i<?)
       INSERT INTO doc_md_chunks(doc_id,chunk_index,md_text,overlap)
       SELECT 'bulk',i,'station ที่ นี้ เป็น อยู่ ban','' FROM chunks`,
      [from, to],
    );
    await db.query("UPDATE doc_md_heads SET chunk_count=? WHERE doc_id='bulk'", [to + 1]);
  };
  await add(1, 4097);
  expect.soft((await find('มี OR ation')).map((item) => item.id)).toEqual(['start', 'bulk']);
  expect.soft((await find('ที่ นี้')).map((item) => item.id)).toEqual(['bulk']);
  expect.soft((await find('เป็น อยู่')).map((item) => item.id)).toEqual(['bulk']);
  await add(4098, 8190);
  expect.soft((await find('ปี มี')).map((item) => item.id)).toEqual(['start']);
  expect.soft((await find('travel NOT ก็')).map((item) => item.id)).toEqual(['other']);
});

test.each([
  ['ဦး', 'ဥ\u102eး'],
  ['အဆင\u103a\u1037', 'အဆင\u1037\u103a'],
  ['အဆင\u1037\u103aမြင\u1037\u103a', 'အဆင\u1037\u103aမြင\u103a\u1037'],
])('either spelling of %s finds both spellings in page text', async (first, second) => {
  const find = await brainWith({
    pages: [
      ['a', 'A.md', `သူက${first}ပါ`],
      ['b', 'B.md', `သူက${second}ပါ`],
    ],
  });
  for (const query of [first, second])
    expect.soft((await find(query)).map((item) => item.id).sort()).toEqual(['a', 'b']);
});

test.each([
  ['เดินทาง', 'เด็ก', 'เดินทาง'],
  ['အဆင\u103a\u1037', 'အဆင', 'အဆင\u1037\u103a'],
  ['ทิพย์วัลย์', 'ทิ', 'ทิพย์\u200bวัลย์'],
])('the excerpt shows the whole word %s beyond a similar beginning', async (query, start, word) => {
  await brainWith({ pages: [['a', 'Trip.md', `${start} ${'x '.repeat(300)}${word} trip`]] });
  const answer = await new SearchProjection(db, 'p').buildSearchResponse({
    query: `${query} AND trip`,
    intent: 'full_text',
    ranking: undefined,
    scopes: undefined,
    limit: 1,
  });
  expect(answer.items[0]?.snippet).toContain(word);
});

test('navigation finds both Unicode spellings of a name and returns the stored path', async () => {
  const find = await brainWith({
    pages: [
      ['a', 'Re\u0301sume\u0301.md'],
      ['b', 'Chloé.md'],
      ['c', 'Été.md'],
    ],
    folder: 'ПРОЕКТЫ',
    asset: 'Łódź.png',
  });
  await db.query(
    "INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES('b','e',1,'ОБНОВЛЕНИЕ СБОРКИ И НАСТРОЙКА ДОСТУПА')",
  );
  const paths = async (query: string) => (await find(query)).map((item) => item.path);

  expect(await paths('Résumé')).toEqual(['Re\u0301sume\u0301.md']);
  expect(await paths('Chloe\u0301')).toEqual(['Chloé.md']);
  expect(await paths('E\u0301te\u0301')).toEqual(['Été.md']);
  expect(await paths('resume')).toEqual([]);
  for (const [query, path] of [
    ['été', 'Été.md'],
    ['e\u0301TÉ', 'Été.md'],
    ['обновление сборки и настройка доступа', 'Chloé.md'],
    ['проекты', 'ПРОЕКТЫ'],
    ['рОеК', 'ПРОЕКТЫ'],
    ['łÓDŹ', 'Łódź.png'],
  ] as const) {
    expect.soft(await paths(query), query).toEqual([path]);
  }
});

test.each([
  {
    what: 'a folder in the spelling it was typed in, ahead of a page that shares the word',
    pages: [['page', 'Tiếng Việt.md']],
    folder: 'Tiê\u0301ng',
    query: 'Tiê\u0301ng',
    ids: ['folder', 'page'],
  },
  {
    what: 'names and texts with a letter that Unicode normalization takes apart',
    pages: [
      ['name', '\u09b8\u09ae\u09df.md'],
      ['text', 'Notes.md', '\u09b8\u09ae\u09df'],
    ],
    query: '\u09b8\u09ae\u09df',
    ids: ['name', 'text'],
  },
  {
    what: 'the same name typed with a keyboard that writes this letter in two parts',
    pages: [['name', '\u09b8\u09ae\u09df.md']],
    query: '\u09b8\u09ae\u09af\u09bc',
    ids: ['name'],
  },
  {
    what: 'a name with two marks on one letter that a keyboard saved half put together',
    pages: [['name', 'Viê\u0323t Nam.md']],
    query: 'việt nam',
    ids: ['name'],
  },
  {
    what: 'a name by a word that such a keyboard types',
    pages: [['name', 'Việt Nam.md']],
    query: 'viê\u0323t',
    ids: ['name'],
  },
  {
    what: 'a name with the capital ẞ',
    pages: [],
    folder: 'STRAẞE',
    query: 'straße',
    ids: ['folder'],
  },
  {
    what: 'words copied from a page that stores them as separate letters',
    pages: [
      ['text', 'Notes.md', '\u1100\u1161 \u1102\u1161'],
      ['name', '가 나.md'],
    ],
    query: '\u1100\u1161 \u1102\u1161',
    ids: ['name', 'text'],
  },
  {
    what: 'a text in separate letters when that spelling of the word comes first',
    pages: [['text', 'Notes.md', '\u1100\u1161']],
    query: '\u1100\u1161 OR 가',
    ids: ['text'],
  },
  {
    what: 'a text in separate letters when that spelling of the word comes last',
    pages: [['text', 'Notes.md', '\u1100\u1161']],
    query: '가 OR \u1100\u1161',
    ids: ['text'],
  },
  {
    what: 'part of a word in a text that stores its accents separately',
    pages: [['text', 'Notes.md', 'de\u0301cafe\u0301ine\u0301']],
    query: 'cafe\u0301',
    ids: ['text'],
  },
  {
    what: 'a pasted word inside texts without spaces, however they store its letters',
    pages: [
      ['apart', 'Notes.md', 'この\u30c6\u3099ータを'],
      ['composed', 'Other.md', 'このデータを'],
    ],
    query: '\u30c6\u3099ータ',
    ids: ['apart', 'composed'],
  },
  {
    what: 'a word copied from a text that mixes both spellings',
    pages: [['mixed', 'Notes.md', '앞가\u1102\u1161다']],
    query: '가\u1102\u1161다',
    ids: ['mixed'],
  },
  {
    what: 'a pasted Greek word in a text that stores its accent separately, in other capitals',
    pages: [['text', 'Notes.md', 'Συ\u0301νδεσμος']],
    query: 'ΣΥ\u0301ΝΔΕΣΜΟΣ',
    ids: ['text'],
  },
  {
    what: 'a syllable whose last letter was typed apart',
    pages: [['text', 'Notes.md', '각']],
    query: '가\u11a8',
    ids: ['text'],
  },
  {
    what: 'the letter that was typed, not the one it is built on',
    pages: [['base', '\u0915.md']],
    folder: '\u0958',
    query: '\u0958',
    ids: ['folder'],
  },
  {
    what: 'a name by its copied beginning ahead of one that holds the word',
    pages: [
      ['inside', 'xRésume.md'],
      ['beginning', 'Re\u0301sume\u0301.md'],
    ],
    query: 're\u0301sume',
    ids: ['beginning', 'inside'],
  },
  {
    what: 'a file by its stored name beside a letter that grows in lower case',
    pages: [],
    asset: 'Cafe\u0301 thé İzmir.png',
    query: 'cafe thé İ',
    ids: ['image'],
  },
  {
    what: 'a file by its stored name when another alternative has an accent',
    pages: [],
    asset: 'Cafe\u0301.png',
    query: 'cafe OR thé',
    ids: ['image'],
  },
  {
    what: 'a page with one word in its title and the other inside a word of its text',
    pages: [['page', 'ÉTÉ.md', 'rotation']],
    query: 'été AND ation',
    ids: ['page'],
  },
] as const)('search finds $what', async ({ query, ids, ...content }) => {
  const find = await brainWith(content);
  expect((await find(query)).map((item) => item.id)).toEqual(ids);
});

test('the beginning of a name with a separate accent ranks ahead of matches in the text', async () => {
  const bodies = Array.from(
    { length: 7 },
    (_, i) => [`body-${i}`, `Notes ${i}.md`, 'Un thé au cafe.'] as const,
  );
  const find = await brainWith({ pages: [['name', 'Thé Cafe\u0301.md'], ...bodies] });
  const ids = (await find('thé cafe')).map((item) => item.id);
  expect(ids).toEqual(['name', ...bodies.slice(0, 6).map(([id]) => id)]);
});

test.each([
  { query: 'guide NOT cafe', found: ['accent', 'other'] },
  { query: 'guide NOT cafe OR thé', found: ['accent', 'other'] },
  { query: 'guide NOT CAFÉ', found: ['other'] },
  { query: 'guide NOT cafe\u0301', found: ['other'] },
  { query: 'guide NOT \u1100\u1161', found: ['accent'] },
  { query: '\u1100\u1161 NOT café', found: ['other'] },
  { query: 'guide NOT \u30c6\u3099 OR thé', found: ['accent', 'other'] },
  { query: 'guide NOT \u30c6\u3099ガ', found: ['accent', 'other'] },
])('$query leaves out only pages with that word', async ({ query, found }) => {
  const find = await brainWith({
    pages: [
      ['accent', 'Café Guide.md', 'A guide.'],
      ['other', 'Guide.md', '\u1100\u1161 \u30c6キスト \u30c6 ガス'],
    ],
  });
  expect((await find(query)).map((item) => item.id).sort()).toEqual(found);
});

test('a name pasted with separate accents finds that name alone, however many accents it has', async () => {
  const title =
    'Réunion préparatoire générale réservée spécialement aux équipes de Montréal et Québec';
  const find = await brainWith({
    pages: [
      ['title', `${title}.md`],
      ['name', 'Cafe\u0301ine.md'],
      ['words', 'Cafe Engine.md', 'A cafe.'],
    ],
  });
  expect(await find(title.normalize('NFD'))).toEqual([{ id: 'title', path: `${title}.md` }]);
  expect((await find('cafe\u0301ine')).map((item) => item.id)).toEqual(['name']);
});

test('the exact file name of a page ranks above an exact title, and that above a folder of the name', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('a','p','arrival.md','e'),('b','p','harbor.md','e'),('c','p','harbor.md.md','e')",
  );
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('f','p','harbor')");
  await db.query(
    "INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES('a','e',1,'Harbor'),('b','e',1,'Port'),('c','e',1,'Quay')",
  );
  await db.query(
    "INSERT INTO doc_md_heads(doc_id,epoch,seq,total_bytes,chunk_count) VALUES('a','e',1,8,1)",
  );
  await db.query(
    "INSERT INTO doc_md_chunks(doc_id,chunk_index,md_text,overlap) VALUES('a',0,'# Harbor','')",
  );
  const answer = await new SearchProjection(db, 'p').buildSearchResponse({
    query: 'harbor',
    intent: 'full_text',
    ranking: 'navigation',
    scopes: ['document', 'content', 'folder'],
    limit: 10,
  });
  expect(answer.items.map((item) => item.path)).toEqual([
    'harbor.md',
    'arrival.md',
    'harbor',
    'harbor.md.md',
  ]);
});

test('an exact name ranks ahead of a prefix, a substring and a body match across cases', async () => {
  const find = await brainWith({
    pages: [
      ['exact', 'σύνδεσμος.md'],
      ['prefix', 'ΣΎΝΔΕΣΜΟΣ 2.md'],
      ['inside', '1 Σύνδεσμος.md'],
      ['body', 'Notes.md', 'σύνδεσμος'],
    ],
  });
  expect((await find('Σύνδεσμος')).map((item) => item.id)).toEqual([
    'exact',
    'prefix',
    'inside',
    'body',
  ]);
});

test('each match carries the ID of the document, folder or asset it names', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query(
    "INSERT INTO folders(folder_id,brain_id,name) VALUES('fld_handbook00000000000000000','p','handbook')",
  );
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('doc_handbook00000000000000000','p','handbook-notes.md','e')",
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length, content_type, uploaded_by)
     VALUES ('ast_handbook00000000000000000', 'p', 'handbook.png', 'handbook.png', 'png', ?, 3, 'image/png', 'u')`,
    ['a'.repeat(64)],
  );
  const projection = new SearchProjection(db, 'p');
  const search = (scopes: ('document' | 'folder' | 'content' | 'asset')[]) =>
    projection.buildSearchResponse({
      query: 'handbook',
      intent: 'omnibar',
      ranking: undefined,
      scopes,
      limit: 10,
    });

  const everything = await search(['document', 'folder', 'asset']);
  expect(
    everything.items
      .map(({ id, kind, path }) => ({ id, kind, path }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  ).toEqual([
    { id: 'fld_handbook00000000000000000', kind: 'folder', path: 'handbook' },
    { id: 'doc_handbook00000000000000000', kind: 'document', path: 'handbook-notes.md' },
    { id: 'ast_handbook00000000000000000', kind: 'asset', path: 'handbook.png' },
  ]);
  expect((await search(['asset'])).items.map(({ kind }) => kind)).toEqual(['asset']);
  expect((await search(['folder'])).items.map(({ kind }) => kind)).toEqual(['folder']);
  expect((await search(['document'])).items.map(({ kind }) => kind)).toEqual(['document']);
});

test('search preserves matching for Markdown filenames and breaks equal scores by the returned path', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('notes','p','notes')");
  await db.query(`INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES
    ('a','p','notes','handbook.md','e'),('b','p','notes','handbook-draft.md','e')`);
  const projection = new SearchProjection(db, 'p');
  const search = (query: string) =>
    projection.buildSearchResponse({
      query,
      intent: 'omnibar',
      ranking: undefined,
      scopes: ['document'],
      limit: 3,
    });

  const { items } = await search('notes/');
  expect(items.map(({ path }) => path)).toEqual(['notes/handbook-draft.md', 'notes/handbook.md']);
  expect((await search('notes AND md')).items).toEqual([]);
});

test('equal scores at the same path come back as asset, folder, then document', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query(
    "INSERT INTO folders(folder_id,brain_id,name) VALUES('fld_handbook00000000000000000','p','handbook')",
  );
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('doc_handbook00000000000000000','p','handbook.md','e')",
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length, content_type, uploaded_by)
     VALUES ('ast_handbook00000000000000000', 'p', 'handbook', 'handbook', '', ?, 3, 'application/octet-stream', 'u')`,
    ['a'.repeat(64)],
  );

  const { items } = await new SearchProjection(db, 'p').buildSearchResponse({
    query: 'handb',
    intent: 'omnibar',
    ranking: undefined,
    scopes: ['document', 'folder', 'asset'],
    limit: 10,
  });

  expect(items.map(({ kind, path }) => [kind, path])).toEqual([
    ['asset', 'handbook'],
    ['folder', 'handbook'],
    ['document', 'handbook.md'],
  ]);
});

async function admitted(paths: readonly string[]): Promise<string[]> {
  const values = paths.map(() => '(?)').join(',');
  const result = await db.query<{ path: string }>(
    `WITH candidates(path) AS (VALUES ${values}) SELECT path FROM candidates WHERE ${admittedPathSql} ORDER BY path`,
    [...paths],
  );
  return result.rows.map((row) => row.path);
}

test('skill files stay out of search in root dot folders and the retired dir', async () => {
  expect(
    await admitted([
      'notes/daily.md',
      '.ok/skills/research/SKILL.md',
      '.ok/skills/research/references/sources.md',
      '.claude/skills/research/SKILL.md',
    ]),
  ).toEqual(['notes/daily.md']);
});

test('templates under the config dir are searchable and every retired dir row stays hidden', async () => {
  expect(
    await admitted([
      '.openknowledge/templates/daily',
      'people/.openknowledge/templates/person',
      '.ok/templates/daily',
      'people/.ok/templates/person',
      '.OK/config',
      'people/.ok-archive/notes',
    ]),
  ).toEqual([
    '.openknowledge/templates/daily',
    'people/.ok-archive/notes',
    'people/.openknowledge/templates/person',
  ]);
});

test('search refuses a path with a whole .. segment and admits two dots inside a name', async () => {
  const named = ['..draft.md', 'dots...md', 'notes/v1..v2 notes.md', 'v1..v2/plan.md'];
  expect(await admitted([...named, '..', '../plan.md', 'notes/../plan.md', 'notes/..'])).toEqual(
    named,
  );
});

test('a document path resolved from its own ancestors, or for many documents at once, matches the whole-tree catalog', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','P'),('q','Q')");
  const folder = (id: string, brain: string, parent: string | null, name: string) =>
    db.query('INSERT INTO folders(folder_id,brain_id,parent_folder_id,name) VALUES(?,?,?,?)', [
      id,
      brain,
      parent,
      name,
    ]);
  await folder('notes', 'p', null, 'notes');
  await folder('deep', 'p', 'notes', 'deep');
  await folder('gone', 'p', 'notes', 'gone');
  await db.query("UPDATE folders SET deleted_at=1 WHERE folder_id='gone'");
  await folder('under-gone', 'p', 'gone', 'kept');
  await folder('foreign', 'q', null, 'foreign');
  await folder('loop-a', 'p', null, 'loop-a');
  await folder('loop-b', 'p', 'loop-a', 'loop-b');
  await db.query("UPDATE folders SET parent_folder_id='loop-b' WHERE folder_id='loop-a'");
  await folder('config', 'p', null, '.ok');
  const docs: Array<[string, string | null, string]> = [
    ['root', null, 'Readme.md'],
    ['nested', 'deep', 'Plan.md'],
    ['mdx', 'deep', 'Page.mdx'],
    ['text', 'deep', 'app.ts'],
    ['buried', 'under-gone', 'Lost.md'],
    ['crossed', 'foreign', 'Moved.md'],
    ['cycled', 'loop-b', 'Spin.md'],
    ['config', 'config', 'config.md'],
  ];
  for (const [id, parent, name] of docs)
    await db.query(
      'INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,?,?,?,?)',
      [id, 'p', parent, name, 'e'],
    );
  const resolved: Record<string, boolean> = {};
  for (const [id] of docs) {
    const catalog = await db.query<{ path: string }>(
      `${catalogPaths} SELECT path FROM document_paths WHERE doc_id=? AND current_epoch=? AND ${admittedPathSql}`,
      [id, 'e'],
    );
    resolved[id] = await db.transaction((tx) => searchAdmitted(tx, id, 'e'));
    expect(resolved[id]).toBe(catalog.rows.length === 1);
  }
  expect(resolved).toEqual({
    root: true,
    nested: true,
    mdx: true,
    text: true,
    buried: false,
    crossed: false,
    cycled: false,
    config: false,
  });
  const batched = await db.transaction((tx) =>
    searchAdmittedDocuments(
      tx,
      docs.map(([id]) => ({ docId: id, epoch: 'e' })),
    ),
  );
  expect([...batched].sort()).toEqual(
    Object.keys(resolved)
      .filter((id) => resolved[id])
      .sort(),
  );
  expect(
    await db.transaction((tx) => searchAdmittedDocuments(tx, [{ docId: 'root', epoch: 'stale' }])),
  ).toEqual(new Set());
});

test('search statements keep one text across brains and typo expansions', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','P'),('q','Q')");
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('d','p','telemetry.md','e')",
  );
  await db.query(
    "INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES('d','e',1,'telemetry')",
  );
  const built = (query: string, brain: string) =>
    db.transaction((tx) =>
      buildSearchQuery(
        tx,
        {
          query,
          intent: 'full_text',
          ranking: undefined,
          scopes: undefined,
          limit: 20,
        },
        brain,
      ),
    );
  const typo = await built('telemety', 'p');
  expect(JSON.parse(String(typo.bindings[0]))).toContainEqual([[1, ['telemety', 'telemetry']]]);
  for (const other of [await built('roadmaps', 'p'), await built('telemety', 'q')]) {
    expect(other.sql).toBe(typo.sql);
  }
});

async function seedFileNames(): Promise<void> {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('notes','p','notes')");
  const docs: Array<[string, string, string | null]> = [
    ['setup', 'setup.mdx', 'Setup guide'],
    ['plain', 'plain.md', null],
    ['beta', 'beta.md.md', null],
    ['config', 'config.yaml', 'ignored title'],
    ['readme', 'README', null],
    ['opencode', 'opencode.json', null],
    ['opencode-page', 'opencode.json.md', null],
    ['opencode-notes', 'opencode-notes.md', null],
  ];
  for (const [id, name, title] of docs) {
    await db.query(
      "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,'p','notes',?,'e')",
      [id, name],
    );
    await db.query("INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES(?,'e',1,?)", [
      id,
      title ?? '',
    ]);
  }
}

test('search reports each file name with its own path and title', async () => {
  await seedFileNames();
  const projection = new SearchProjection(db, 'p');
  const found = async (query: string) =>
    (
      await projection.buildSearchResponse({
        query,
        intent: 'omnibar',
        ranking: undefined,
        scopes: ['document'],
        limit: 10,
      })
    ).items.map(({ id, path, title }) => ({ id, path, title }));

  expect(await found('setup')).toEqual([
    { id: 'setup', path: 'notes/setup.mdx', title: 'Setup guide' },
  ]);
  expect(await found('plain')).toEqual([{ id: 'plain', path: 'notes/plain.md', title: 'plain' }]);
  expect(await found('beta')).toEqual([{ id: 'beta', path: 'notes/beta.md.md', title: 'beta.md' }]);
  expect(await found('beta.md')).toEqual([
    { id: 'beta', path: 'notes/beta.md.md', title: 'beta.md' },
  ]);
  expect(await found('config')).toEqual([
    { id: 'config', path: 'notes/config.yaml', title: 'config.yaml' },
  ]);
  expect(await found('README')).toEqual([{ id: 'readme', path: 'notes/README', title: 'README' }]);
  expect((await found('notes AND md')).map(({ id }) => id).sort()).toEqual(['beta', 'setup']);
  expect((await found('notes AND mdx')).map(({ id }) => id)).toEqual(['setup']);
});

test('a hidden config name ranks below a visible match, as a text document or a page', async () => {
  await seedFileNames();
  const projection = new SearchProjection(db, 'p');
  const answer = await projection.buildSearchResponse({
    query: 'opencode',
    intent: 'omnibar',
    ranking: 'relevance',
    scopes: ['document'],
    limit: 10,
  });
  expect(answer.items.map(({ id }) => id)).toEqual(['opencode-notes', 'opencode', 'opencode-page']);
});

test("a skill's folder ranks above its side files for its exact name, and takes no ordinary folder's place", async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query(`INSERT INTO folders(folder_id,brain_id,parent_folder_id,name) VALUES
    ('claude','p',NULL,'.claude'),('claude-skills','p','claude','skills'),
    ('claude-skill','p','claude-skills','report-findings'),
    ('agents','p',NULL,'.agents'),('agents-skills','p','agents','skills'),
    ('agents-skill','p','agents-skills','report-findings'),
    ('cursor','p',NULL,'.cursor'),('cursor-skills','p','cursor','skills'),
    ('cursor-skill','p','cursor-skills','report-findings'),
    ('opencode','p',NULL,'.opencode'),('opencode-skills','p','opencode','skills'),
    ('opencode-skill','p','opencode-skills','report-findings'),
    ('projects','p',NULL,'projects'),('project','p','projects','report-findings'),
    ('first-year','p',NULL,'report-findings-2025'),('second-year','p',NULL,'report-findings-2026'),
    ('archive','p',NULL,'skills-archive')`);
  await db.query(`INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES
    ('changelog','p','claude-skill','_changelog.md','e')`);
  const projection = new SearchProjection(db, 'p');
  const search = async (query: string) =>
    (
      await projection.buildSearchResponse({
        query,
        intent: 'omnibar',
        ranking: undefined,
        scopes: undefined,
        limit: 10,
      })
    ).items.map(({ path }) => path);

  expect(await search('report-findings')).toEqual([
    'projects/report-findings',
    '.agents/skills/report-findings',
    '.claude/skills/report-findings',
    '.cursor/skills/report-findings',
    'report-findings-2025',
    'report-findings-2026',
    '.claude/skills/report-findings/_changelog.md',
  ]);
  expect((await search('report')).slice(0, 3).sort()).toEqual([
    'projects/report-findings',
    'report-findings-2025',
    'report-findings-2026',
  ]);
  expect(await search('report')).not.toContain('.agents/skills/report-findings');
  const forSkills = await search('skills');
  expect(forSkills[0]).toBe('skills-archive');
  expect(forSkills).toContain('.claude/skills');
});

test('a page name adds no md or mdx typo term, while a text document name adds its extension', async () => {
  await seedFileNames();
  const expansions = async (query: string) => {
    const built = await db.transaction((tx) =>
      buildSearchQuery(
        tx,
        { query, intent: 'full_text', ranking: undefined, scopes: undefined, limit: 20 },
        'p',
      ),
    );
    return JSON.parse(String(built.bindings[0]));
  };
  expect(await expansions('mdxs')).toContainEqual([[1, ['mdxs']]]);
  expect(await expansions('yamls')).toContainEqual([[1, ['yamls', 'yaml']]]);
  expect(await expansions('setups')).toContainEqual([[1, ['setups', 'setup']]]);
});

test.each([
  {
    what: 'finished words and terms with signs among longer words',
    others: 'rusty code',
    text: 'rust and C++ and C# examples',
    queries: ['rust', 'C++', 'C#'],
  },
  {
    what: 'an unfinished word or phrase among scattered letters and words',
    others: 'a virus in a red evening sky',
    text: 'rust under a red sky',
    queries: ['rus', 'red sk'],
  },
])('full text keeps the late page that holds $what', async ({ others, text, queries }) => {
  const find = await brainWith({
    pages: [
      ...Array.from({ length: 300 }, (_, i) => [`a${i}`, `Notes ${i}.md`, others] as const),
      ['match', 'Zebra.md', text],
    ],
  });

  for (const query of queries) expect.soft((await find(query))[0].id, query).toBe('match');
});
