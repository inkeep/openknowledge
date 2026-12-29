import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { describe, expect, test, vi } from 'vitest';
import { RENDERED_DIFF_SIZE_CEILING } from '../diff-presentation/protocol';
import { compareBlocks, RENDERED_CHANGE_CEILING } from './block-diff';
import { buildRenderedDiff, type RenderedDiff, type SpanChange } from './build-rendered-diff';
import { largeStructuredDiffFixture } from './large-structured-diff.test-helper';

const schema = getSchema(sharedExtensions);
const md = new MarkdownManager({ extensions: sharedExtensions });

function ok(before: string, after: string): RenderedDiff {
  const r = buildRenderedDiff(before, after, schema, md);
  if (!r.ok) throw new Error(`expected ok, got failure: ${r.reason}`);
  return r;
}

function changedText(result: RenderedDiff) {
  return result.changes.map(({ fromA, toA, fromB, toB }) => [
    result.beforeDoc.textBetween(fromA, toA),
    result.afterDoc.textBetween(fromB, toB),
  ]);
}

function counts(changes: readonly SpanChange[]): { ins: number; del: number } {
  let ins = 0;
  let del = 0;
  for (const c of changes) {
    if (c.toB > c.fromB) ins++;
    if (c.toA > c.fromA) del++;
  }
  return { ins, del };
}

