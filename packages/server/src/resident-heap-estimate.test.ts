import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { registerEditCaches } from './bridge-edit-caches.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import {
  createResidentHeapMeter,
  estimatedEditCacheBytes,
  estimatedResidentHeapBytes,
  estimatedStateBytes,
  grownResidentHeapBytes,
  loadingHeapBytes,
  residentShape,
  shapeOfSource,
  UNLOADED_RESIDENT_HEAP_BYTES,
} from './resident-heap-estimate.ts';
import { MAX_DOCUMENT_STATE_BYTES } from './storage/document-size.ts';

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

function element(name: string, children: Y.XmlElement[]): Y.XmlElement {
  const node = new Y.XmlElement(name);
  node.insert(0, children);
  return node;
}

function pageOf(blocks: Y.XmlElement[], source: string): Y.Doc {
  const document = new Y.Doc();
  document.transact(() => {
    document.getXmlFragment('default').insert(0, blocks);
    document.getText('source').insert(0, source);
  });
  return document;
}

const tableSource = '| a | b |\n|---|---|\n| c | d |\n';
const proseSource = 'x'.repeat(tableSource.length);

function tablePage(): Y.Doc {
  const cell = (text: string) => element('tableCell', [paragraph(text)]);
  return pageOf(
    [
      element('table', [
        element('tableRow', [cell('a'), cell('b')]),
        element('tableRow', [cell('c'), cell('d')]),
      ]),
    ],
    tableSource,
  );
}

test('a page shape counts element items, other items, and source bytes', () => {
  expect(residentShape(pageOf([paragraph('ab')], 'ab\n'))).toStrictEqual({
    elements: 2,
    otherItems: 2,
    sourceBytes: 3,
  });
});

test('source bytes are UTF-8 bytes, not UTF-16 units', () => {
  expect(residentShape(pageOf([], 'é€\n')).sourceBytes).toBe(6);
});

const numbered = (count: number, block: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => block(index)).join('');

const OPEN_ITEMS = `| a | b |\n| --- | --- |\n${numbered(300, (index) => `| Item ${index} | open |\n`)}`;

const PAGE_TEXTS = {
  prose: numbered(
    60,
    (index) => `## Part ${index}\n\nSome *plain* words about \`part\` ${index}.\n\n`,
  ),
  'one long paragraph': `${'Latency budgets name the layer that moved. '.repeat(200)}\n`,
  'lines of one paragraph': 'Latency budgets name the layer that moved.\n'.repeat(200),
  table: OPEN_ITEMS,
  'table with tight cells': `|a|b|c|\n|-|-|-|\n${'|a|b|c|\n'.repeat(300)}`,
  bullets: '- a\n'.repeat(400),
  'numbered list': numbered(400, (index) => `${index + 1}. step\n`),
  tasks: numbered(400, (index) => `- [ ] task ${index}\n`),
  'nested list': numbered(60, (index) => `- a ${index}\n  - b\n    - c\n      - d\n`),
  'every word formatted': '*a* **b** `c` ~~d~~ '.repeat(200),
  links: numbered(200, (index) => `See [page](https://example.com/${index}) and [[page]].\n\n`),
  images: '![a](b.png)\n\n'.repeat(200),
  quotes: '> a\n\n'.repeat(300),
  'short paragraphs': 'a\n\n'.repeat(400),
  'broken lines': 'Some words  \n'.repeat(300),
  'Windows lines': '# Part\r\n\r\nSome words\r\n\r\n'.repeat(100),
  math: '$a$ '.repeat(400),
  chinese:
    '## \u7b2c\n\n\u6bcf\u4f4d\u5ba1\u9605\u8005\u90fd\u4f1a\u7559\u4e0b\u8bf4\u660e\n\n'.repeat(
      100,
    ),
  fences: '```ts\nconst rows: string[] = [];\nrows.push(`*a* | b`);\n```\n\n'.repeat(100),
  components: '<Callout type="info">\n\nSome words\n\n- first\n- second\n\n</Callout>\n\n'.repeat(
    80,
  ),
  'a table after a Markdown example': `\`\`\`md\n\`\`\`js\nrun()\n\`\`\`\n\n${OPEN_ITEMS}`,
  'a table after an example that shows a quote': `\`\`\`md\n> \`\`\`\n> text\n\`\`\`\n\n${OPEN_ITEMS}`,
  'a table after a quoted code block': `> \`\`\`bash\n> make\n> \`\`\`\n\n${OPEN_ITEMS}`,
  'a table after a code block in a list': `1. \`\`\`bash\n   make\n   \`\`\`\n\n${OPEN_ITEMS}`,
  'a table with one open column': `| a |\n| --- |\n${'x\n'.repeat(300)}`,
  'Windows paths': numbered(200, (index) => `C:\\Users\\ann\\docs\\file_${index}_final.txt\n`),
  prices: numbered(200, (index) => `Invoice ${index} total $1,200 paid $900\n`),
  'log lines': numbered(200, (index) => `10:0${index % 10} | info | step_${index} | a && b\n`),
  'inline tags': 'Press <kbd>Ctrl</kbd> and <b>go</b>. '.repeat(200),
  formulas: 'The value $\\frac{a_1}{b}$ grows with $x^2$.\n\n'.repeat(200),
  'formula blocks': '$$\n\\frac{a_1}{b} = \\sum_i x_i \\\\\n$$\n\n'.repeat(100),
  properties: `---\n${numbered(200, (index) => `field_${index}: value\n`)}---\n\n# Notes\n`,
};

