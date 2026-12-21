import { documentSourceBytes } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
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

export type ResidentHeapEstimate = ResidentShape & { readonly heapBytes: number };

const RESIDENT_HEAP_COEFFICIENTS = {
  baseBytes: 527_107,
  bytesPerElement: 399.8,
  bytesPerOtherItem: 130.0,
  bytesPerSourceByte: 7.58,
} as const satisfies Record<string, number>;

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

export function estimatedResidentHeapBytes(shape: ResidentShape): number {
  const { baseBytes, bytesPerElement, bytesPerOtherItem, bytesPerSourceByte } =
    RESIDENT_HEAP_COEFFICIENTS;
  return Math.round(
    baseBytes +
      bytesPerElement * shape.elements +
      bytesPerOtherItem * shape.otherItems +
      bytesPerSourceByte * shape.sourceBytes,
  );
}

export const UNLOADED_RESIDENT_HEAP_BYTES = estimatedResidentHeapBytes({
  elements: 0,
  otherItems: 0,
  sourceBytes: 0,
});

export const LOADING_STORED_BYTE_RATE = 2;

export function loadingHeapBytes(storedBytes: number): number {
  return UNLOADED_RESIDENT_HEAP_BYTES + LOADING_STORED_BYTE_RATE * storedBytes;
}

export function grownResidentHeapBytes(current: ResidentShape, sourceBytes: number): number {
  return estimatedResidentHeapBytes({ ...current, sourceBytes });
}

interface MeteredPage {
  estimate: ResidentHeapEstimate | undefined;
}

export function createResidentHeapMeter() {
  const pages = new WeakMap<Y.Doc, MeteredPage>();
  const pageOf = (document: Y.Doc): MeteredPage => {
    const known = pages.get(document);
    if (known !== undefined) return known;
    const page: MeteredPage = { estimate: undefined };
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
    if (page.estimate?.heapBytes === heapBytes) return page.estimate;
    page.estimate = { ...shape, heapBytes };
    return page.estimate;
  };
}
