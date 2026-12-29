import { documentSourceBytes } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
import { editCachesUsedAt } from './bridge-edit-caches.ts';
import {
  appliedUpdateStateGrowthBound,
  MAX_DOCUMENT_STATE_BYTES,
} from './storage/document-size.ts';

interface StateSize {
  measured: number;
  growth: number;
  pending: number;
}

const stateSizes = new WeakMap<Y.Doc, StateSize>();

export function estimatedStateBytes(
  document: Y.Doc,
  incomingBytes = 0,
  heapFloor = Infinity,
): number {
  const { pendingStructs, pendingDs } = document.store;
  const pending = (pendingStructs?.update.byteLength ?? 0) + (pendingDs?.byteLength ?? 0);
  const size = stateSizes.get(document);
  if (!size) {
    const initial = {
      measured: Y.encodeStateAsUpdate(document).byteLength,
      growth: 0,
      pending,
    };
    document.on('update', (update: Uint8Array) => {
      initial.growth += appliedUpdateStateGrowthBound(update);
    });
    stateSizes.set(document, initial);
    return initial.measured + incomingBytes;
  }
  const estimate = size.measured + size.growth;
  if (
    pending !== size.pending ||
    size.growth >= Math.max(size.measured, UNLOADED_RESIDENT_HEAP_BYTES) ||
    (size.growth > 0 &&
      (estimate > heapFloor || estimate + incomingBytes > MAX_DOCUMENT_STATE_BYTES))
  ) {
    size.measured = Y.encodeStateAsUpdate(document).byteLength;
    size.pending = pending;
    size.growth = 0;
  }
  return size.measured + size.growth + incomingBytes;
}

export interface ResidentShape {
  readonly elements: number;
  readonly otherItems: number;
  readonly sourceBytes: number;
}

export type ResidentHeapEstimate = ResidentShape & {
  readonly heapBytes: number;
  readonly editCacheBytes: number;
};

const PAGE_HEAP_COEFFICIENTS = {
  baseBytes: 32 * 1024,
  bytesPerElement: 330,
  bytesPerOtherItem: 155,
  bytesPerSourceByte: 5,
} as const satisfies Record<string, number>;

const EDIT_CACHE_COEFFICIENTS = {
  baseBytes: 16 * 1024,
  bytesPerElement: 120,
  bytesPerOtherItem: 230,
  bytesPerSourceByte: 20,
} as const satisfies Record<string, number>;

export const SOCKET_HEAP_BYTES = 20 * 1024;

export function residentShape(document: Y.Doc): ResidentShape {
  let items = 0;
  let elements = 0;
  for (const structs of document.store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item)) continue;
      items += 1;
      if (struct.content instanceof Y.ContentType) elements += 1;
    }
  }
  return {
    elements,
    otherItems: items - elements,
    sourceBytes: documentSourceBytes(document.getText('source').toString()),
  };
}

function weighShape(
  shape: ResidentShape,
  coefficients: typeof PAGE_HEAP_COEFFICIENTS | typeof EDIT_CACHE_COEFFICIENTS,
): number {
  return (
    coefficients.baseBytes +
    coefficients.bytesPerElement * shape.elements +
    coefficients.bytesPerOtherItem * shape.otherItems +
    coefficients.bytesPerSourceByte * shape.sourceBytes
  );
}

export function estimatedResidentHeapBytes(shape: ResidentShape): number {
  return weighShape(shape, PAGE_HEAP_COEFFICIENTS);
}

export function estimatedEditCacheBytes(shape: ResidentShape): number {
  return weighShape(shape, EDIT_CACHE_COEFFICIENTS);
}

const EMPTY_SHAPE: ResidentShape = { elements: 0, otherItems: 0, sourceBytes: 0 };

export const UNLOADED_RESIDENT_HEAP_BYTES = estimatedResidentHeapBytes(EMPTY_SHAPE);

const SOURCE_PARTS = {
  block: { elements: 2, otherItems: 2 },
  item: { elements: 3, otherItems: 3 },
  nestedItem: { elements: 4, otherItems: 6 },
  fence: { elements: 0, otherItems: 3 },
  row: { elements: 1, otherItems: 0 },
  cell: { elements: 3, otherItems: 4 },
  mark: { elements: 0, otherItems: 2 },
  atom: { elements: 1, otherItems: 2 },
} as const satisfies Record<string, Pick<ResidentShape, 'elements' | 'otherItems'>>;