test.for(Object.entries(PAGE_TEXTS))(
  'the text of a page of %s tells what the page weighs once built',
  ([, source]) => {
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    document.transact(() => composeAndWriteRawBody(document, source, 'agent'));
    const built = estimatedResidentHeapBytes(residentShape(document));

    const charge = loadingHeapBytes(0, shapeOfSource(source));
    expect(charge / built).toBeGreaterThan(0.8);
    expect(charge / built).toBeLessThan(2.5);
  },
);

test.for([
  '`',
  '~',
  '_',
  '*',
  '$',
  '\\',
  '|',
  '&',
  '<',
  '[',
  ']',
  '-',
  '>',
  '#',
  '1',
  '=',
  ' ',
  '\t',
  '\r',
])('half a megabyte of %j is weighed without holding the brain up', (character) => {
  const half = 256 * 1024;
  const run = character.repeat(half);
  const started = performance.now();
  for (const hostile of [
    run + run,
    `a${run}a`,
    `${run}${'a'.repeat(half)}${character}`,
    `${character}a`.repeat(half),
    `${character} `.repeat(half),
    `| - |\n${run}`,
  ])
    shapeOfSource(hostile);
  expect(performance.now() - started).toBeLessThan(5_000);
});

test('a page with a long history is charged for its stored bytes, not as if they were page text', () => {
  const small = shapeOfSource('# Notes\n');
  expect(loadingHeapBytes(0, small)).toBe(estimatedResidentHeapBytes(small));
  expect(loadingHeapBytes(5_000_000, small)).toBe(UNLOADED_RESIDENT_HEAP_BYTES + 10_000_000);
});

test('a dense table is charged more than prose with the same source bytes', () => {
  const table = residentShape(tablePage());
  const prose = residentShape(pageOf([paragraph(proseSource)], proseSource));

  expect(table).toStrictEqual({ elements: 15, otherItems: 5, sourceBytes: 30 });
  expect(prose).toStrictEqual({ elements: 2, otherItems: 2, sourceBytes: 30 });
  expect(estimatedResidentHeapBytes(table)).toBeGreaterThan(estimatedResidentHeapBytes(prose));
});

test('deleted items still count, since a page keeps them resident', () => {
  const document = pageOf([paragraph('ab')], 'ab\n');
  document.getText('source').delete(1, 1);

  expect(residentShape(document)).toStrictEqual({ elements: 2, otherItems: 4, sourceBytes: 2 });
});

test('the meter returns the same estimate until the page changes, then recounts', () => {
  const document = pageOf([paragraph('ab')], 'ab\n');
  const meter = createResidentHeapMeter();

  const first = meter(document);
  expect(first).toStrictEqual({
    elements: 2,
    otherItems: 2,
    sourceBytes: 3,
    heapBytes: estimatedResidentHeapBytes(residentShape(document)),
    editCacheBytes: 0,
  });
  expect(meter(document)).toBe(first);

  document.transact(() => {
    document.getXmlFragment('default').insert(1, [paragraph('cd')]);
    document.getText('source').insert(3, '\ncd\n');
  });

  expect(meter(document)).toStrictEqual({
    elements: 4,
    otherItems: 4,
    sourceBytes: 7,
    heapBytes: estimatedResidentHeapBytes(residentShape(document)),
    editCacheBytes: 0,
  });
});

test('editing caches stay charged at the largest page they were built for until they are given back', () => {
  const document = pageOf([paragraph('ab'.repeat(500))], 'ab'.repeat(500));
  onTestFinished(() => document.destroy());
  let usedAt: number | undefined = 1;
  registerEditCaches(document, { usedAt: () => usedAt, release: () => {} });
  const meter = createResidentHeapMeter();
  const large = meter(document).editCacheBytes;
  document.transact(() => document.getText('source').delete(0, 900));
  expect(estimatedEditCacheBytes(residentShape(document))).toBeLessThan(large);
  expect(meter(document).editCacheBytes).toBe(large);

  usedAt = undefined;
  expect(meter(document).editCacheBytes).toBe(0);
  usedAt = 2;
  expect(meter(document).editCacheBytes).toBeLessThan(large);
});

