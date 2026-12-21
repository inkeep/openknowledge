import { expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createResidentHeapMeter,
  estimatedResidentHeapBytes,
  estimatedStateBytes,
  grownResidentHeapBytes,
  loadingHeapBytes,
  residentShape,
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

test('the estimate applies the calibrated coefficients to a shape', () => {
  expect(estimatedResidentHeapBytes({ elements: 2, otherItems: 2, sourceBytes: 3 })).toBe(528_189);
  expect(
    estimatedResidentHeapBytes({ elements: 1_000, otherItems: 10_000, sourceBytes: 100_000 }),
  ).toBe(2_984_907);
});

test('a loading page is charged the fixed per-page cost plus twice its stored bytes', () => {
  expect(loadingHeapBytes(0)).toBe(527_107);
  expect(loadingHeapBytes(90_000)).toBe(707_107);
  expect(loadingHeapBytes(1_900_000)).toBe(4_327_107);
});

test('a dense table is charged more than prose with the same source bytes', () => {
  const table = residentShape(tablePage());
  const prose = residentShape(pageOf([paragraph(proseSource)], proseSource));

  expect(table).toStrictEqual({ elements: 15, otherItems: 5, sourceBytes: 30 });
  expect(prose).toStrictEqual({ elements: 2, otherItems: 2, sourceBytes: 30 });
  expect(estimatedResidentHeapBytes(table)).toBe(533_981);
  expect(estimatedResidentHeapBytes(prose)).toBe(528_394);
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
  expect(first).toStrictEqual({ elements: 2, otherItems: 2, sourceBytes: 3, heapBytes: 528_189 });
  expect(meter(document)).toBe(first);

  document.transact(() => {
    document.getXmlFragment('default').insert(1, [paragraph('cd')]);
    document.getText('source').insert(3, '\ncd\n');
  });

  expect(meter(document)).toStrictEqual({
    elements: 4,
    otherItems: 4,
    sourceBytes: 7,
    heapBytes: 529_279,
  });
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
  expect(grownResidentHeapBytes(current, 30)).toBe(533_981);
  expect(grownResidentHeapBytes(current, 1_030)).toBe(541_561);
  expect(grownResidentHeapBytes({ elements: 2, otherItems: 2, sourceBytes: 0 }, 300_000)).toBe(
    2_802_167,
  );
});