const CONTAINERS = /^(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*)+/;
const QUOTES = /^(?:>[ \t]*)+/;
const HEADING = /^#{1,6}[ \t]/;
const FENCE = /^(?:`{3,}(?!`)(?!.*`)|~{3,}|\${2}(?!.*\$))/;
const TABLE_RULE = /^[|:\- \t]+$/;
const HARD_BREAK = /(?: {2}|\\)$/;
const UNDERSCORES_IN_WORD = /(?<=[^\W_])_+(?=[^\W_])/g;
const MARKS = /[*~`_]+|==/g;
const ATOMS = /\]\(|\]\[|\]:|!\[|\[\^|\\[!-/:-@[-`{-~]|<(?:br|[A-Z])|&#?\w+;/g;
const PAIRED_ATOMS = /\[\[|\$(?=\S)[^$]*[^$\s]\$(?!\d)/g;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

export function shapeOfSource(source: string): ResidentShape {
  let elements = 0;
  let otherItems = 0;
  const add = (part: keyof typeof SOURCE_PARTS, times = 1) => {
    elements += times * SOURCE_PARTS[part].elements;
    otherItems += times * SOURCE_PARTS[part].otherItems;
  };
  let fence: { readonly mark: string; readonly isQuoted: boolean } | undefined;
  let isInTable = false;
  let isBlockStart = true;
  for (const line of source.split(/\r?\n/)) {
    const text = line.trimStart();
    if (fence !== undefined) {
      const inner = fence.isQuoted ? text.replace(QUOTES, '') : text;
      if (inner.startsWith(fence.mark) && inner.replaceAll(fence.mark[0] ?? '', '').trim() === '')
        fence = undefined;
      continue;
    }
    if (text === '') {
      isInTable = false;
      isBlockStart = true;
      continue;
    }
    const content = text.replace(CONTAINERS, '');
    if (content !== text || HEADING.test(text))
      add(text.length < line.length ? 'nestedItem' : 'item');
    else if (isBlockStart || HARD_BREAK.test(text)) add('block');
    const mark = FENCE.exec(content)?.[0];
    fence = mark === undefined ? undefined : { mark, isQuoted: text.startsWith('>') };
    isBlockStart = fence !== undefined;
    if (fence !== undefined) {
      add('fence');
      continue;
    }
    isInTable ||= content.includes('|') && content.includes('-') && TABLE_RULE.test(content);
    if (isInTable) {
      const row = content.trimEnd();
      add('row');
      add('cell', row.split('|').length - Number(row.startsWith('|')) - Number(row.endsWith('|')));
    }
    add('mark', count(text.replace(UNDERSCORES_IN_WORD, ''), MARKS));
    add('atom', count(text, ATOMS) + 2 * count(text, PAIRED_ATOMS));
  }
  return { elements, otherItems, sourceBytes: documentSourceBytes(source) };
}

export const LOADING_STORED_BYTE_RATE = 2;

export function loadingHeapBytes(storedBytes: number, shape = EMPTY_SHAPE): number {
  return Math.max(
    estimatedResidentHeapBytes(shape),
    UNLOADED_RESIDENT_HEAP_BYTES + LOADING_STORED_BYTE_RATE * storedBytes,
  );
}

export function grownResidentHeapBytes(current: ResidentShape, sourceBytes: number): number {
  return estimatedResidentHeapBytes({ ...current, sourceBytes });
}

interface MeteredPage {
  estimate: ResidentHeapEstimate | undefined;
  editCacheBytes: number;
}

export function createResidentHeapMeter() {
  const pages = new WeakMap<Y.Doc, MeteredPage>();
  const pageOf = (document: Y.Doc): MeteredPage => {
    const known = pages.get(document);
    if (known !== undefined) return known;
    const page: MeteredPage = { estimate: undefined, editCacheBytes: 0 };
    document.on('update', () => {
      page.estimate = undefined;
    });
    pages.set(document, page);
    return page;
  };
  return (document: Y.Doc, options?: { refresh: boolean }): ResidentHeapEstimate => {
    const page = pageOf(document);
    const shape = page.estimate ?? residentShape(document);
    const heap = estimatedResidentHeapBytes(shape);
    const heapBytes = Math.max(
      heap,
      estimatedStateBytes(document, 0, options?.refresh ? heap : Infinity),
    );
    const editCacheBytes =
      editCachesUsedAt(document) === undefined
        ? 0
        : Math.max(page.editCacheBytes, estimatedEditCacheBytes(shape));
    page.editCacheBytes = editCacheBytes;
    if (page.estimate?.heapBytes === heapBytes && page.estimate.editCacheBytes === editCacheBytes)
      return page.estimate;
    page.estimate = { ...shape, heapBytes, editCacheBytes };
    return page.estimate;
  };
}
