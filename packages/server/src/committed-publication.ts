import * as Y from 'yjs';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { holdsPendingFragmentContent } from './pending-fragment-content.ts';
import { isObserverBridgedDoc } from './server-observer-extension.ts';
import {
  getConvergedFragmentWitness,
  isFragmentSettledForPublication,
  type PairedWriteOrigin,
} from './server-observers.ts';
import { flashAgentWrite } from './storage/agent-write-flash.ts';
import type { StagedWriteFlash, StagedWriterPublication } from './storage/providers.ts';
import { returnStrandedProperties } from './stranded-properties.ts';

export const COMMITTED_PUBLICATION_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'committed-publication', paired: true },
} as const satisfies PairedWriteOrigin;

export interface CommittedPublicationEmbeds {
  readonly resolveEmbed: (basename: string, sourcePath: string) => string | null;
  readonly resolveSize?: (basename: string, sourcePath: string) => number | null;
}

function isWithin(root: Y.XmlFragment, type: unknown): boolean {
  if (!(type instanceof Y.AbstractType)) return false;
  return type === root || isWithin(root, type.parent);
}

export function applyCommittedPublication(
  document: Y.Doc,
  documentPath: string,
  update: Uint8Array,
  embeds: CommittedPublicationEmbeds | undefined,
  flash?: StagedWriteFlash,
): Uint8Array | null {
  return applyPublication(document, documentPath, update, embeds, flash);
}

function applyPublication(
  document: Y.Doc,
  documentPath: string,
  update: Uint8Array,
  embeds: CommittedPublicationEmbeds | undefined,
  flash: StagedWriteFlash | undefined,
  writer?: StagedWriterPublication,
): Uint8Array | null {
  const session = writer ?? { origin: COMMITTED_PUBLICATION_ORIGIN };
  const appended: Uint8Array[] = [];
  let published: Uint8Array | undefined;
  let derived = false;
  let flashed = false;
  const onUpdate = (bytes: Uint8Array, origin: unknown): void => {
    if (origin === session.origin) published = bytes;
    else appended.push(bytes);
  };
  document.on('update', onUpdate);
  try {
    document.transact((transaction) => {
      const isBridged = isObserverBridgedDoc(documentPath);
      const sourceBefore = document.getText('source').toString();
      Y.applyUpdate(document, update);
      const returned =
        isBridged && returnStrandedProperties(document, sourceBefore, [transaction], 'write');
      flashed = flashAgentWrite(document, flash && sourceBefore, flash);
      if (!isBridged) return;
      const before = Y.snapshot(document);
      const embedResolver = embeds && { ...embeds, sourcePath: documentPath };
      const isOnPage = [...transaction.changed.keys()].some((type) =>
        isWithin(document.getXmlFragment('default'), type),
      );
      const sourceOfPage = isOnPage ? document.getText('source').toString() : sourceBefore;
      deriveFragmentFromYtext(document, embedResolver, undefined, sourceOfPage);
      derived = returned || !Y.equalSnapshots(before, Y.snapshot(document));
    }, session.origin);
  } finally {
    document.off('update', onUpdate);
  }
  if ((derived || flashed) && published !== undefined)
    appended.unshift(Y.diffUpdate(published, Y.encodeStateVectorFromUpdate(update)));
  return appended.length === 0 ? null : Y.mergeUpdates(appended);
}

export type StagedWritePublish = (
  update: Uint8Array,
  flash?: StagedWriteFlash,
) => Uint8Array | null;

export function pairedStagedWritePublisher(
  embeds: CommittedPublicationEmbeds | undefined,
): (
  document: Y.Doc,
  documentPath: string,
  writer?: StagedWriterPublication,
) => StagedWritePublish | undefined {
  return (document, documentPath, writer) => {
    if (!isObserverBridgedDoc(documentPath)) return undefined;
    const witness = getConvergedFragmentWitness(document);
    if (
      witness === undefined ||
      (writer === undefined
        ? holdsPendingFragmentContent(document, witness)
        : !isFragmentSettledForPublication(document))
    )
      return undefined;
    return (update, flash) =>
      applyPublication(document, documentPath, update, embeds, flash, writer);
  };
}
