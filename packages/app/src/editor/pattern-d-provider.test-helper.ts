import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { buildPatternDConstructorOptions } from './TiptapEditor';
import { seedFragmentParagraph } from './y-fragment-seed.test-helper.ts';

type ClipboardArg = Parameters<typeof buildPatternDConstructorOptions>[0]['clipboard'];

export const fakeClipboard = {
  attach: () => {},
  editorProps: {
    clipboardTextSerializer: () => '',
    clipboardSerializer: {},
    handlePaste: () => false,
    handleDrop: () => false,
    handleDOMEvents: { copy: () => false, cut: () => false },
  },
} as unknown as ClipboardArg;

export interface SeededPatternDProvider {
  documentPath: string;
  ydoc: Y.Doc;
  fragment: Y.XmlFragment;
  provider: HocuspocusProvider;
  cleanup: () => void;
}

export function buildSeededPatternDProvider(
  documentPathPrefix: string,
  seed: (ydoc: Y.Doc) => void = (ydoc) => seedFragmentParagraph(ydoc, 'hello world'),
): SeededPatternDProvider {
  const documentPath = `${documentPathPrefix}-${crypto.randomUUID()}`;
  const ydoc = new Y.Doc();
  seed(ydoc);
  const awareness = new Awareness(ydoc);
  const provider = {
    document: ydoc,
    configuration: { name: documentPath },
    awareness,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  const cleanup = () => {
    awareness.destroy();
    ydoc.destroy();
  };
  return { documentPath, ydoc, fragment: ydoc.getXmlFragment('default'), provider, cleanup };
}

const REMOTE_PROVIDER_ORIGIN = Object.freeze({ kind: 'remote-provider-stand-in' });

export function applyRemoteChange(local: Y.Doc, change: (remote: Y.Doc) => void): void {
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
  remote.transact(() => change(remote));
  const diff = Y.encodeStateAsUpdate(remote, Y.encodeStateVector(local));
  Y.applyUpdate(local, diff, REMOTE_PROVIDER_ORIGIN);
  remote.destroy();
}

export function appendToParagraph(fragment: Y.XmlFragment, index: number, text: string): void {
  const paragraph = fragment.get(index);
  const content = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (!(content instanceof Y.XmlText)) throw new Error(`No text in paragraph ${index}`);
  content.insert(content.length, text);
}