describe('buildRenderedDiff', () => {
  test('no change → ok with zero changes', () => {
    const r = ok('# Title\n\nSame body.', '# Title\n\nSame body.');
    expect(r.changes.length).toBe(0);
  });

  test('pure insertion → an inserted range, no deletion', () => {
    const r = ok('Alpha.\n\nBeta.', 'Alpha.\n\nBeta.\n\nGamma.');
    const { ins, del } = counts(r.changes);
    expect(ins).toBeGreaterThan(0);
    expect(del).toBe(0);
  });

  test('pure deletion → a deleted range, no insertion', () => {
    const r = ok('Alpha.\n\nBeta.\n\nGamma.', 'Alpha.\n\nGamma.');
    const { ins, del } = counts(r.changes);
    expect(del).toBeGreaterThan(0);
    expect(ins).toBe(0);
  });

  test('word replacement → both an insertion and a deletion', () => {
    const r = ok('The north star guides us.', 'The polar star guides us.');
    expect(changedText(r)).toEqual([['north', 'polar']]);
  });

  test('reconstructed after-doc round-trips the after body', () => {
    const before = '# H\n\none';
    const after = '# H\n\none\n\ntwo';
    const r = ok(before, after);
    expect(md.serialize(r.afterDoc.toJSON()).trim()).toBe(after.trim());
  });

  test('over the size ceiling → ok:false (source fallback)', () => {
    const huge = 'x'.repeat(RENDERED_DIFF_SIZE_CEILING + 1);
    const r = buildRenderedDiff(huge, `${huge}!`, schema, md);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('ceiling');
  });

  test('block edits beyond the change ceiling exceed the display limit however slow the clock runs', () => {
    const before = 'Unchanged anchor.';
    const paragraphs = Array.from(
      { length: RENDERED_CHANGE_CEILING + 1 },
      (_, index) => `Inserted ${index}.`,
    );
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    try {
      expect(buildRenderedDiff(before, [before, ...paragraphs].join('\n\n'), schema, md)).toEqual({
        ok: false,
        reason: 'ceiling',
      });
    } finally {
      clock.mockRestore();
    }
  });

  test('the display ceiling counts span and mark changes together', () => {
    const paragraphs = Array.from({ length: 400 }, (_, index) => `Paragraph ${index}.`);
    const before = paragraphs.join('\n\n');
    const after = (marked: number) =>
      [
        ...paragraphs.map((paragraph, index) => (index < marked ? `**${paragraph}**` : paragraph)),
        'Inserted paragraph.',
      ].join('\n\n');
    const atLimit = ok(before, after(399));
    expect(counts(atLimit.changes)).toEqual({ ins: 1, del: 0 });
    expect(atLimit.markChanges).toHaveLength(399);
    expect(
      atLimit.markChanges.every((change) => change.kind === 'add' && change.markName === 'strong'),
    ).toBe(true);
    const aboveLimit = buildRenderedDiff(before, after(400), schema, md);
    expect(aboveLimit.ok).toBe(false);
    if (!aboveLimit.ok) expect(aboveLimit.reason).toBe('ceiling');
  });

  test('no change → no mark changes either', () => {
    const r = ok('**Bold** and plain.', '**Bold** and plain.');
    expect(r.markChanges.length).toBe(0);
  });

  test('bold removed (text unchanged) → a remove mark change, no content change', () => {
    const r = ok('one **two three** four', 'one two three four');
    expect(r.changes.length).toBe(0);
    expect(r.markChanges.length).toBe(1);
    const [mc] = r.markChanges;
    expect(mc.kind).toBe('remove');
    expect(mc.markName).toBe('strong');
    expect(mc.toB).toBeGreaterThan(mc.fromB);
    expect(mc.fromA).toBe(mc.fromB);
    expect(mc.toA).toBe(mc.toB);
  });

  test('bold added (text unchanged) → an add mark change', () => {
    const r = ok('one two three four', 'one **two three** four');
    expect(r.changes.length).toBe(0);
    expect(r.markChanges.length).toBe(1);
    expect(r.markChanges[0]?.kind).toBe('add');
    expect(r.markChanges[0]?.markName).toBe('strong');
  });

  test('link removed → a remove mark change on the link mark', () => {
    const r = ok('see [the docs](https://example.com) now', 'see the docs now');
    expect(r.markChanges.some((m) => m.kind === 'remove' && m.markName === 'link')).toBe(true);
  });

  test('mark on newly inserted text is not double-reported (dropped)', () => {
    const r = ok('start.', 'start. **fresh bold**');
    const { ins } = counts(r.changes);
    expect(ins).toBeGreaterThan(0);
    expect(r.markChanges.length).toBe(0);
  });

  test('editing one list item leaves the other items untouched', () => {
    const before = `- [[proposals/0001|Proposal 0001]] vision.
- [[specs/x/spec|Spec A]] tasks.
- Old third item.`;
    const after = `- [[proposals/0001|Proposal 0001]] vision.
- [[specs/x/spec|Spec A]] tasks.
- Reworded third item.`;
    const r = ok(before, after);
    expect(changedText(r)).toEqual([['Old', 'Reworded']]);
  });

  test('inserting an ordered item keeps renumbered existing items aligned', () => {
    const result = ok('1. Alpha\n2. Beta\n3. Gamma', '1. Alpha\n2. Inserted\n3. Beta\n4. Gamma');
    expect(counts(result.changes)).toEqual({ ins: 1, del: 0 });
    const [change] = result.changes;
    expect(result.afterDoc.textBetween(change.fromB, change.toB, ' ')).toBe('Inserted');
    expect(result.markChanges).toEqual([]);
  });

  test('a moved bullet does not displace the paragraphs edited just after it', () => {
    const result = ok(
      '- A\n- B\n- C\n\nEl tren sale a las nueve.\n\n来週の水曜日です。',
      '- C\n- A\n- B\n\nEl tren sale a las diez.\n\n来週の金曜日です。',
    );
    expect(changedText(result)).toEqual([
      ['', 'C'],
      ['C', ''],
      ['nueve', 'diez'],
      ['水曜日', '金曜日'],
    ]);
  });

  test('items stay aligned across adjacent lists', () => {
    expect(changedText(ok('- A\n- B', '- A\n\n* B\n* C'))).toEqual([['', 'C']]);
    expect(changedText(ok('- A\n- B', '- A\n\n* B'))).toEqual([]);
  });

  test('consecutive replacements read as one phrase without marking a different bold delimiter', () => {
    expect(
      changedText(
        ok(
          'Take the **red** morning train home today.',
          'Take the __red__ evening bus home today.',
        ),
      ),
    ).toEqual([['morning train', 'evening bus']]);
  });

  test('a rewritten Slidev instruction reads once in each version before the unchanged sentence', () => {
    const old = 'Open the document to see the preview beside the Markdown';
    const next =
      'A document with `slides: true` opens as Markdown in every window, without the visual editor. For a brain in the desktop app, the preview appears beside it';
    const tail =
      '. After the download finishes, choose **Open in Slidev** in the page actions or under **More actions** to present in a separate window.';
    expect(changedText(ok(old + tail, next + tail))).toEqual([[old, next.replaceAll('`', '')]]);
  });

  test('a date range reads as a single replacement across the shared word to', () => {
    const dates = (range: string) => `The order window runs from ${range} this year.`;
    const old = 'March 3 to May 9';
    const next = 'April 4 to June 8';
    expect(changedText(ok(dates(old), dates(next)))).toEqual([[old, next]]);
  });

  test('a joined phrase cannot also count as unchanged context for a rewrite', () => {
    const before = 'Please take red pens to school early today.';
    const after = 'Please take new books to camp late today.';
    expect(changedText(ok(before, after))).toEqual([
      [before, ''],
      ['', after],
    ]);
  });

  test('a newline alone in code shows the two layouts', () => {
    const code = '~~~txt\nfirst\nsecond\nthird\n~~~';
    const diff = ok(code, code.replace('second', '\nsecond'));
    expect(changedText(diff)).toEqual([
      ['first\nsecond\nthird', ''],
      ['', 'first\n\nsecond\nthird'],
    ]);
  });

  test('the removed paragraph stays under its heading before the next list', () => {
    const diff = ok(
      '## People\n\n- Leo\n- Tess\n\n## Delivery\n\nWe expect sixteen boxes today. Please use the ramp.\n\n## Decision',
      '## Delivery\n\nTwelve crates.\n\n## People\n\n- Tess drives\n- Leo waits\n\n## Decision',
    );
    const removal = diff.changes.find((c) =>
      diff.beforeDoc.textBetween(c.fromA, c.toA).startsWith('We expect'),
    );
    expect(removal?.fromB).toBe(diff.afterDoc.firstChild?.nodeSize);
  });

  test('aligns inserted and moved rows before comparing cells', () => {
    const head = '| Fruit | Qty |\n| --- | --- |\n';
    const pear = '| Pear | 18 |\n';
    const plum = '| Plum | 16 |\n';
    const fig = '| Fig | 20 |\n';
    const body = head + pear + plum;
    expect(changedText(ok(body, head + pear + fig + plum))).toEqual([['', 'Fig20']]);
    expect(changedText(ok(body, head + plum + pear))).toEqual([
      ['Pear18', ''],
      ['', 'Pear18'],
    ]);
  });

  test.each(['above', 'below'])(
    'a new row %s an edited price stays separate in both directions',
    (where) => {
      const head = '| Job | Copies | Price |\n| --- | --- | --- |\n';
      const old = `${head}| Poster | 20 | $85 |`;
      const poster = '| Poster | 20 | $88 |';
      const booklet = '| Booklet | 50 | $140 |';
      const rows = where === 'above' ? [booklet, poster] : [poster, booklet];
      const next = head + rows.join('\n');
      const added = ['', 'Booklet50$140'];
      const price = ['85', '88'];
      const edits = where === 'above' ? [added, price] : [price, added];
      expect.soft(changedText(ok(old, next))).toEqual(edits);
      expect(changedText(ok(next, old))).toEqual(edits.map(([a, b]) => [b, a]));
    },
  );

  test.each(['Poster', ''])(
    'a repeated or empty row name "%s" cannot identify a changed price',
    (label) => {
      const head = '| Job | Price |\n| --- | --- |\n';
      const old = `${head}| ${label} | $85 |\n| ${label} | $40 |`;
      const next = old.replace('$85', '$88');
      expect(changedText(ok(old, next))).toEqual([
        [`${label}$85`, ''],
        ['', `${label}$88`],
      ]);
    },
  );

  test('swapping edited rows never pairs prices from different products', () => {
    const head = '| Job | Price |\n| --- | --- |\n';
    const old = `${head}| Poster | $85 |\n| Booklet | $140 |`;
    const next = `${head}| Booklet | $155 |\n| Poster | $88 |`;
    expect.soft(changedText(ok(old, next))).toEqual([
      ['Poster$85', ''],
      ['140', '155'],
      ['', 'Poster$88'],
    ]);
    expect(changedText(ok(next, old))).toEqual([
      ['Booklet$155', ''],
      ['88', '85'],
      ['', 'Booklet$140'],
    ]);
  });

  test.each([
    [
      'a sentence',
      'The desk opens at nine.',
      'The shop opens at eight.\n\nThe desk opens at ten.',
      [
        ['', 'The shop opens at eight.'],
        ['nine', 'ten'],
      ],
    ],
    [
      'a sentence replacing another',
      'The desk opens at nine.\n\nBring red pens.',
      'The shop opens at eight.\n\nThe desk opens at ten.',
      [
        ['', 'The shop opens at eight.'],
        ['nine', 'ten'],
        ['Bring red pens.', ''],
      ],
    ],
    [
      'a sentence whose emphasis splits a word',
      'Check the pass**word** now.',
      'Check the word now.\n\nCheck the password now!',
      [
        ['', 'Check the word now.'],
        ['password', 'password'],
        ['.', '!'],
      ],
    ],
    [
      'a price table',
      '| Job | Price |\n| --- | --- |\n| Poster | $85 |\n| Booklet | $140 |\n| Cards | $49 |',
      '| Job | Price |\n| --- | --- |\n| Poster | $10 |\n\nPrices from May:\n\n| Job | Price |\n| --- | --- |\n| Poster | $88 |\n| Booklet | $140 |\n| Cards | $49 |',
      [
        ['', 'JobPricePoster$10'],
        ['', 'Prices from May:'],
        ['85', '88'],
      ],
    ],
  ])('%s added above a similar one is not taken for its revision', (_, old, next, edits) => {
    expect(changedText(ok(old, next))).toEqual(edits);
  });

  test('a paragraph removed between two bullets stays between them', () => {
    const diff = ok('- Leo\n\nCall the printer.\n\n- Tess', '- Leo\n- Tess');
    const removal = diff.changes.find((c) =>
      diff.beforeDoc.textBetween(c.fromA, c.toA).startsWith('Call'),
    );
    const list = diff.afterDoc.child(0);
    expect(removal?.fromB).toBe(1 + list.child(0).nodeSize);
  });

  test('a product named by a wiki link keeps its row when only the price changes', () => {
    const table = '| Job | Price |\n| --- | --- |\n| [[Poster]] | $85 |\n| [[Booklet]] | $140 |';
    expect(changedText(ok(table, table.replace('85', '88')))).toEqual([['85', '88']]);
  });

  test('a changed picture in one row leaves the other rows alone', () => {
    const table =
      '| Job | Price | Proof |\n| --- | --- | --- |\n| Poster | $85 | ![proof](a.png) |\n| Booklet | $140 | None |';
    const revised = table.replace('$85', '$88').replace('a.png', 'b.png');
    expect(changedText(ok(table, revised))).toEqual([
      ['Poster$85', ''],
      ['', 'Poster$88'],
    ]);
  });

  test('replacing an unrelated row leaves both records intact', () => {
    const head = '| Job | Copies | Stock | Price |\n| --- | --- | --- | --- |\n';
    const old = `${head}| Poster | 20 | Matte | $85 |`;
    const next = `${head}| Booklet | 50 | Gloss | $140 |`;
    expect(changedText(ok(old, next))).toEqual([
      ['Poster20Matte$85', ''],
      ['', 'Booklet50Gloss$140'],
    ]);
  });

  test('a line number alone does not tie one product to another', () => {
    const head = '| No. | Job | Price |\n| --- | --- | --- |\n';
    expect(changedText(ok(`${head}| 1 | Poster | $85 |`, `${head}| 1 | Booklet | $140 |`))).toEqual(
      [
        ['1Poster$85', ''],
        ['', '1Booklet$140'],
      ],
    );
  });

  test('a numeric code with a matching explanation can keep an edit in place', () => {
    const table =
      '| Exit | Meaning |\n| --- | --- |\n| 75 | Busy. Try the same command in ten minutes. |';
    expect(changedText(ok(table, table.replace('ten', 'five')))).toEqual([['ten', 'five']]);
  });

  test('a single item in a column can also be replaced by an unrelated product', () => {
    const table = '| Job |\n| --- |\n| Poster |';
    expect(changedText(ok(table, table.replace('Poster', 'Booklet')))).toEqual([
      ['Poster', ''],
      ['', 'Booklet'],
    ]);
  });

  test('a rewrite stays in two complete blocks, even with scattered common words', () => {
    const before = 'One red, two red, three red, four red, five red, six red, seven red.';
    const after = before.replaceAll('red', 'blue');
    expect(changedText(ok(before, after))).toEqual([
      [before, ''],
      ['', after],
    ]);
  });

  test('a change of text never hides a changed destination or a removed mark', () => {
    const result = ok(
      'Take **three** days to read [this](old) short guide in May.',
      'Take three days to read [this](new) short guide in June.',
    );
    expect(changedText(result)).toEqual([
      ['three', 'three'],
      ['this', 'this'],
      ['May', 'June'],
    ]);
  });

  test('a later change to table structure cancels earlier inline matches', () => {
    const before = '| Stop | Guests |\n| --- | --- |\n| Orchard | 18 |\n| Mill | 16 |';
    const after = before.replace('18', '24').replace('--- |', '---: |');
    const result = ok(before, after);
    expect(changedText(result)).toEqual([
      [result.beforeDoc.textContent, ''],
      ['', result.afterDoc.textContent],
    ]);
  });

  test('an edit in a code fence leaves the following component at its new source offset alone', () => {
    const before = '~~~js\nconst weight = 4;\n~~~\n\n<Card position="left" />';
    const result = ok(before, before.replace('4', '12'));
    expect(changedText(result)).toEqual([['4', '12']]);
    expect(result.afterDoc.lastChild?.attrs).not.toEqual(result.beforeDoc.lastChild?.attrs);
    expect(counts(ok(before, before.replace('left', 'right')).changes)).toEqual({ ins: 1, del: 1 });
  });

  test('a preview can hide its code so both versions must be marked in full', () => {
    const before = '~~~html preview\n<p>Old text for today.</p>\n~~~';
    const result = ok(before, before.replace('Old', 'New'));
    expect(changedText(result)).toEqual([
      [result.beforeDoc.textContent, ''],
      ['', result.afterDoc.textContent],
    ]);
  });

  test('a table edit is still local when the pipe padding is adjusted', () => {
    const before = '| Item | Qty |\n| ---- | --- |\n| Pear |  10 |\n| Plum |   6 |';
    const result = ok(before, before.replace('  10', ' 100'));
    expect(changedText(result)).toEqual([['10', '100']]);
  });

  test.each([
    ['1. Alpha\n2. Beta', '1. Alpha\n9. Beta'],
    ['- Alpha', '-  Alpha'],
    ['- [x] Done', '- [X] Done'],
    ['- Alpha\n  - Nested', '- Alpha\n    - Nested'],
    ['- Alpha\n- Beta', '* Alpha\n* Beta'],
    ['1. Alpha\n2. Beta', '1) Alpha\n2) Beta'],
    ['- Alpha\n  - Nested', '- Alpha\n  + Nested'],
  ])('ignores source-only list spelling changes: %s', (before, after) => {
    const result = ok(before, after);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([]);
    expect(result.beforeDoc.textContent).toBe(result.afterDoc.textContent);
  });

  test.each([
    ['```js\nsame\n```', '```js\nsame\n````'],
    ['# Same', '  # Same'],
    ['# Same', '#  Same'],
    ['| Head | Other |\n| --- | --- |\n| Same | Text |', 'Head | Other\n--- | ---\nSame | Text'],
    ['| Head |\n| --- |\n| Same |', '| Head |\n| ---- |\n|  Same  |'],
  ])('ignores non-rendered block fidelity changes: %s', (before, after) => {
    const result = ok(before, after);
    expect(result.beforeDoc.toJSON()).not.toEqual(result.afterDoc.toJSON());
    expect(result.beforeDoc.textContent).toBe(result.afterDoc.textContent);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([]);
  });

  test('rewrite + reorder of bullets stays block-level (no word-salad)', () => {
    const before = `- Agent Activity Panel (per-file diffs, per-file undo).
- Change summaries per write.`;
    const after = `- **Timeline tab** — a unified human+agent feed.
- Agent Activity Panel (separate, agent-scoped: per-file diffs, per-file undo).
- Change summaries per write, shown on Timeline rows.`;
    const r = ok(before, after);
    expect(r.changes.length).toBeLessThanOrEqual(6);
  });
});

