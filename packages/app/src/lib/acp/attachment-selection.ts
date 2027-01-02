import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';

const selections = new WeakMap<AttachmentPart, AttachmentPart>();

export function selectionOf(part: AttachmentPart): AttachmentPart {
  return selections.get(part) ?? part;
}

export function copyOf(part: AttachmentPart, copy: AttachmentPart): AttachmentPart {
  selections.set(copy, selectionOf(part));
  return copy;
}

export function withoutSelections(
  parts: readonly AttachmentPart[],
  removed: readonly AttachmentPart[],
) {
  const selected = new Set(removed.map(selectionOf));
  return parts.filter((part) => !selected.has(selectionOf(part)));
}
