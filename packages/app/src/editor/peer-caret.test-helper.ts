import type { Editor } from '@tiptap/core';
import { assert, onTestFinished } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { textPosition } from './editor-rig.test-helper';
import { toRelativePosition, ySyncPositions } from './ysync-positions';

export function placePeerCaret(
  {
    editor,
    provider,
  }: { readonly editor: Editor; readonly provider: { readonly awareness: Awareness | null } },
  after: string,
  { selecting = '' }: { readonly selecting?: string } = {},
): Awareness {
  const sync = ySyncPositions(editor.state);
  assert(sync && provider.awareness);
  const peerDoc = new Y.Doc();
  const peer = new Awareness(peerDoc);
  onTestFinished(() => {
    peer.destroy();
    peerDoc.destroy();
  });
  const at = textPosition(editor, after) + after.length;
  const head = toRelativePosition(sync, at);
  const anchor = toRelativePosition(sync, at - selecting.length);
  peer.setLocalState({
    user: { type: 'human', name: 'Alex', color: '#2563eb', tabId: 'tab-alex' },
    cursor: { anchor, head },
  });
  applyAwarenessUpdate(provider.awareness, encodeAwarenessUpdate(peer, [peer.clientID]), 'remote');
  return peer;
}