describe('direct structural comparison', () => {
  test('the first row of a headerless table is data when a product is inserted above it', () => {
    function table(rows: string) {
      const doc = schema.nodeFromJSON(
        md.parseWithFallback(`| Job | Price |\n| --- | --- |\n${rows}`),
      );
      const table = doc.child(0);
      return schema.node('doc', null, table.copy(table.content.cut(table.child(0).nodeSize)));
    }
    const beforeDoc = table('| Poster | $85 |');
    const afterDoc = table('| Booklet | $140 |\n| Poster | $88 |');
    const diff = compareBlocks(beforeDoc, afterDoc);
    if (!diff.ok) throw new Error(diff.reason);
    expect(changedText({ ...diff, beforeDoc, afterDoc })).toEqual([
      ['', 'Booklet$140'],
      ['85', '88'],
    ]);
  });

  test.each([
    ['# Same', '## Same'],
    ['1. Same', '3. Same'],
    ['- Same', '1. Same'],
    ['- [ ] Same', '- [x] Same'],
    ['![same](a.png)', '![same](b.png)'],
    ['```js\nsame\n```', '```ts\nsame\n```'],
    ['<Card title="a" />', '<Card title="b" />'],
  ])('detects attribute changes with equal visible text: %s', (before, after) => {
    const result = ok(before, after);
    expect(counts(result.changes)).toEqual({ ins: 1, del: 1 });
    expect(result.afterDoc.toJSON()).toEqual(
      schema.nodeFromJSON(md.parseWithFallback(after)).toJSON(),
    );
  });
  test.each(['list', 'listItem'])('preserves %s spread changes', (type) => {
    const beforeDoc = schema.nodeFromJSON(md.parseWithFallback('- Same'));
    const afterJSON = beforeDoc.toJSON();
    const list = afterJSON.content?.[0];
    const node = type === 'list' ? list : list?.content?.[0];
    if (!node) throw new Error('list fixture missing');
    node.attrs = { ...node.attrs, spread: true };
    const result = compareBlocks(beforeDoc, schema.nodeFromJSON(afterJSON));
    if (!result.ok) throw new Error(result.reason);
    expect(counts(result.changes)).toEqual({ ins: 1, del: 1 });
  });

  test.each(['list', 'listItem'])('ignores future %s source fidelity attributes', (type) => {
    const spec = schema.nodes[type].spec;
    const extendedSchema = new Schema({
      nodes: schema.spec.nodes.update(type, {
        ...spec,
        attrs: { ...spec.attrs, sourceFutureFidelity: { default: null } },
      }),
      marks: schema.spec.marks,
    });
    const beforeDoc = extendedSchema.nodeFromJSON(md.parseWithFallback('- Same'));
    const afterJSON = beforeDoc.toJSON();
    const list = afterJSON.content?.[0];
    const node = type === 'list' ? list : list?.content?.[0];
    if (!node) throw new Error('list fixture missing');
    node.attrs = { ...node.attrs, sourceFutureFidelity: 'retained spelling' };
    const afterDoc = extendedSchema.nodeFromJSON(afterJSON);
    const result = compareBlocks(beforeDoc, afterDoc);
    if (!result.ok) throw new Error(result.reason);
    expect(result.changes).toEqual([]);
    expect(afterDoc.toJSON()).toEqual(afterJSON);
  });

  test.each(['sourceRaw', 'sourceDirty'])('preserves JSX %s used by rendered fallbacks', (attr) => {
    const beforeDoc = schema.nodeFromJSON(md.parseWithFallback('<Unknown title="same" />'));
    const afterJSON = beforeDoc.toJSON();
    const component = afterJSON.content?.[0];
    if (!component) throw new Error('JSX fixture missing');
    component.attrs = {
      ...component.attrs,
      [attr]: attr === 'sourceRaw' ? '<Unknown  title="same" />' : true,
    };
    const result = compareBlocks(beforeDoc, schema.nodeFromJSON(afterJSON));
    if (!result.ok) throw new Error(result.reason);
    expect(counts(result.changes)).toEqual({ ins: 1, del: 1 });
  });

  test.each([
    ['a **b** c', 'a __b__ c'],
    ['a *b* c', 'a _b_ c'],
    ['a ~~b~~ c', 'a ~b~ c'],
    ['a `b` c', 'a ``b`` c'],
    ['a ` b ` c', 'a `b` c'],
    ['a [l](https://x.invalid "t") c', "a [l](https://x.invalid 't') c"],
    ['a [l](https://x.invalid) c', 'a [l](<https://x.invalid>) c'],
    ['a **<Badge>x</Badge>** c', 'a __<Badge>x</Badge>__ c'],
  ])('re-spelling a mark from %j to %j is not a change', (before, after) => {
    expect(schema.nodeFromJSON(md.parseWithFallback(before)).toJSON()).not.toEqual(
      schema.nodeFromJSON(md.parseWithFallback(after)).toJSON(),
    );
    const result = ok(before, after);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([]);
  });

  test('a changed link title is still a mark change', () => {
    expect(
      ok('a [l](https://x.invalid "t") c', 'a [l](https://x.invalid "u") c').markChanges,
    ).toEqual([
      { fromA: 3, toA: 4, fromB: 3, toB: 4, markName: 'link', kind: 'remove' },
      { fromA: 3, toA: 4, fromB: 3, toB: 4, markName: 'link', kind: 'add' },
    ]);
  });

  test('link destination changes compare full mark attributes at literal positions', () => {
    const result = ok('a [link](https://a.invalid) z', 'a [link](https://b.invalid) z');
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([
      { fromA: 3, toA: 7, fromB: 3, toB: 7, markName: 'link', kind: 'remove' },
      { fromA: 3, toA: 7, fromB: 3, toB: 7, markName: 'link', kind: 'add' },
    ]);
  });
  test('inline atom marks are detected', () => {
    const image = schema.nodes.image.create({ src: 'a.png', alt: 'x' });
    const before = schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, image));
    const after = schema.nodes.doc.create(
      null,
      schema.nodes.paragraph.create(null, image.mark([schema.marks.strong.create()])),
    );
    const result = compareBlocks(before, after);
    if (!result.ok) throw new Error(result.reason);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([
      { fromA: 1, toA: 2, fromB: 1, toB: 2, markName: 'strong', kind: 'add' },
    ]);
  });
  test('shifted blocks retain separate before and after mark coordinates', () => {
    const result = ok('**word**', 'new\n\nword');
    expect(result.markChanges).toEqual([
      { fromA: 1, toA: 5, fromB: 6, toB: 10, markName: 'strong', kind: 'remove' },
    ]);
  });
  test('each inserted block has an individual decoration range', () => {
    const result = ok('a', 'a\n\nb\n\nc');
    expect(result.changes).toEqual([
      { fromA: 0, toA: 0, fromB: 3, toB: 6 },
      { fromA: 0, toA: 0, fromB: 6, toB: 9 },
    ]);
  });
});