test('the heap estimate covers encoded state on load and after metadata updates', () => {
  const document = new Y.Doc();
  const metadata = document.getMap('metadata');
  const meter = createResidentHeapMeter();
  metadata.set('first', new Uint8Array(600_000));
  expect(meter(document).heapBytes).toBeGreaterThanOrEqual(600_000);
  metadata.set('second', new Uint8Array(600_000));
  expect(meter(document).heapBytes).toBeGreaterThanOrEqual(1_200_000);
  metadata.delete('second');
  expect(meter(document, { refresh: true }).heapBytes).toBe(
    Y.encodeStateAsUpdate(document).byteLength,
  );
  document.destroy();
});

test('the meter counts updates waiting for a missing edit and releases their pending charge', () => {
  const document = new Y.Doc();
  document.getMap('metadata').set('existing', new Uint8Array(800_000));
  const peer = new Y.Doc();
  const meter = createResidentHeapMeter();
  const initial = meter(document);
  const metadata = peer.getMap('metadata');
  metadata.set('first', true);
  const missing = Y.encodeStateAsUpdate(peer);
  const before = Y.encodeStateVector(peer);
  metadata.set('second', new Uint8Array(600_000));
  Y.applyUpdate(document, Y.encodeStateAsUpdate(peer, before));
  expect(document.store.pendingStructs).not.toBeNull();
  expect(meter(document).heapBytes).toBeGreaterThan(initial.heapBytes);
  expect(estimatedStateBytes(document)).toBe(Y.encodeStateAsUpdate(document).byteLength);
  Y.applyUpdate(document, missing);
  expect(document.store.pendingStructs).toBeNull();
  expect(meter(document).heapBytes).toBe(Y.encodeStateAsUpdate(document).byteLength);
  peer.destroy();
  document.destroy();
});

test('a fresh measurement corrects the cached heap charge even without another edit', () => {
  const document = new Y.Doc();
  const meter = createResidentHeapMeter();
  document.getMap('metadata').set('saved', new Uint8Array(600_000));
  meter(document);
  document.getText('source').insert(0, 'x');
  meter(document);
  estimatedStateBytes(document, MAX_DOCUMENT_STATE_BYTES);
  expect(meter(document).heapBytes).toBe(Y.encodeStateAsUpdate(document).byteLength);
  document.destroy();
});

test('a deletion waiting on missing content counts before that content arrives', () => {
  const document = new Y.Doc();
  const peer = new Y.Doc();
  const empty = estimatedStateBytes(document);
  const source = peer.getText('source');
  source.insert(0, 'abc');
  const before = Y.encodeStateVector(peer);
  source.delete(0, 1);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(peer, before));
  expect(document.store.pendingDs).not.toBeNull();
  expect(estimatedStateBytes(document)).toBeGreaterThan(empty);
  expect(estimatedStateBytes(document)).toBe(Y.encodeStateAsUpdate(document).byteLength);
  peer.destroy();
  document.destroy();
});

test('the shared charge corrects accumulated typing estimates below the page limit', () => {
  const document = new Y.Doc();
  const meter = createResidentHeapMeter();
  meter(document);
  const text = document.getText('metadata');
  for (let i = 0; i < 5000; i++) text.insert(text.length, 'x');
  expect(meter(document).heapBytes).toBe(estimatedResidentHeapBytes(residentShape(document)));
  document.destroy();
});

test('an edit that fits after deleting data gets a fresh measurement before refusal', () => {
  const document = new Y.Doc();
  const metadata = document.getMap('metadata');
  metadata.set('removed', new Uint8Array(1024));
  const initial = estimatedStateBytes(document);
  metadata.delete('removed');
  const actual = Y.encodeStateAsUpdate(document).byteLength;
  expect(actual).toBeLessThan(initial);
  expect(estimatedStateBytes(document, MAX_DOCUMENT_STATE_BYTES - actual)).toBe(
    MAX_DOCUMENT_STATE_BYTES,
  );
  expect(estimatedStateBytes(document)).toBe(actual);
  document.destroy();
});

test('growth keeps the page shape and charges the grown source bytes', () => {
  const current = { elements: 15, otherItems: 5, sourceBytes: 30 };
  const grown = (sourceBytes: number) => ({ ...current, sourceBytes });
  expect(grownResidentHeapBytes(current, 30)).toBe(estimatedResidentHeapBytes(current));
  expect(grownResidentHeapBytes(current, 1_030)).toBe(estimatedResidentHeapBytes(grown(1_030)));
});