test('large tables, marks, and JSX compare directly within a bounded unit budget', () => {
  const { before, after } = largeStructuredDiffFixture();
  const started = performance.now();
  const result = ok(before, after);
  let mentions = 0;
  result.afterDoc.descendants((node) => {
    if (node.type.name === 'userMention') mentions++;
  });
  expect(mentions).toBe(113);
  expect(changedText(result).map(([oldText, newText]) => [oldText.trim(), newText.trim()])).toEqual(
    [
      ['', 'changed'],
      [expect.stringContaining('Column 0'), ''],
      ['', expect.stringContaining('Column 0')],
      [
        expect.stringMatching(/^Record t2r1c0 .*value-t2r1c0.*value-t2r1c1.*t2r1c6 .*reference$/),
        '',
      ],
      ['', expect.stringMatching(/^Record t2r1c0 (?!.*value-).*t2r1c6 .*reference$/)],
      [expect.stringContaining('Column 0'), ''],
      ['', expect.stringContaining('Column 0')],
      [expect.stringContaining('Column 0'), ''],
      ['', expect.stringContaining('Column 0')],
    ],
  );
  expect(result.markChanges).toEqual([]);
  expect(result.afterDoc.toJSON()).toEqual(
    schema.nodeFromJSON(md.parseWithFallback(after)).toJSON(),
  );
  expect(performance.now() - started).toBeLessThan(5000);
}, 10000);
